// Runs the official Aside CLI. At most 4 short calls at once; the rest wait in a queue.
import { execFile, spawn } from 'node:child_process'

const MAX = 4

// file = path of the Aside CLI (config.asideCli)
export function createCli(file) {
  let active = 0
  const waiting = []

  function next() {
    while (active < MAX && waiting.length) {
      active++
      waiting.shift()()
    }
  }

  // short call -> {ok, stdout, stderr}
  function run(args, timeoutMs = 20000) {
    return new Promise((resolve) => {
      waiting.push(() => {
        execFile(file, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
          active--
          next()
          resolve({ ok: !err, stdout, stderr: stderr || (err ? err.message : '') })
        })
      })
      next()
    })
  }

  // long call (exec, resume): returns the child process, not counted in the queue
  function start(args) {
    return spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  }

  return { run, start }
}

// CLI runs are ephemeral while the Aside CLI setting saveSessions is false, and the daemon deletes an ephemeral
// session 15 minutes after it goes idle (EPHEMERAL_SESSION_RETENTION_MS = 9e5). A long task started from the phone
// then vanished from Pocket and from Aside. Turn saving on once at startup so every phone task is kept.
// runCli = run of createCli(). -> 'on' (already), 'enabled' (just turned on) or 'failed: …'
export async function ensureSavedSessions(runCli) {
  const got = await runCli(['settings', 'get'])
  try {
    if (got.ok && JSON.parse(got.stdout).saveSessions === true) return 'on'
  } catch {}
  const set = await runCli(['settings', 'save-sessions', 'enable'])
  return set.ok ? 'enabled' : 'failed: ' + String(set.stderr || '').trim().split('\n').pop()
}
