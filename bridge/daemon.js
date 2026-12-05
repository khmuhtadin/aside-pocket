// Talks to the local Aside daemon's tRPC API the same way the official Aside CLI does.
// Aside 2.0 runs every `aside repl` from the CLI as an incognito session, and incognito sessions no longer get
// aside.sessions / aside.projects / aside.routines / aside.settings. The daemon still serves those procedures to a
// "cli" client, so the bridge signs in like the CLI: it asks the daemon for a challenge, has the CLI binary sign it
// with Aside's installation key (cliSigner) and sends the procedures over HTTP.
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const DAEMON_URL = 'http://127.0.0.1:21420'
const HELPER_PATH = fileURLToPath(new URL('./sign-helper.cjs', import.meta.url))
const PREFIX = Buffer.from('Aside Daemon Auth v1\0')
const TIMEOUT_MS = 20000
const MARGIN_MS = 60000 // get a new token a minute before the old one runs out

function fail(status, message) {
  return Object.assign(new Error(message), { status })
}

// Signs a daemon challenge inside the official Aside CLI binary: only that binary has the keychain entitlement for
// Aside's installation key (a plain node process gets -34018 "A required entitlement is not present"). The CLI is a
// Node single-executable app, so sign-helper.cjs is preloaded into it with NODE_OPTIONS and exits before the CLI runs.
// -> async (challengeB64) => base64 signature
// cliPath = the Aside CLI from config.json (asideCli)
export function cliSigner({ cliPath, helper = HELPER_PATH, runFile = execFile } = {}) {
  return (challengeB64) => new Promise((resolve, reject) => {
    const input = Buffer.concat([PREFIX, Buffer.from(challengeB64, 'base64')]).toString('base64')
    const env = { ...process.env, ASIDE_POCKET_SIGN: input, NODE_OPTIONS: `--require ${JSON.stringify(helper)}` }
    runFile(cliPath, ['--version'], { env, timeout: 15000 }, (err, stdout) => {
      let out = null
      try {
        out = JSON.parse(String(stdout).trim().split('\n')[0])
      } catch {}
      if (out && typeof out.signature === 'string') return resolve(out.signature)
      const why = (out && out.error) || (err && err.message) || 'no signature'
      reject(fail(502, 'Aside sign-in failed: ' + String(why).slice(0, 200)))
    })
  })
}

// -> { query(path, input), mutate(path, input) }. fetchImpl and sign are injectable for tests.
export function createDaemon({ baseUrl = DAEMON_URL, sign, fetchImpl = globalThis.fetch } = {}) {
  let token = null // { value, expiresAt }
  let pending = null

  const timed = (url, init = {}) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })

  async function signIn() {
    const res = await timed(`${baseUrl}/auth/daemon/challenge?clientKind=cli`)
    if (!res.ok) throw fail(502, `Aside sign-in failed: challenge ${res.status}`)
    const { challenge, challengeId } = await res.json()
    const signedChallenge = await sign(challenge)
    const session = await timed(`${baseUrl}/auth/daemon/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId, signedChallenge }),
    })
    if (!session.ok) throw fail(502, `Aside sign-in failed: session ${session.status}`)
    const body = await session.json()
    return { value: body.access_token, expiresAt: Date.now() + Number(body.expiresInSeconds || 300) * 1000 }
  }

  async function getToken() {
    if (token && token.expiresAt - MARGIN_MS > Date.now()) return token.value
    pending ??= signIn().then((t) => (token = t), (e) => { token = null; throw e }).finally(() => (pending = null))
    return (await pending).value
  }

  async function call(type, path, input) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const headers = { Authorization: `AsideDaemonSessionToken ${await getToken()}` }
      let res
      if (type === 'query') {
        const qs = input === undefined ? '' : '?input=' + encodeURIComponent(JSON.stringify(input))
        res = await timed(`${baseUrl}/trpc/${path}${qs}`, { headers })
      } else {
        res = await timed(`${baseUrl}/trpc/${path}`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(input ?? {}),
        })
      }
      if (res.status === 401 && attempt === 1) {
        token = null // token expired or the daemon restarted
        continue
      }
      let body
      try {
        body = await res.json()
      } catch {
        throw fail(502, `Aside ${path}: HTTP ${res.status}`)
      }
      if (body.error) {
        const message = body.error.message || body.error.json?.message || 'Aside error'
        const code = body.error.data?.code || body.error.code
        throw fail(code === 'NOT_FOUND' || /not found/i.test(message) ? 404 : 502, String(message).slice(0, 300))
      }
      return body.result?.data
    }
    throw fail(502, 'Aside refused the bridge sign-in')
  }

  return {
    query: (path, input) => call('query', path, input),
    mutate: (path, input) => call('mutation', path, input),
  }
}
