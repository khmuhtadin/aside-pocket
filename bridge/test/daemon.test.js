import './isolate-data-dir.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createDaemon, cliSigner } from '../daemon.js'
import { createAsideApi } from '../aside-api.js'

// fake Aside daemon: challenge/session sign-in and a few tRPC procedures over HTTP, like the real one
async function fakeDaemon(t, procedures) {
  const seen = { signed: [], calls: [], tokens: 0 }
  let valid = new Set()
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/auth/daemon/challenge') {
      assert.equal(url.searchParams.get('clientKind'), 'cli')
      return send(200, { challenge: Buffer.from('nonce').toString('base64'), challengeId: 'c1' })
    }
    let body = ''
    for await (const chunk of req) body += chunk
    if (url.pathname === '/auth/daemon/session') {
      const { challengeId, signedChallenge } = JSON.parse(body)
      seen.signed.push([challengeId, signedChallenge])
      const token = 'tok' + ++seen.tokens
      valid.add(token)
      return send(200, { access_token: token, expiresInSeconds: 300, token_type: 'AsideDaemonSessionToken' })
    }
    const auth = req.headers.authorization || ''
    if (!valid.has(auth.replace('AsideDaemonSessionToken ', ''))) {
      return send(401, { error: { code: 'UNAUTHORIZED', message: 'Missing or invalid daemon Authorization.' } })
    }
    const name = url.pathname.replace('/trpc/', '')
    const input = req.method === 'GET' ? JSON.parse(url.searchParams.get('input') || 'null') : JSON.parse(body)
    seen.calls.push([req.method, name, input])
    const fn = procedures[name]
    if (!fn) return send(404, { error: { message: `No procedure ${name}`, data: { code: 'NOT_FOUND' } } })
    try {
      return send(200, { result: { data: await fn(input) } })
    } catch (e) {
      return send(500, { error: { message: e.message, data: { code: e.code || 'INTERNAL_SERVER_ERROR' } } })
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const daemon = createDaemon({ baseUrl: `http://127.0.0.1:${server.address().port}`, sign: (c) => 'sig:' + c })
  return { daemon, seen, expire: () => (valid = new Set()) }
}

test('daemon: signs in once as the CLI, sends queries as GET and mutations as POST', async (t) => {
  const { daemon, seen } = await fakeDaemon(t, {
    'projects.list': (input) => [{ id: 'p', name: 'P', accountId: input.accountId }],
    'sessions.markRead': () => ({ readAt: 'now' }),
  })
  assert.deepEqual(await daemon.query('projects.list', { accountId: 2 }), [{ id: 'p', name: 'P', accountId: 2 }])
  assert.deepEqual(await daemon.mutate('sessions.markRead', { accountId: 0, sessionId: 's' }), { readAt: 'now' })
  assert.deepEqual(seen.signed, [['c1', 'sig:' + Buffer.from('nonce').toString('base64')]]) // one sign-in for both calls
  assert.deepEqual(seen.calls.map((c) => [c[0], c[1]]), [['GET', 'projects.list'], ['POST', 'sessions.markRead']])
})

test('daemon: a rejected token (Aside restarted) signs in again once', async (t) => {
  const { daemon, seen, expire } = await fakeDaemon(t, { 'projects.list': () => [] })
  await daemon.query('projects.list', { accountId: 0 })
  expire()
  await daemon.query('projects.list', { accountId: 0 })
  assert.equal(seen.tokens, 2)
})

test('daemon: errors keep Aside message, NOT_FOUND becomes 404', async (t) => {
  const { daemon } = await fakeDaemon(t, {
    'sessions.get': () => {
      throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' })
    },
  })
  await assert.rejects(daemon.query('sessions.get', { accountId: 0, sessionId: 'x' }), (e) => e.status === 404 && e.message === 'Session not found')
  await assert.rejects(daemon.query('nope.nope', {}), (e) => e.status === 404)
})

const at = (s) => new Date(s).getTime()

test('api: suspended roots and recent routine runs of one account', async (t) => {
  const now = Date.now()
  const { daemon, seen } = await fakeDaemon(t, {
    'sessions.list': () => [{ id: 'a', suspension: { id: 's1', kind: 'approval' } }, { id: 'b', suspension: null }, { id: 'c', suspension: {} }],
    'routines.list': () => [{ id: 'r1', name: 'Daily', parentSessionId: 'parent' }, { id: 'r2', name: 'No parent' }],
    'sessions.childSessions': () => [
      { id: 'run1', routineId: 'r1', title: '', status: 'idle', trigger: { type: 'agent' }, createdAt: now, updatedAt: now },
      { id: 'old', routineId: 'r1', status: 'idle', createdAt: at('2020-01-01'), updatedAt: at('2020-01-01') },
      { id: 'other', routineId: 'r9', status: 'idle', createdAt: now, updatedAt: now },
    ],
  })
  const api = createAsideApi(daemon)
  const out = await api.suspended('u3', 14)
  assert.deepEqual(out.suspended, [{ id: 'a', suspension: { id: 's1', kind: 'approval' } }])
  assert.deepEqual(out.runs.map((r) => [r.id, r.title, r.trigger.type]), [['run1', 'Daily', 'routine']])
  assert.ok(seen.calls.every((c) => c[2].accountId === 3))
})

test('api: detail keeps the last text messages, the tool steps between them and subagents', async (t) => {
  const transcript = {
    main: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'first' }], timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'one' }, { type: 'toolCall', id: 't1', name: 'bash', arguments: { title: 'Listing' } }], timestamp: 2 },
      { role: 'toolResult', toolCallId: 't1', isError: true, content: [{ type: 'image', data: 'x'.repeat(1000) }] },
      { role: 'steering', content: 'again', timestamp: 3 },
      { role: 'user', content: 'again', timestamp: 3 },
      { role: 'assistant', content: [{ type: 'text', text: '**done**' }], timestamp: 4 },
    ],
    kid: [{ role: 'assistant', model: 'm1', provider: 'p', content: [{ type: 'text', text: 'Found **3** [items](http://x)' }] }],
  }
  const { daemon } = await fakeDaemon(t, {
    'sessions.get': ({ sessionId }) => ({ id: sessionId, status: 'idle', updatedAt: 5, suspension: null }),
    'sessions.messages': ({ sessionId }) => transcript[sessionId],
    'sessions.childSessions': ({ parentId }) => (parentId === 'main'
      ? [{ id: 'kid', title: 'Subagent: Research', status: 'idle', trigger: { type: 'subagent', toolCallId: 'tk' }, createdAt: 1, updatedAt: 2 }]
      : []),
  })
  const api = createAsideApi(daemon)
  const all = await api.detail('u0', 'main', 60)
  assert.deepEqual(all.messages.map((x) => [x.role, x.text]), [['user', 'first'], ['assistant', 'one'], ['tool', 'Listing'], ['user', 'again'], ['assistant', '**done**']])
  assert.equal(all.messages[2].tool.isError, true)
  assert.equal(all.more, false)
  assert.deepEqual(all.agents.map((a) => [a.title, a.model, a.summary]), [['Research', 'p/m1', 'Found 3 items']])
  const last = await api.detail('u0', 'main', 2)
  assert.deepEqual(last.messages.map((x) => x.text), ['Listing', 'again', '**done**']) // tool steps just before the first kept text stay
  assert.equal(last.more, true)
})

test('api: answers go to resolveSuspension / rejectSuspension in the shape Aside checks', async (t) => {
  let session = null
  const answered = []
  const resolve = (name) => (input) => {
    answered.push([name, input])
    session = { status: 'running', suspension: null }
    return { ok: true }
  }
  const { daemon } = await fakeDaemon(t, {
    'sessions.get': () => session,
    'sessions.resolveSuspension': resolve('resolve'),
    'sessions.rejectSuspension': resolve('reject'),
  })
  const api = createAsideApi(daemon)
  const waiting = (kind, request) => (session = { status: 'suspended', suspension: { id: 'sus', kind, toolCallId: 'tc', request } })
  const base = { accountId: 1, sessionId: 'id', toolCallId: 'tc', suspensionId: 'sus' }

  waiting('approval')
  assert.equal((await api.answer('u1', 'id', { action: 'always' })).ok, true)
  waiting('approval')
  await api.answer('u1', 'id', { action: 'cancel' })
  waiting('action-confirmation')
  await api.answer('u1', 'id', { action: 'confirm', text: 'only the draft' })
  const questions = [{ header: 'Pick', options: [] }, { header: 'Why' }]
  waiting('ask-user-question', { questions })
  await api.answer('u1', 'id', { action: 'answer', answers: [{ labels: ['A', 'B'] }, { text: 'because' }] })
  waiting('ask-user-question', { questions })
  await api.answer('u1', 'id', { action: 'cancel' })

  assert.deepEqual(answered, [
    ['resolve', { ...base, response: { verdict: 'allow', always: true } }],
    ['resolve', { ...base, response: { verdict: 'deny', always: false } }],
    ['resolve', { ...base, response: { verdict: 'confirm', instruction: 'only the draft' } }],
    ['resolve', { ...base, response: { answers: [{ header: 'Pick', answer: 'A, B' }, { header: 'Why', answer: 'because', writtenText: 'because' }] } }],
    ['reject', { ...base, error: 'The user cancelled the question.' }],
  ])

  waiting('approval')
  assert.deepEqual(await api.answer('u1', 'id', { action: 'allow', suspensionId: 'older' }), { ok: false, code: 'changed', kind: 'approval' })
  session = { status: 'idle', suspension: null }
  assert.deepEqual(await api.answer('u1', 'id', { action: 'allow' }), { ok: false, code: 'not-waiting' })
})

test('cliSigner: signs inside the CLI binary through the preloaded helper, and reports its error', async () => {
  let seen
  const ok = cliSigner({ cliPath: '/cli', helper: '/h.cjs', runFile: (file, args, opts, cb) => { seen = { file, args, opts }; cb(null, '{"signature":"c2ln"}\n2.0\n') } })
  assert.equal(await ok(Buffer.from('nonce').toString('base64')), 'c2ln')
  assert.equal(seen.file, '/cli')
  assert.equal(seen.opts.env.NODE_OPTIONS, '--require "/h.cjs"')
  assert.equal(Buffer.from(seen.opts.env.ASIDE_POCKET_SIGN, 'base64').toString(), 'Aside Daemon Auth v1\0nonce')
  const bad = cliSigner({ runFile: (f, a, o, cb) => cb(null, '{"error":"cdp-sign failed: no keychain"}\n') })
  await assert.rejects(bad('eA=='), (e) => e.status === 502 && /no keychain/.test(e.message))
})

test('api: start goes through createAndPrompt as a Remote Control task with guard permission', async (t) => {
  const made = []
  const { daemon } = await fakeDaemon(t, {
    'settings.get': () => ({ provider: 'claude-code', modelId: 'opus', thinkingLevel: 'high', speed: 'standard' }),
    'sessions.createAndPrompt': (input) => {
      made.push(input)
      return { id: 'newSession0001' }
    },
  })
  const api = createAsideApi(daemon)
  assert.equal(await api.start('u1', { prompt: 'hello', effort: 'low' }), 'newSession0001')
  await api.start('u1', { prompt: 'x', effort: 'max', model: 'openai/gpt-6:fast' })
  assert.equal(made[0].accountId, 1)
  assert.deepEqual(made[0].trigger, { type: 'user', source: 'remote' })
  assert.equal(made[0].permissionMode, 'guard')
  assert.deepEqual(made[0].model, { provider: 'claude-code', modelId: 'opus', thinkingLevel: 'low', speed: 'standard' })
  assert.deepEqual(made[0].message.content, [{ type: 'text', text: 'hello' }])
  assert.deepEqual(made[1].model, { provider: 'openai', modelId: 'gpt-6:fast', thinkingLevel: 'max', speed: 'standard' })
  assert.equal(made[1].runtimeConfig.strictModelSelection, true)
})
