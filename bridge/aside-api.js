// What the bridge used to read through aside.* inside `aside repl`, now asked from the daemon's tRPC API (daemon.js).
// Every function takes the daemon client and an account like "u0"; the shapes they return are the ones the old repl
// snippets printed, so server.js and the app did not have to change.
const hasV = (v) => Boolean(v) && (typeof v !== 'object' || Object.keys(v).length > 0)
const iso = (d) => new Date(d).toISOString()
const num = (account) => Number(String(account).replace(/^u/, ''))

const text = (c) => String(typeof c === 'string' ? c : (c || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n')).slice(0, 40000)

// plain words, like Aside's strip-markdown
const plain = (t) => t.replace(/<\/?citation\b[^>]*>/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/:?-{3,}:?/g, ' ')
  .replace(/[*#>|`]+/g, ' ').replace(/\s+/g, ' ').trim()

export function createAsideApi(daemon) {
  const q = (path, account, input = {}) => daemon.query(path, { accountId: num(account), ...input })
  const m = (path, account, input = {}) => daemon.mutate(path, { accountId: num(account), ...input })
  const children = (account, parentId) => q('sessions.childSessions', account, { parentId }).catch(() => [])
  // full transcript without system messages. Cached per session and updatedAt: a long task's transcript is large
  const transcripts = new Map()
  async function transcript(account, id, updatedAt) {
    const key = account + ':' + id
    const hit = transcripts.get(key)
    if (hit && updatedAt && hit.updatedAt === updatedAt) return hit.messages
    const all = await q('sessions.messages', account, { sessionId: id })
    const messages = (Array.isArray(all) ? all : []).filter((x) => x.role !== 'system').map(slim)
    if (updatedAt) transcripts.set(key, { updatedAt, messages })
    if (transcripts.size > 60) transcripts.delete(transcripts.keys().next().value)
    return messages
  }
  // drop image bytes and long tool output right away; the thread only shows text and tool titles
  function slim(x) {
    if (x.role === 'toolResult') return { role: x.role, toolCallId: x.toolCallId, isError: !!x.isError, timestamp: x.timestamp }
    if (!Array.isArray(x.content)) return x
    return { ...x, content: x.content.filter((p) => p.type === 'text' || p.type === 'toolCall').map((p) => (p.type === 'toolCall' ? { type: p.type, id: p.id, name: p.name, arguments: { title: p.arguments?.title } } : p)) }
  }
  const agentCache = new Map() // finished subagents: id:updatedAt -> {model, summary}

  return {
    // suspension of every root session and the recent routine runs (child sessions, so in neither list)
    async suspended(account, runDays) {
      const roots = []
      for (let cursor = 0; ; cursor += 200) {
        const page = await q('sessions.list', account, { limit: 200, cursor })
        roots.push(...page)
        if (page.length < 200 || cursor > 5000) break
      }
      const since = Date.now() - runDays * 86400000
      const runs = new Map()
      const routines = await q('routines.list', account).catch(() => [])
      for (const r of routines) {
        if (!r.parentSessionId) continue
        for (const k of await children(account, r.parentSessionId)) {
          if (k.routineId !== r.id || new Date(k.updatedAt).getTime() < since) continue
          runs.set(k.id, { id: k.id, projectId: k.projectId ?? null, title: k.title || r.name, trigger: { ...(k.trigger || {}), type: 'routine', source: 'routine' },
            status: k.status, suspension: k.suspension ?? null, readAt: k.readAt, createdAt: iso(k.createdAt), updatedAt: iso(k.updatedAt) })
        }
      }
      return {
        suspended: roots.filter((s) => hasV(s.suspension)).map((s) => ({ id: s.id, suspension: s.suspension })),
        runs: [...runs.values()],
      }
    },

    // the last `limit` text messages with the tool steps between them, plus the subagents the session started
    async detail(account, id, limit) {
      const session = await q('sessions.get', account, { sessionId: id })
      const raw = await transcript(account, id, session.updatedAt)
      const failed = new Set(raw.filter((x) => x.role === 'toolResult' && x.isError).map((x) => x.toolCallId))
      const out = []
      for (const x of raw) {
        if (x.role === 'user' || x.role === 'steering') {
          // a steer is stored twice (as steering and as user); show it once
          const last = out[out.length - 1]
          const t = text(x.content)
          if (t && !(last && last.role === 'user' && last.text === t)) out.push({ role: 'user', text: t, ts: x.timestamp })
        }
        if (x.role === 'assistant') {
          if (text(x.content)) out.push({ role: 'assistant', text: text(x.content), ts: x.timestamp })
          for (const p of x.content || []) {
            if (p.type !== 'toolCall') continue
            const title = String(p.arguments?.title || p.name).slice(0, 200)
            out.push({ role: 'tool', text: title, tool: { id: p.id, name: p.name, title, isError: failed.has(p.id) }, ts: x.timestamp })
          }
        }
      }
      let start = out.length
      let n = 0
      while (start > 0 && n < limit) {
        start--
        if (out[start].role !== 'tool') n++
      }
      while (start > 0 && out[start - 1].role === 'tool') start--

      const kids = (await children(account, id)).filter((k) => k.trigger?.type === 'subagent')
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).slice(-30)
      const agents = await Promise.all(kids.map(async (k) => {
        const key = k.id + ':' + k.updatedAt
        let info = agentCache.get(key)
        if (!info) {
          info = { model: null, summary: null }
          try {
            const tail = (await transcript(account, k.id, k.updatedAt)).slice(-30).reverse()
            const a = tail.find((x) => x.role === 'assistant' && x.model)
            if (a) info.model = (a.provider ? a.provider + '/' : '') + a.model
            for (const x of tail) {
              if (x.role !== 'assistant') continue
              const t = plain(text(x.content))
              if (t) {
                info.summary = t.slice(0, 300)
                break
              }
            }
          } catch {}
          if (k.status !== 'running') agentCache.set(key, info)
        }
        return {
          id: k.id, title: String(k.title || k.trigger.label || 'Subagent').replace(/^Subagent: /, '').slice(0, 200),
          profile: k.trigger.profile || null, toolCallId: k.trigger.toolCallId || null, status: k.status, suspended: hasV(k.suspension),
          model: info.model, summary: info.summary, createdAt: iso(k.createdAt), updatedAt: iso(k.updatedAt),
        }
      }))
      return { suspension: session.suspension ?? null, messages: out.slice(start), more: start > 0, agents }
    },

    // throws (404) for an id the account does not have
    async has(account, id) {
      await q('sessions.get', account, { sessionId: id })
      return true
    },

    // is the session a routine run? Throws (404) for an id the account does not have
    async isRoutine(account, id) {
      return (await q('sessions.get', account, { sessionId: id })).trigger?.type === 'routine'
    },

    async markRead(account, id) {
      await m('sessions.markRead', account, { sessionId: id })
      return true
    },

    async projects(account) {
      return (await q('projects.list', account)).filter((p) => !p.archivedAt).map((p) => ({ id: p.id, name: p.name, color: p.color || null }))
    },

    // models named in the account's Aside settings (read-only)
    async models(account) {
      const st = await q('settings.getAll', account)
      return { default: st.defaultModel, others: [...Object.values(st.modelCategories || {}), ...(st.customModels || [])] }
    },

    async setModel(account, id, model) {
      await m('sessions.update', account, { sessionId: id, model })
      return true
    },

    async routines(account) {
      const list = (await q('routines.list', account)).slice(0, 50)
      return Promise.all(list.map(async (r) => {
        const runs = r.parentSessionId ? (await children(account, r.parentSessionId)).filter((k) => k.routineId === r.id) : []
        const last = runs.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0]
        return {
          id: r.id, name: r.name, status: r.status, rrule: r.rrule ?? null, nextRunAt: r.nextRunAt ?? null,
          lastRunStatus: r.lastRunStatus ?? null, projectId: r.projectId ?? null, parentSessionId: r.parentSessionId ?? null,
          lastRunSessionId: last ? last.id : null,
        }
      }))
    },

    // Starts a task the way Aside's own Remote Control does (trigger source "remote"). A task started with `aside exec`
    // is a headless CLI session in Aside 2.0: it has no ask_user_question tool and every approval is denied by policy,
    // so nothing could ever wait for the phone. Guard permission, like every phone-started task. -> session id
    async start(account, { prompt, effort, model }) {
      const def = (await q('settings.get', account, { key: 'defaultModel' }).catch(() => null)) || {}
      const cut = model ? model.indexOf('/') : -1
      const provider = model ? model.slice(0, cut) : def.provider
      const modelId = model ? model.slice(cut + 1) : def.modelId
      const session = await m('sessions.createAndPrompt', account, {
        trigger: { type: 'user', source: 'remote' },
        permissionMode: 'guard',
        ...(provider && modelId && { model: { provider, modelId, thinkingLevel: effort, speed: def.speed || 'standard' } }),
        runtimeConfig: { strictModelSelection: Boolean(model) },
        message: { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() },
      })
      if (!session || !session.id) throw Object.assign(new Error('Aside did not report a session id'), { status: 502 })
      return session.id
    },

    // Answers a waiting session (approval, action confirmation or question) with Aside's own answer call, the one its
    // card uses. want = { suspensionId, action: 'allow'|'always'|'deny'|'confirm'|'cancel'|'answer', answers: [{ labels, text }], text }
    async answer(account, id, want) {
      const before = await q('sessions.get', account, { sessionId: id })
      const sus = before.status === 'suspended' ? before.suspension : null
      if (!sus || !sus.id) return { ok: false, code: 'not-waiting' }
      if (want.suspensionId && want.suspensionId !== sus.id) return { ok: false, code: 'changed', kind: sus.kind }
      const ids = { sessionId: id, toolCallId: sus.toolCallId, suspensionId: sus.id }
      let action = want.action
      if (sus.kind === 'approval') {
        if (action === 'confirm' || action === 'answer') action = 'allow'
        if (action === 'cancel') action = 'deny'
        if (!['allow', 'always', 'deny'].includes(action)) return { ok: false, code: 'no-button', kind: sus.kind }
        await m('sessions.resolveSuspension', account, { ...ids, response: { verdict: action === 'deny' ? 'deny' : 'allow', always: action === 'always' } })
      } else if (sus.kind === 'action-confirmation') {
        if (action === 'allow' || action === 'always' || action === 'answer') action = 'confirm'
        if (action === 'deny') action = 'cancel'
        if (!['confirm', 'cancel'].includes(action)) return { ok: false, code: 'no-button', kind: sus.kind }
        const response = { verdict: action }
        if (action === 'confirm' && want.text) response.instruction = String(want.text)
        await m('sessions.resolveSuspension', account, { ...ids, response })
      } else if (sus.kind === 'ask-user-question') {
        if (action === 'cancel') {
          await m('sessions.rejectSuspension', account, { ...ids, error: 'The user cancelled the question.' })
        } else {
          const questions = sus.request?.questions || []
          const answers = questions.map((qq, i) => {
            const a = (want.answers || [])[i] || {}
            const written = String(a.text || '').trim()
            if (written) return { header: qq.header, answer: written, writtenText: written }
            return { header: qq.header, answer: (a.labels || []).join(', ') }
          })
          if (answers.some((a) => !a.answer)) return { ok: false, code: 'no-option', kind: sus.kind }
          await m('sessions.resolveSuspension', account, { ...ids, response: { answers } })
        }
      } else {
        return { ok: false, code: 'unknown-kind', kind: sus.kind }
      }
      // Aside took it when the suspension is gone or replaced by a new one
      for (let i = 0; i < 20; i++) {
        const now = await q('sessions.get', account, { sessionId: id })
        if (!(now.status === 'suspended' && now.suspension?.id === sus.id)) return { ok: true, kind: sus.kind, status: now.status }
        await new Promise((r) => setTimeout(r, 250))
      }
      return { ok: false, code: 'not-taken', kind: sus.kind }
    },
  }
}

