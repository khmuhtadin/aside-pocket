// Preloaded into the official Aside CLI binary with NODE_OPTIONS=--require (see daemon.js cliSigner). Only that binary
// carries the keychain entitlement for Aside's installation key, so the signature has to be made inside its process.
// Signs ASIDE_POCKET_SIGN (base64 signing input) with the CLI's native module, prints {signature} or {error}, and exits
// before the CLI itself starts.
const path = require('node:path')
const fs = require('node:fs')
const input = process.env.ASIDE_POCKET_SIGN
if (input) {
  let out
  try {
    const native = require(path.resolve(path.dirname(process.execPath), '../Resources/native/aside-native.node'))
    out = native.run('cdp-sign', JSON.stringify({ challenge: input }))
  } catch (e) {
    out = JSON.stringify({ error: e && e.message ? e.message : String(e) })
  }
  fs.writeSync(1, out + '\n')
  process.exit(0)
}
