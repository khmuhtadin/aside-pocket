// Pure helpers: parsing Aside CLI output and diffing session snapshots.

export const ID_RE = /^[A-Za-z0-9_-]{8,40}$/
export const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// aborted = the CLI process that ran the turn died (error "Request aborted")
const STATUS = { running: 'running', suspended: 'waiting', idle: 'done', errored: 'failed', aborted: 'failed', interrupted: 'stopped' }

// true for any non-empty value ({} and [] count as empty)
export function hasValue(v) {
  return Boolean(v) && (typeof v !== 'object' || Object.keys(v).length > 0)
}

// Aside session (from `session list` / `session inspect`) -> contract Session
export function mapSession(raw, suspension) {
  const status = hasValue(suspension) ? 'waiting' : STATUS[raw.status]
  return {
    id: raw.id,
    title: raw.title,
    status,
    unread: status !== 'running' && new Date(raw.readAt) < new Date(raw.updatedAt),
    source: raw.trigger?.source ?? null,
    projectId: raw.projectId ?? null,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

// subagent summary from the detail repl -> {id, title, profile, model, status, createdAt, updatedAt}
export function mapAgent(raw) {
  return {
    id: raw.id,
    title: raw.title,
    profile: raw.profile ?? null,
    model: raw.model ?? null,
    toolCallId: raw.toolCallId ?? null,
    summary: raw.summary ?? null,
    status: raw.suspended ? 'waiting' : STATUS[raw.status] || raw.status || null,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

const REPL_TITLE = 'Aside CLI REPL'

// `session list --json` output + {suspended: [{id, suspension}], runs: [raw routine run]} -> [Session] newest first.
// A bare [{id, suspension}] array is accepted too (no routine runs).
export function mapSessionList(listJson, extra) {
  const { suspended = [], runs = [] } = Array.isArray(extra) ? { suspended: extra } : extra || {}
  const byId = new Map(suspended.map((s) => [s.id, s.suspension]))
  const seen = new Set()
  const roots = listJson.sessions
    .filter((raw) => !(raw.ephemeral && raw.title === REPL_TITLE)) // our own `aside repl` calls show up for a moment
    .filter((raw) => !seen.has(raw.id) && seen.add(raw.id)) // the same session twice in the list is shown once
    .map((raw) => mapSession(raw, byId.get(raw.id)))
  // routine runs are child sessions: in neither session list, but Aside notifies about them
  const kids = runs.filter((raw) => !seen.has(raw.id) && seen.add(raw.id)).map((raw) => mapSession(raw, raw.suspension))
  return [...roots, ...kids].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
}

export function filterSessions(sessions, filter, limit) {
  const keep = {
    all: () => true,
    running: (s) => s.status === 'running',
    waiting: (s) => s.status === 'waiting',
    done: (s) => ['done', 'failed', 'stopped'].includes(s.status),
    unread: (s) => s.unread,
  }[filter]
  return sessions.filter(keep).slice(0, limit)
}

// stderr of `aside exec` -> session id or null
export function parseExecId(stderr) {
  const m = /created new session: ([A-Za-z0-9_-]{8,40})/.exec(stderr)
  return m ? m[1] : null
}

// stdout of `aside repl --json` whose snippet console.logs one JSON value -> that value
export function unwrapRepl(stdout) {
  const { run } = JSON.parse(stdout)
  if (run.error) throw new Error(run.error.split('\n')[0])
  return JSON.parse(run.content.map((c) => c.text).join(''))
}

// queuedMessages of `session inspect` -> texts of the user's queued prompts
export function queuedTexts(queuedMessages) {
  return queuedMessages
    .filter((m) => m.role === 'user')
    .map((m) => m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n'))
}

// previous and current [Session] -> what to send in the SSE `sessions` event
export function diffSessions(prev, cur) {
  const before = new Map(prev.map((s) => [s.id, JSON.stringify(s)]))
  const ids = new Set(cur.map((s) => s.id))
  return {
    changed: cur.filter((s) => before.get(s.id) !== JSON.stringify(s)),
    removed: prev.filter((s) => !ids.has(s.id)).map((s) => s.id),
  }
}

// previous and current [Session] -> [{session, kind}] worth a push notification
export function transitions(prev, cur) {
  const before = new Map(prev.map((s) => [s.id, s]))
  const accounts = new Set(prev.map((s) => s.account))
  const newest = prev.map((s) => s.updatedAt).sort().at(-1)
  const out = []
  for (const session of cur) {
    if (!accounts.has(session.account)) continue // account just connected: its sessions are old news
    const old = before.get(session.id)
    if (session.status === 'waiting' && old?.status !== 'waiting') out.push({ session, kind: 'waiting' })
    if (session.status !== 'done' && session.status !== 'failed') continue
    // a turn that started and ended between two polls: unread, and updated (or created) after the previous poll.
    // Marking unread keeps updatedAt; an unarchived session is not in prev but was created before prev's newest update.
    const quick = session.unread && (old ? session.updatedAt > old.updatedAt : session.createdAt >= newest)
    if (old?.status === 'running' || quick) out.push({ session, kind: session.status })
  }
  return out
}

// POST /api/sessions/:id/answer body -> what the repl snippet clicks, or null when it is malformed.
// action: allow | always | deny (approval), confirm | cancel (action confirmation), answer | cancel (question).
// answers: one {labels, text} per question; text alone is a custom answer. text: instructions sent with a confirmation.
export const ANSWER_ACTIONS = ['allow', 'always', 'deny', 'confirm', 'cancel', 'answer']
const str = (v, max) => v == null || (typeof v === 'string' && v.length <= max)
export function parseAnswer(body) {
  const { suspensionId, action, answers, text } = body || {}
  if (!ANSWER_ACTIONS.includes(action)) return null
  if (suspensionId != null && !(typeof suspensionId === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(suspensionId))) return null
  if (!str(text, 4000)) return null
  const list = []
  if (answers != null) {
    if (!Array.isArray(answers) || answers.length > 10) return null
    for (const a of answers) {
      if (!a || typeof a !== 'object') return null
      const labels = a.labels == null ? [] : a.labels
      if (!Array.isArray(labels) || labels.length > 20 || labels.some((l) => typeof l !== 'string' || !l.trim() || l.length > 300)) return null
      if (!str(a.text, 4000)) return null
      list.push({ labels: labels.map((l) => l.trim()), text: (a.text || '').trim() })
    }
  }
  if (action === 'answer' && !list.some((a) => a.labels.length || a.text)) return null
  return { suspensionId: suspensionId || null, action, answers: list, text: (text || '').trim() }
}

// codes the answer snippet reports -> [HTTP status, message for the phone]
export const ANSWER_ERRORS = {
  'not-waiting': [409, 'Nothing is waiting for an answer anymore'],
  changed: [409, 'It is asking something else now. Pull to refresh'],
  'no-aside-ui': [502, 'Could not open Aside on the Mac'],
  'no-button': [502, 'Could not find that button in Aside. Answer it on the Mac'],
  'no-option': [502, 'That option is not in Aside anymore. Pull to refresh'],
  'not-taken': [502, 'Aside did not take the answer. Answer it on the Mac'],
  'unknown-kind': [502, 'Aside is waiting on something Pocket does not know yet. Answer it on the Mac'],
  default: [502, 'Could not answer from the phone. Answer it on the Mac'],
}
