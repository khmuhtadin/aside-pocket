// Imported first by server.test.js: config.js reads ASIDE_POCKET_DIR when it is loaded, and push.js keeps its
// files there, so the push tests must never reach the real ~/.aside-pocket.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-pocket-test-'))
process.env.ASIDE_POCKET_DIR = dir
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }))
