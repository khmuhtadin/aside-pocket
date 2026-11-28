import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ensureSavedSessions } from '../cli.js'

const fake = (answers) => { const calls = []; return { calls, run: async (a) => { calls.push(a.join(' ')); return answers.shift() } } }

test('leaves saving alone when it is already on', async () => {
  const f = fake([{ ok: true, stdout: '{"saveSessions":true}' }])
  assert.equal(await ensureSavedSessions(f.run), 'on')
  assert.deepEqual(f.calls, ['settings get'])
})

test('turns saving on when CLI sessions are ephemeral', async () => {
  const f = fake([{ ok: true, stdout: '{"accountId":0,"saveSessions":false}' }, { ok: true, stdout: '' }])
  assert.equal(await ensureSavedSessions(f.run), 'enabled')
  assert.deepEqual(f.calls, ['settings get', 'settings save-sessions enable'])
})

test('reports a failure instead of throwing', async () => {
  const f = fake([{ ok: false, stdout: '', stderr: 'x' }, { ok: false, stdout: '', stderr: 'boom\nno keychain' }])
  assert.equal(await ensureSavedSessions(f.run), 'failed: no keychain')
})
