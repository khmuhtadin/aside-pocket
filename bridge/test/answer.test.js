import './isolate-data-dir.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createApp } from '../server.js'
import { createPairCode, redeemPairCode } from '../auth.js'
import { parseAnswer } from '../lib.js'

const LOGIN = { 'Tailscale-User-Login': 'owner@example.com' }
const replOut = (value) => JSON.stringify({ run: { content: [{ type: 'text', text: JSON.stringify(value) }], error: null } })
const session = (id) => ({ id, title: id, status: 'suspended', ephemeral: false, readAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' })

// one account (u0, profile p1) with one waiting session; answer snippets report state.answer
async function start(t) {
  const calls = []
  const state = { answer: { ok: true, kind: 'approval', status: 'running' } }
  const ok = (v) => ({ ok: true, stdout: typeof v === 'string' ? v : JSON.stringify(v), stderr: '' })
  async function run(args) {
    calls.push(args)
    if (args[0] === 'account') return ok({ accounts: [{ id: 0, name: 'main', email: 'u0@example.com', authStatus: 'active' }] })
    if (args[0] === 'host') return ok({ profiles: [{ profileId: 'p1', connected: true }] })
    if (args[0] === 'session' && args[1] === 'list') return ok({ sessions: [session('waitingSession01')] })
    if (args[0] === 'repl') {
      const code = String(args.at(-1))
      if (code.includes('data-pocket-target')) return ok(replOut(state.answer))
      if (code.includes('runs: [...runs.values()]')) return ok(replOut({ suspended: [], runs: [] }))
      return ok(replOut([]))
    }
    return { ok: false, stdout: '', stderr: 'Error: unexpected call' }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-pocket-test-'))
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ asideCli: '/nonexistent/aside', node: process.execPath, tailscale: '/nonexistent/tailscale',
    allowedLogins: ['owner@example.com'], contact: 'mailto:owner@example.com' }), { mode: 0o600 })
  const app = createApp({ dir, run, start: () => { throw new Error('no exec or resume expected') }, health: async () => null })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => app.close())
  const base = `http://127.0.0.1:${app.server.address().port}`
  const headers = { ...LOGIN, Authorization: `Bearer ${redeemPairCode(dir, createPairCode(dir))}` }
  const post = (url, body) => fetch(base + url, { method: 'POST', headers, body: JSON.stringify(body) })
  const answerCalls = () => calls.filter((c) => c[0] === 'repl' && String(c.at(-1)).includes('data-pocket-target')).map((c) => String(c.at(-1)))
  return { post, calls, state, answerCalls, get: (url) => fetch(base + url, { headers }) }
}

test('answer: clicked into Aside through the repl, never sent as a resume prompt', async (t) => {
  const { post, calls, answerCalls, get } = await start(t)
  assert.equal((await get('/api/health').then((r) => r.json())).features.answer, true)
  assert.equal((await post('/api/sessions/waitingSession01/answer', { suspensionId: 'abc-123', action: 'allow' })).status, 200)
  assert.ok(answerCalls()[0].includes(`const id = 'waitingSession01', acct = 0, want = {"suspensionId":"abc-123","action":"allow","answers":[],"text":""};`))
  assert.ok(!calls.some((c) => c[0] === 'session' && c[1] === 'resume'))

  // an option and a free-text answer; the text cannot break out of the JSON literal
  assert.equal((await post('/api/sessions/waitingSession01/answer', { action: 'answer', answers: [{ labels: ['Beta'] }, { text: "x'`${y}" }] })).status, 200)
  assert.ok(answerCalls()[1].includes(`want = {"suspensionId":null,"action":"answer","answers":[{"labels":["Beta"],"text":""},{"labels":[],"text":"x'\`\${y}"}],"text":""};`))
})

test('answer: what Aside reports becomes 409 or 502 with words for the phone', async (t) => {
  const { post, state } = await start(t)
  state.answer = { ok: false, code: 'not-waiting' }
  const gone = await post('/api/sessions/waitingSession01/answer', { action: 'deny' })
  assert.equal(gone.status, 409)
  assert.match((await gone.json()).error, /Nothing is waiting/)
  state.answer = { ok: false, code: 'not-taken' }
  assert.equal((await post('/api/sessions/waitingSession01/answer', { action: 'deny' })).status, 502)
  state.answer = { ok: false, code: 'something-new' }
  assert.equal((await post('/api/sessions/waitingSession01/answer', { action: 'deny' })).status, 502)
})

test('answer: malformed bodies are 400 and never reach Aside', async (t) => {
  const { post, answerCalls } = await start(t)
  for (const body of [{}, { action: 'approve' }, { action: 'answer' }, { action: 'answer', answers: [{}] }, { action: 'allow', suspensionId: 'a b' },
    { action: 'answer', answers: [{ labels: [1] }] }, { action: 'confirm', text: 'x'.repeat(4001) }]) {
    assert.equal((await post('/api/sessions/waitingSession01/answer', body)).status, 400, JSON.stringify(body).slice(0, 80))
  }
  assert.equal(answerCalls().length, 0)
})

test('parseAnswer keeps only what the snippet needs', () => {
  assert.deepEqual(parseAnswer({ action: 'confirm', text: ' send it ', extra: 1 }), { suspensionId: null, action: 'confirm', answers: [], text: 'send it' })
  assert.deepEqual(parseAnswer({ action: 'answer', answers: [{ labels: [' A '] }] }).answers, [{ labels: ['A'], text: '' }])
  assert.equal(parseAnswer({ action: 'answer', answers: [{ labels: [] }] }), null)
  assert.equal(parseAnswer(null), null)
})
