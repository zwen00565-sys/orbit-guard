import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Keypair } from '../packages/sdk/src/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const KEY_DIR = path.join(REPO_ROOT, '.testnet-keys')
const KEY_FILE = path.join(KEY_DIR, 'keys.json')

fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 })

if (fs.existsSync(KEY_FILE)) {
  const existing = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'))
  console.log('Reusing existing disposable Testnet keypairs (.testnet-keys/keys.json):')
  for (const role of ['owner', 'agent', 'merchant']) {
    console.log(`  ${role.padEnd(8)}: ${existing[role].publicKey}`)
  }
  console.log('\nFriendbot URL (Owner only — script funds Agent & Merchant automatically):')
  console.log(`  https://friendbot.stellar.org/?addr=${existing.owner.publicKey}`)
  process.exit(0)
}

const keys = {}
for (const role of ['owner', 'agent', 'merchant']) {
  const kp = Keypair.random()
  keys[role] = {
    publicKey: kp.publicKey(),
    secretKey: kp.secret(),
  }
}

fs.writeFileSync(KEY_FILE, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 })
console.log('Generated 3 disposable Stellar Testnet keypairs in .testnet-keys/keys.json (gitignored):')
for (const role of ['owner', 'agent', 'merchant']) {
  console.log(`  ${role.padEnd(8)}: ${keys[role].publicKey}`)
}
console.log('\nFriendbot URL (Owner only — script funds Agent & Merchant automatically):')
console.log(`  https://friendbot.stellar.org/?addr=${keys.owner.publicKey}`)
