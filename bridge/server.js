// Aside Pocket bridge: HTTP API + static PWA files on 127.0.0.1, wrapping the Aside CLI.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createCli, ensureSavedSessions } from './cli.js'
import { createDaemon, cliSigner } from './daemon.js'
import { createAsideApi } from './aside-api.js'
import { DATA_DIR, loadConfig } from './config.js'
import { redeemPairCode, checkToken } from './auth.js'
import {
  ID_RE, EFFORTS, hasValue, mapSession, mapSessionList, filterSessions,
  parseExecId, unwrapRepl, mapAgent, queuedTexts, diffSessions, transitions,
  parseAnswer, ANSWER_ERRORS,
} from './lib.js'

const WEB_DIR = path.join(import.meta.dirname, '..', 'web')
const VERSION = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).version
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

// JPEG of the tab a session's agent is using. __TARGET__ is a JSON string that passed TARGET_RE. null = tab is gone.
// The screenshot is always at device pixels; only the quality can be lowered.
const REPL_SHOT = `
let shot = null;
try { await attachBrowserTab(__TARGET__); shot = 1; } catch {}
if (shot) shot = await page.screenshot({ type: 'jpeg', quality: 60 });
if (shot && shot.length > 400000) shot = await page.screenshot({ type: 'jpeg', quality: 30 });
console.log(JSON.stringify(shot && shot.toString('base64')));`
const TARGET_RE = /^[A-Za-z0-9_-]{8,64}$/

// the Aside folder of this user as regex source; only used to recognise paths the CLI reports, the bridge never reads it
const ASIDE_DIR_RE = path.join(os.homedir(), '.aside').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const MEMORY_DIR_RE = new RegExp('^' + ASIDE_DIR_RE + '/u/\\d+/memory/') // `memory search` gives absolute paths, `memory show` wants relative ones
const MEMORY_RE = /^[A-Za-z0-9_][A-Za-z0-9 _.\/-]*\.md$/ // path of a memory file, relative to the account's memory folder

// an image an agent saved in its session folder, read through the CLI. __PATH__ is a JSON string that passed FILE_RE.
const REPL_FILE = `const b = await fs.readFile(__PATH__); if (b.length > 8000000) throw new Error('file too large'); console.log(JSON.stringify(Buffer.from(b).toString('base64')));`
const FILE_RE = new RegExp('^' + ASIDE_DIR_RE + '/u/(\\d{1,2})/sessions/[A-Za-z0-9_-]+/[A-Za-z0-9 _./-]+\\.(png|jpe?g|gif|webp)$')

// Gmail threads for the attach sheet: the account's Google mailboxes and the threads matching __Q__ in mailbox __UID__
// (null = the first one). __Q__ and __UID__ are JSON built by the bridge.
const REPL_EMAILS = `
const q = __Q__, want = __UID__;
const boxes = (await googleAccounts.list()).map((a) => ({ uid: a.accountId, email: a.email, name: a.name }));
const box = boxes.find((b) => b.uid === want) || boxes[0];
let results = [];
if (box) {
  const r = await gmail.search(box.uid, q);
  results = r.results.slice(0, 25).map((t) => ({
    uid: box.uid, threadId: t.threadId, subject: String(t.subject || '(no subject)').slice(0, 300), snippet: String(t.snippet || '').slice(0, 300),
    from: (t.participants || []).slice(0, 3).map((p) => p.name || p.email).join(', '), timestamp: new Date(t.timestamp).toISOString(), unread: !!t.isUnread,
  }));
}
console.log(JSON.stringify({ mailboxes: boxes, uid: box ? box.uid : null, results }));`

const WAIT = '5s' // how long `exec` and `session resume` stay attached to a turn

const MODEL_RE = /^([A-Za-z0-9._-]{1,40})\/([A-Za-z0-9._:-]{1,80})$/
const parseModel = (model) => (typeof model === 'string' ? MODEL_RE.exec(model) : null) // -> [, provider, modelId] or null

function fail(status, message) {
  return Object.assign(new Error(message), { status })
}

async function daemonHealth() {
  try {
    const res = await fetch('http://127.0.0.1:21420/health', { signal: AbortSignal.timeout(2000) })
    const { version, ready, status } = await res.json()
    return { version, ready, status }
  } catch {
    return null // daemon is down
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) reject(fail(413, 'body too large')) // the rest is read and dropped
      else chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson(req) {
  const raw = await readBody(req, 1024 * 1024)
  try {
    const body = JSON.parse(raw)
    if (body && typeof body === 'object') return body
  } catch {}
  throw fail(400, 'invalid JSON body')
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? '/index.html' : decodeURIComponent(pathname)
  const file = path.join(WEB_DIR, path.normalize('/' + rel))
  if (!file.startsWith(WEB_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    return res.end('not found')
  }
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  })
  fs.createReadStream(file).pipe(res)
}

// a file name from the phone -> one safe for the Mac's disk (no folders, no dot files, at most 120 characters)
export function safeName(name) {
  const base = String(name || '').split(/[\\/]/).pop().normalize('NFC')
    .replace(/[^\p{L}\p{N} ._()-]+/gu, '_').replace(/^[ .]+/, '').replace(/\s+/g, ' ').trim()
  if (!base) return 'file'
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot).slice(0, 16) : ''
  return base.slice(0, 120 - ext.length).replace(/\.$/, '') + (dot > 0 && base.length > 120 ? ext : '')
}

export function createApp({ dir = DATA_DIR, run, start, health = daemonHealth, asideDir = path.join(os.homedir(), '.aside'), daemonApi = null } = {}) {
  const config = loadConfig(dir)
  const aside = createCli(config.asideCli)
  // Aside 2.0: aside.sessions/projects/routines/settings are gone from CLI repl sessions, so these go to the daemon
  const asideApi = daemonApi || createAsideApi(createDaemon({ sign: cliSigner({ cliPath: config.asideCli }) }))
  run = run || aside.run
  start = start || aside.start
  const streams = new Set() // open SSE responses
  const children = new Set() // exec/resume processes that are still attached
  const answering = new Set() // sessions an answer is being clicked into right now
  let cache = { at: 0, promise: null }
  let accountsCache = { at: 0, promise: null }
  const selectors = new Map() // "u3" -> "u3:<id of its open browser profile>", what the CLI gets as --account
  const sel = (account) => selectors.get(account)
  const modelsCache = new Map() // account -> {at, promise}
  let prev = null // last polled [Session]
  let lastHealth = ''
  let pollTimer = null
  let polling = false
  let pollAgain = false
  let caffeinate = null

  // ---- Aside CLI calls ----

  async function cliOk(args) {
    const out = await run(args)
    if (!out.ok) {
      const message = out.stderr.trim().split('\n').pop().slice(0, 300) || 'aside CLI failed'
      throw fail(/not found/i.test(message) ? 404 : 502, message)
    }
    return out.stdout
  }

  const cliJson = async (args) => JSON.parse(await cliOk(args))

  async function repl(code, account) {
    const out = await run(['repl', '--account', sel(account), '--json', code])
    if (!out.stdout) throw fail(502, out.stderr.trim().split('\n').pop().slice(0, 300) || 'aside repl failed')
    try {
      return unwrapRepl(out.stdout)
    } catch (e) {
      throw fail(/not found/i.test(e.message) ? 404 : 502, e.message.slice(0, 300))
    }
  }

  // signed-in Aside accounts on this Mac as [{id: "u0", name, email, connected}], cached for 60 s.
  // connected = its browser profile is open in Aside; the CLI cannot reach the others.
  function getAccounts() {
    if (Date.now() - accountsCache.at > 60000) {
      accountsCache = {
        at: Date.now(),
        promise: cliJson(['account', 'list', '--json'])
          .then((j) => Promise.all(j.accounts
            .filter((a) => a.authStatus === 'active')
            .map(async (a) => {
              const id = 'u' + a.id
              const { profiles } = await cliJson(['host', 'profiles', '--account', id, '--json'])
              const open = profiles.find((p) => p.connected)
              if (open) selectors.set(id, id + ':' + open.profileId)
              return { id, name: a.name, email: a.email ?? null, connected: Boolean(open) }
            })))
          .catch((e) => {
            accountsCache.at = 0
            throw e
          }),
      }
    }
    return accountsCache.promise
  }

  async function checkAccount(account) {
    if (!(await getAccounts()).some((a) => a.id === account && a.connected)) throw fail(400, 'bad account')
    return account
  }

  async function accountSessions(account) {
    const runDays = Number.isInteger(config.routineRunDays) ? config.routineRunDays : 14
    const [list, extra] = await Promise.all([
      cliJson(['session', 'list', '--account', sel(account), '--json']),
      asideApi.suspended(account, runDays),
    ])
    return mapSessionList(list, extra).map((s) => ({ ...s, account }))
  }

  // one entry per account:id. Aside can list a session twice (a routine run that is also a root, a list page that
  // moved while it was read); the phone then showed the same chat twice.
  function uniqueSessions(list) {
    const seen = new Set()
    return list.filter((s) => {
      const key = s.account + ':' + s.id
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  // pinned sessions, "<account>:<id>", kept on the Mac so every paired phone sees the same pins
  const PINS_FILE = path.join(dir, 'pins.json')
  let pins
  try {
    pins = new Set(JSON.parse(fs.readFileSync(PINS_FILE, 'utf8')))
  } catch {
    pins = new Set()
  }
  function savePins() {
    const tmp = PINS_FILE + '.new'
    fs.writeFileSync(tmp, JSON.stringify([...pins]), { mode: 0o600 })
    fs.renameSync(tmp, PINS_FILE)
  }

  // non-archived sessions of every account as contract Sessions, newest first, cached for 2 s
  function getSessions() {
    if (Date.now() - cache.at > 2000) {
      cache = {
        at: Date.now(),
        promise: getAccounts()
          .then((accounts) => Promise.all(accounts.filter((a) => a.connected).map((a) => accountSessions(a.id))))
          .then((lists) => uniqueSessions(lists.flat())
            .map((s) => ({ ...s, pinned: pins.has(s.account + ':' + s.id) }))
            .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)))
          .catch((e) => {
            accountsCache.at = 0 // a profile may have been closed: look again who is connected
            throw e
          }),
      }
    }
    return cache.promise
  }

  // models the account can pick from: its Aside defaults plus the ones its 15 latest sessions used. Cached 10 min.
  // Aside has no command that lists every available model, so the app also accepts a typed provider/model.
  function getModels(account) {
    const hit = modelsCache.get(account)
    if (hit && Date.now() - hit.at < 600000) return hit.promise
    const promise = (async () => {
      const [settings, sessions] = await Promise.all([asideApi.models(account), getSessions()])
      const recent = sessions.filter((s) => s.account === account).slice(0, 15)
      const used = await Promise.all(recent.map((s) =>
        cliJson(['session', 'inspect', s.id, '--account', sel(account), '--json']).then((j) => j.session.model, () => null)))
      const name = (m) => m.provider + '/' + m.modelId
      const all = [settings.default, ...settings.others, ...used].filter((m) => m && m.provider && m.modelId).map(name)
      // full list built by bridge/catalog.js, as [{id, name, group}]; recently used models it lacks are added bare
      const file = path.join(dir, 'models.json')
      const catalog = (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))[account]) || []
      const known = new Set(catalog.map((m) => m.id))
      const extra = [...new Set(all)].filter((id) => !known.has(id)).map((id) => ({ id, name: id.split('/')[1], group: id.split('/')[0] }))
      return { default: name(settings.default), models: [...catalog, ...extra] }
    })()
    promise.catch(() => modelsCache.delete(account))
    modelsCache.set(account, { at: Date.now(), promise })
    return promise
  }

  // which account a session belongs to
  async function accountOf(id) {
    const listed = (await getSessions()).find((s) => s.id === id)
    if (listed) return listed.account
    // routine runs, other child sessions and sessions newer than the cached list: ask every connected account
    const accounts = (await getAccounts()).filter((a) => a.connected)
    const has = await Promise.all(accounts.map((a) => asideApi.isRoutine(a.id, id).then(() => true, () => false)))
    if (!has.includes(true)) throw fail(404, 'Session not found')
    return accounts[has.indexOf(true)].id
  }

  async function getHealth() {
    const [aside, sessions] = await Promise.all([health(), getSessions().catch(() => [])])
    return {
      ok: true,
      version: VERSION,
      features: { routineRetry: config.allowRoutineRetry === true, answer: true, uploads: true },
      aside,
      running: sessions.filter((s) => s.status === 'running').length,
    }
  }

  async function getDetail(id, limit) {
    const account = await accountOf(id)
    const [inspect, extra] = await Promise.all([
      cliJson(['session', 'inspect', id, '--account', sel(account), '--json']),
      asideApi.detail(account, id, Number(limit)),
    ])
    const toolQuestion = inspect.session.toolState?.question
    const waiting = hasValue(extra.suspension) || hasValue(toolQuestion)
    return {
      session: { ...mapSession(inspect.session, extra.suspension), account },
      model: inspect.session.model ? inspect.session.model.provider + '/' + inspect.session.model.modelId : null,
      answer: inspect.answer ?? null,
      error: inspect.error ?? null,
      question: waiting ? { suspension: extra.suspension, toolQuestion: hasValue(toolQuestion) ? toolQuestion : null } : null,
      queued: queuedTexts(inspect.session.queuedMessages),
      messages: extra.messages,
      more: extra.more,
      agents: (extra.agents || []).map(mapAgent),
    }
  }

  // starts `aside exec` and resolves with the new session id. The CLI stops waiting after WAIT and the session keeps
  // running in Aside; a CLI process that is killed mid-turn (bridge restart) would abort the turn instead.
  function startSession(prompt, effort, account, model) {
    return new Promise((resolve, reject) => {
      const pick = model ? ['--model', model] : []
      const child = start(['exec', '--account', sel(account), ...pick, '--timeout', WAIT, '--effort', effort, '--permission', 'guard', '--', prompt])
      let stderr = ''
      const timer = setTimeout(() => reject(fail(502, 'Aside did not report a session id')), 15000)
      children.add(child)
      child.stdout.resume()
      child.stderr.on('data', (chunk) => {
        if (stderr.length > 4000) return
        stderr += chunk
        const id = parseExecId(stderr)
        if (id) {
          clearTimeout(timer)
          resolve(id)
        }
      })
      child.on('error', (e) => reject(fail(502, e.message)))
      child.on('close', () => {
        clearTimeout(timer)
        children.delete(child)
        reject(fail(502, stderr.trim().split('\n').pop().slice(0, 300) || 'aside exec exited without a session id'))
      })
    })
  }

  // `session resume` waits for the turn, so: ok unless it fails within 1.5 s
  function resumeSession(id, prompt, account) {
    return new Promise((resolve, reject) => {
      const child = start(['session', 'resume', '--account', sel(account), '--timeout', WAIT, id, '--', prompt])
      let stderr = ''
      const timer = setTimeout(resolve, 1500)
      children.add(child)
      child.stdout.resume()
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 4000) stderr += chunk
      })
      child.on('error', (e) => reject(fail(502, e.message)))
      child.on('close', (code) => {
        clearTimeout(timer)
        children.delete(child)
        if (code === 0) return resolve()
        const message = stderr.trim().split('\n').pop().slice(0, 300) || 'aside resume failed'
        reject(fail(/not found/i.test(message) ? 404 : 502, message))
      })
    })
  }

  // ---- poller, SSE, push ----

  function emit(event, data) {
    for (const res of streams) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  async function notify({ session, kind }) {
    try {
      const inspect = await cliJson(['session', 'inspect', session.id, '--account', sel(session.account), '--json'])
      const label = { done: 'Finished', failed: 'Failed', waiting: 'Needs you' }[kind]
      const push = await import('./push.js')
      await push.sendPush({
        title: `${label}: ${session.title}`,
        body: String(inspect.answer || inspect.error || '').replace(/<\/?citation\b[^>]*>/g, '').slice(0, 120),
        sessionId: session.id,
        kind,
      })
      console.log(`push sent: ${kind} ${session.id}`)
    } catch (e) {
      console.error(`push failed: ${e.message}`)
    }
  }

  function setCaffeinate(on) {
    if (on && !caffeinate) caffeinate = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }) // -w: goes away with the bridge, even after a crash
    if (!on && caffeinate) {
      caffeinate.kill()
      caffeinate = null
    }
  }

  async function poll() {
    polling = true
    let running = 0
    try {
      cache.at = 0
      const cur = await getSessions()
      running = cur.filter((s) => s.status === 'running').length
      if (prev) {
        const diff = diffSessions(prev, cur)
        if (diff.changed.length || diff.removed.length) emit('sessions', diff)
        for (const t of transitions(prev, cur)) notify(t)
      }
      prev = cur
    } catch (e) {
      console.error(`poll failed: ${e.message}`)
    }
    const now = await getHealth()
    if (JSON.stringify(now) !== lastHealth) {
      lastHealth = JSON.stringify(now)
      emit('health', now)
    }
    setCaffeinate(running > 0)
    polling = false
    pollTimer = setTimeout(poll, pollAgain ? 0 : running ? 2000 : 15000)
    pollAgain = false
  }

  // poll right now (after the bridge itself changed something)
  function kick() {
    cache.at = 0
    if (pollTimer === null && !polling) return // poller not started (tests)
    if (polling) {
      pollAgain = true
      return
    }
    clearTimeout(pollTimer)
    poll()
  }

  const ping = setInterval(() => {
    for (const res of streams) res.write(': ping\n\n')
  }, 20000)
  ping.unref()

  // ---- HTTP ----

  async function api(req, res, url) {
    const route = `${req.method} ${url.pathname}`

    if (!(config.allowedLogins || []).includes(req.headers['tailscale-user-login'])) throw fail(403, 'forbidden')

    if (route === 'POST /api/pair') {
      const { code } = await readJson(req)
      const token = redeemPairCode(dir, code)
      if (!token) throw fail(401, 'wrong or expired code')
      return sendJson(res, 200, { token })
    }

    if (!checkToken(dir, req.headers.authorization)) throw fail(401, 'unauthorized')

    if (route === 'GET /api/health') return sendJson(res, 200, await getHealth())

    if (route === 'GET /api/sessions') {
      const filter = url.searchParams.get('filter') || 'all'
      const limit = Number(url.searchParams.get('limit') || 100)
      if (!['running', 'waiting', 'done', 'unread', 'all'].includes(filter)) throw fail(400, 'bad filter')
      if (!Number.isInteger(limit) || limit < 1) throw fail(400, 'bad limit')
      return sendJson(res, 200, { sessions: filterSessions(await getSessions(), filter, limit) })
    }

    if (route === 'POST /api/sessions') {
      const { prompt, effort = 'medium', account = 'u0', model } = await readJson(req)
      if (model != null && !parseModel(model)) throw fail(400, 'bad model')
      if (typeof prompt !== 'string' || !prompt.trim()) throw fail(400, 'prompt is required')
      if (!EFFORTS.includes(effort)) throw fail(400, 'bad effort')
      const acct = await checkAccount(account)
      // through the daemon so the task can ask and wait for approvals; `aside exec` only if that fails
      const id = await asideApi.start(acct, { prompt, effort, model }).catch((e) => {
        console.error(`start through Aside failed, using aside exec: ${e.message}`)
        return startSession(prompt, effort, acct, model)
      })
      kick()
      return sendJson(res, 200, { id })
    }

    if (route === 'GET /api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
      res.write(`event: sessions\ndata: ${JSON.stringify({ changed: [], removed: [] })}\n\n`)
      streams.add(res)
      res.on('close', () => streams.delete(res))
      return
    }

    if (route === 'GET /api/file') {
      const file = url.searchParams.get('path') || ''
      const m = FILE_RE.exec(file)
      if (!m || file.includes('..')) throw fail(400, 'bad path')
      const data = await repl(REPL_FILE.replace('__PATH__', JSON.stringify(file)), await checkAccount('u' + m[1]))
      res.writeHead(200, { 'Content-Type': TYPES['.' + m[2]] || 'image/jpeg', 'Cache-Control': 'private, max-age=3600' })
      return res.end(Buffer.from(data, 'base64'))
    }

    // a file from the phone, saved in the account's Aside folder so the agent can open it: the app puts the path in the prompt
    if (route === 'POST /api/uploads') {
      const account = await checkAccount(url.searchParams.get('account') || 'u0')
      const name = safeName(url.searchParams.get('name'))
      const data = await readBody(req, 25 * 1024 * 1024)
      if (!data.length) throw fail(400, 'empty file')
      const folder = path.join(asideDir, 'u', account.slice(1), 'pocket-uploads')
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
      let file = path.join(folder, stamp + '-' + name)
      for (let n = 2; fs.existsSync(file); n++) file = path.join(folder, stamp + '-' + n + '-' + name)
      fs.writeFileSync(file, data, { mode: 0o600 })
      return sendJson(res, 200, { path: file, name, size: data.length })
    }

    // Gmail threads to attach: the agent gets the thread id and reads it with gmail.getThread
    if (route === 'GET /api/emails') {
      const account = await checkAccount(url.searchParams.get('account') || 'u0')
      const q = (url.searchParams.get('q') || '').trim() || 'in:inbox'
      if (q.length > 300) throw fail(400, 'bad q')
      const uid = url.searchParams.get('uid')
      if (uid != null && uid !== '' && !/^\d{1,2}$/.test(uid)) throw fail(400, 'bad uid')
      const code = REPL_EMAILS.replace('__Q__', () => JSON.stringify(q)).replace('__UID__', () => (uid ? String(Number(uid)) : 'null'))
      return sendJson(res, 200, await repl(code, account))
    }

    if (route === 'GET /api/accounts') return sendJson(res, 200, { accounts: await getAccounts() })
    if (route === 'GET /api/models') {
      return sendJson(res, 200, await getModels(await checkAccount(url.searchParams.get('account') || 'u0')))
    }
    if (route === 'GET /api/projects' || route === 'GET /api/routines') {
      const account = await checkAccount(url.searchParams.get('account') || 'u0')
      if (route === 'GET /api/projects') return sendJson(res, 200, { projects: await asideApi.projects(account) })
      const routines = await asideApi.routines(account)
      // why the last run failed, for the routines that failed; and, when Retry is allowed, the permission mode a retry would run with
      const retry = config.allowRoutineRetry === true
      await Promise.all(routines.map(async (r) => {
        const errored = r.lastRunStatus === 'errored'
        if (retry) r.permissionMode = null
        if (!r.lastRunSessionId || !(errored || retry)) return
        const last = await cliJson(['session', 'inspect', r.lastRunSessionId, '--account', sel(account), '--json'])
        if (errored) r.lastRunError = last.error ?? null
        if (retry) r.permissionMode = last.session.permissionMode ?? null
      }))
      return sendJson(res, 200, { routines })
    }

    if (route === 'GET /api/memory' || route === 'GET /api/memory/file') {
      const account = await checkAccount(url.searchParams.get('account') || 'u0')
      if (route === 'GET /api/memory') {
        const q = (url.searchParams.get('q') || '').trim()
        if (!q || q.length > 200) throw fail(400, 'bad q')
        const found = await cliJson(['memory', 'search', '--account', sel(account), '--json', '-n', '10', '--', q])
        return sendJson(res, 200, { results: found.map((r) => ({ path: r.path.replace(MEMORY_DIR_RE, ''), title: r.title, excerpt: r.excerpt, score: r.score })) })
      }
      const file = url.searchParams.get('path') || ''
      if (!MEMORY_RE.test(file) || file.includes('..')) throw fail(400, 'bad path')
      const text = await cliOk(['memory', 'show', '--account', sel(account), '--', file])
      if (!text) throw fail(404, 'not found') // `memory show` prints nothing for a file that does not exist
      return sendJson(res, 200, { path: file, text })
    }

    if (route === 'GET /api/push/key') {
      const push = await import('./push.js')
      return sendJson(res, 200, { publicKey: push.publicKey() })
    }
    if (route === 'POST /api/push/subscribe') {
      const { subscription } = await readJson(req)
      if (!subscription?.endpoint) throw fail(400, 'subscription is required')
      const push = await import('./push.js')
      try {
        push.subscribe(subscription)
      } catch (e) {
        throw fail(400, e.message)
      }
      return sendJson(res, 200, { ok: true })
    }
    // Settings switch: is this device getting pushes, and turning them off.
    if (route === 'POST /api/push/status' || route === 'POST /api/push/unsubscribe') {
      const { endpoint } = await readJson(req)
      if (typeof endpoint !== 'string' || !endpoint) throw fail(400, 'endpoint is required')
      const push = await import('./push.js')
      if (route === 'POST /api/push/status') return sendJson(res, 200, { subscribed: push.isSubscribed(endpoint) })
      return sendJson(res, 200, { ok: true, removed: push.unsubscribe(endpoint) })
    }
    if (route === 'POST /api/push/test') {
      const push = await import('./push.js')
      const results = await push.sendPush({ title: 'Aside Pocket', body: 'Test notification', sessionId: '', kind: 'done' })
      return sendJson(res, 200, { results: results.map((r) => ({ status: r.status })) })
    }

    if (route === 'POST /api/voice') {
      const mime = req.headers['content-type'] || ''
      if (!mime.startsWith('audio/')) throw fail(415, 'Content-Type must be audio/*')
      const audio = await readBody(req, 10 * 1024 * 1024)
      // iOS sometimes hands over an empty or header-only recording (mic busy, permission sheet, very short press)
      if (audio.length < 1000) throw fail(400, 'no audio was recorded on the phone (' + audio.length + ' bytes)')
      const voice = await import('./voice.js')
      return sendJson(res, 200, { text: await voice.transcribe(audio, mime) })
    }

    const m = /^\/api\/sessions\/([^/]+)(?:\/([a-z]+))?$/.exec(url.pathname)
    if (m) {
      const [, id, action] = m
      if (!ID_RE.test(id)) throw fail(400, 'bad session id')

      if (req.method === 'GET' && !action) {
        const limit = Number(url.searchParams.get('limit') || 60)
        if (!Number.isInteger(limit) || limit < 1) throw fail(400, 'bad limit')
        return sendJson(res, 200, await getDetail(id, Math.min(limit, 600)))
      }
      const account = await accountOf(id)

      if (req.method === 'GET' && action === 'screenshot') {
        const { session } = await cliJson(['session', 'inspect', id, '--account', sel(account), '--json'])
        const target = session.activeTabTargetId
        // until the agent opens its own tab, activeTabTargetId is the owner's tab (the anchor): never show that one
        const own = TARGET_RE.test(target || '') && target !== session.browserBinding?.anchorTargetId
        const data = own ? await repl(REPL_SHOT.replace('__TARGET__', JSON.stringify(target)), account) : null
        if (!data) throw fail(404, 'no tab')
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' })
        return res.end(Buffer.from(data, 'base64'))
      }

      // the owner's answer to what a waiting session asks, sent with Aside's own answer call (aside-api.js answer)
      if (req.method === 'POST' && action === 'answer') {
        const want = parseAnswer(await readJson(req))
        if (!want) throw fail(400, 'bad answer')
        if (answering.has(id)) throw fail(409, 'already answering this session')
        answering.add(id)
        try {
          const r = await asideApi.answer(account, id, want)
          if (!r || !r.ok) {
            const e = ANSWER_ERRORS[r && r.code] || ANSWER_ERRORS.default
            throw fail(e[0], e[1])
          }
        } finally {
          answering.delete(id)
        }
        cache.at = 0
        kick()
        return sendJson(res, 200, { ok: true })
      }

      if (req.method === 'POST' && ['resume', 'steer', 'queue'].includes(action)) {
        // a routine run keeps the routine's permission mode, which may be full access
        if (config.allowRoutineRetry !== true && await asideApi.isRoutine(account, id)) {
          throw fail(403, 'routine retry is disabled')
        }
        const { prompt } = await readJson(req)
        if (typeof prompt !== 'string' || !prompt.trim()) throw fail(400, 'prompt is required')
        if (action === 'resume') await resumeSession(id, prompt, account)
        else await cliOk(['session', action, id, '--account', sel(account), '--', prompt])
        kick()
        return sendJson(res, 200, { ok: true })
      }

      if (req.method === 'POST' && ['stop', 'archive'].includes(action)) {
        await cliOk(['session', action, id, '--account', sel(account)])
        kick()
        return sendJson(res, 200, { ok: true })
      }

      if (req.method === 'POST' && action === 'model') {
        const m = parseModel((await readJson(req)).model)
        if (!m) throw fail(400, 'bad model')
        const { session } = await cliJson(['session', 'inspect', id, '--account', sel(account), '--json'])
        const model = { ...session.model, provider: m[1], modelId: m[2] }
        await asideApi.setModel(account, id, model)
        return sendJson(res, 200, { ok: true })
      }

      if (req.method === 'POST' && (action === 'pin' || action === 'unpin')) {
        if (action === 'pin') pins.add(account + ':' + id)
        else pins.delete(account + ':' + id)
        savePins()
        cache.at = 0
        kick()
        return sendJson(res, 200, { ok: true, pinned: action === 'pin' })
      }

      if (req.method === 'POST' && action === 'read') {
        await asideApi.markRead(account, id)
        kick()
        return sendJson(res, 200, { ok: true })
      }
    }

    throw fail(404, 'not found')
  }

  const server = http.createServer(async (req, res) => {
    let url
    try {
      url = new URL(req.url, 'http://localhost')
      decodeURIComponent(url.pathname)
    } catch {
      return sendJson(res, 400, { error: 'bad url' })
    }
    if (!url.pathname.startsWith('/api/')) return serveStatic(url.pathname, res)
    try {
      await api(req, res, url)
      if (req.method !== 'GET') console.log(`${req.method} ${url.pathname} ${res.statusCode}`)
    } catch (e) {
      const status = e.status || 500
      console.error(`${req.method} ${url.pathname} ${status} ${e.message}`)
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'internal error' : e.message })
    }
  })

  function close() {
    clearTimeout(pollTimer)
    clearInterval(ping)
    setCaffeinate(false)
    for (const res of streams) res.end()
    server.close()
  }

  return { server, config, run, startPoller: poll, close }
}

// KEY=VALUE lines of <data dir>/env -> process.env (keeps secrets out of the LaunchAgent plist)
function loadEnvFile() {
  const file = path.join(DATA_DIR, 'env')
  if (!fs.existsSync(file)) return
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (m) process.env[m[1]] = m[2]
  }
}

if (import.meta.main) {
  loadEnvFile()
  const app = createApp()
  if (!app.config.asideCli || !app.config.allowedLogins) {
    console.error('config.json has no asideCli or allowedLogins. Run: aside-pocket setup')
    process.exit(1)
  }
  app.server.listen(app.config.port, '127.0.0.1', () => {
    console.log(`Aside Pocket bridge on http://127.0.0.1:${app.config.port}`)
    app.startPoller()
    ensureSavedSessions(app.run).then((r) => console.log('CLI save-sessions: ' + r))
  })
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      app.close()
      process.exit(0)
    })
  }
}
