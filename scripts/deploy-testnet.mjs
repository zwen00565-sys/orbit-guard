import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Address,
  Asset,
  DEFAULT_RPC_URL,
  Keypair,
  Networks,
  Operation,
  OrbitGuardClient,
  StrKey,
  TransactionBuilder,
  explorerContractUrl,
  explorerTxUrl,
  rpc,
} from '../packages/sdk/src/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const KEY_FILE = path.join(REPO_ROOT, '.testnet-keys/keys.json')
const WASM_PATH = path.join(REPO_ROOT, 'target/wasm32v1-none/release/orbit_guard.wasm')
const DEPLOY_OUT = path.join(REPO_ROOT, 'deployments/testnet.json')
const STELLAR_BIN = process.env.STELLAR_BIN || 'stellar'
const RPC_URL = process.env.STELLAR_RPC_URL || DEFAULT_RPC_URL
const PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET

if (!fs.existsSync(KEY_FILE)) {
  throw new Error('Missing .testnet-keys/keys.json. Run `pnpm keys` first.')
}
if (!fs.existsSync(WASM_PATH)) {
  throw new Error(`Missing ${WASM_PATH}. Run \`stellar contract build\` first.`)
}

const rawKeys = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'))
const ownerKp = Keypair.fromSecret(rawKeys.owner.secretKey)
const agentKp = Keypair.fromSecret(rawKeys.agent.secretKey)
const merchantKp = Keypair.fromSecret(rawKeys.merchant.secretKey)

const server = new rpc.Server(RPC_URL)

async function ensureAccountExists(targetPublic, startingBalanceXlm, label) {
  try {
    await server.getAccount(targetPublic)
    console.log(`Account ${label} (${targetPublic}) already exists on Testnet.`)
    return null
  } catch {
    console.log(`Funding ${label} (${targetPublic}) with ${startingBalanceXlm} XLM from Owner...`)
    const ownerAcct = await server.getAccount(ownerKp.publicKey())
    const tx = new TransactionBuilder(ownerAcct, {
      fee: '10000',
      networkPassphrase: PASSPHRASE,
    })
      .addOperation(
        Operation.createAccount({
          destination: targetPublic,
          startingBalance: String(startingBalanceXlm),
        }),
      )
      .setTimeout(30)
      .build()
    tx.sign(ownerKp)
    const sent = await server.sendTransaction(tx)
    if (sent.status === 'ERROR') {
      throw new Error(`createAccount ${label} failed: ${JSON.stringify(sent)}`)
    }
    let resp = await server.getTransaction(sent.hash)
    const deadline = Date.now() + 45_000
    while (resp.status === 'NOT_FOUND' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 1500))
      resp = await server.getTransaction(sent.hash)
    }
    if (resp.status !== 'SUCCESS') {
      throw new Error(`createAccount ${label} ended with ${resp.status}`)
    }
    console.log(`  Funded ${label}: tx ${sent.hash} (ledger ${resp.ledger})`)
    return { txHash: sent.hash, ledger: resp.ledger, explorerUrl: explorerTxUrl(sent.hash) }
  }
}

async function sendAndWait(builtTx, signerKp, label) {
  const sim = await server.simulateTransaction(builtTx)
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label} simulation failed: ${sim.error}`)
  }
  const prepared = rpc.assembleTransaction(builtTx, sim).build()
  prepared.sign(signerKp)
  const sent = await server.sendTransaction(prepared)
  if (sent.status === 'ERROR') {
    throw new Error(`${label} sendTransaction ERROR: ${JSON.stringify(sent.errorResult || sent)}`)
  }
  let resp = await server.getTransaction(sent.hash)
  const deadline = Date.now() + 60_000
  while (resp.status === 'NOT_FOUND' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1500))
    resp = await server.getTransaction(sent.hash)
  }
  if (resp.status !== 'SUCCESS') {
    throw new Error(`${label} tx ${sent.hash} ended with ${resp.status}`)
  }
  return { sent, resp }
}

async function main() {
  // 1. Ensure Owner is funded
  await server.getAccount(ownerKp.publicKey()).catch(() => {
    throw new Error(
      `Owner account ${ownerKp.publicKey()} is not funded yet. Open:\nhttps://friendbot.stellar.org/?addr=${ownerKp.publicKey()}`,
    )
  })
  const latestLedger = (await server.getLatestLedger()).sequence
  console.log(`Connected to ${RPC_URL} (latestLedger=${latestLedger})`)

  // 2. Fund Agent and Merchant from Owner (only 1 Friendbot request ever needed!)
  const fundAgentTx = await ensureAccountExists(agentKp.publicKey(), '100', 'agent')
  const fundMerchantTx = await ensureAccountExists(merchantKp.publicKey(), '20', 'merchant')

  // 3. Resolve native XLM SAC contract ID for Testnet
  const nativeTokenId = Asset.native().contractId(PASSPHRASE)
  console.log(`Native XLM SAC (Testnet): ${nativeTokenId}`)

  // 4. Upload & instantiate compiled orbit_guard.wasm directly via @stellar/stellar-sdk (zero external CLI required!)
  const wasmBytes = fs.readFileSync(WASM_PATH)
  const wasmHash = crypto.createHash('sha256').update(wasmBytes).digest()
  console.log(`Uploading ${WASM_PATH} (${wasmBytes.length} bytes, sha256=${wasmHash.toString('hex').slice(0, 12)}...)...`)
  const ownerAcct1 = await server.getAccount(ownerKp.publicKey())
  const uploadBuilt = new TransactionBuilder(ownerAcct1, {
    fee: '10000',
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(Operation.uploadContractWasm({ wasm: wasmBytes }))
    .setTimeout(30)
    .build()
  const { sent: uploadSent, resp: uploadResp } = await sendAndWait(uploadBuilt, ownerKp, 'uploadContractWasm')
  console.log(`  WASM uploaded: tx ${uploadSent.hash} (ledger ${uploadResp.ledger})`)

  console.log('Instantiating OrbitGuard contract on Stellar Testnet...')
  const salt = crypto.randomBytes(32)
  const ownerAcct2 = await server.getAccount(ownerKp.publicKey())
  const createBuilt = new TransactionBuilder(ownerAcct2, {
    fee: '10000',
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(
      Operation.createCustomContract({
        address: new Address(ownerKp.publicKey()),
        wasmHash,
        salt,
      }),
    )
    .setTimeout(30)
    .build()
  const { sent: createSent, resp: createResp } = await sendAndWait(createBuilt, ownerKp, 'createCustomContract')
  const rawAddr = createResp.returnValue?.address()?.contractId()
  if (!rawAddr) {
    throw new Error(`Could not extract deployed contract ID from returnValue of tx ${createSent.hash}`)
  }
  const contractId = StrKey.encodeContract(rawAddr)
  console.log(`Deployed OrbitGuard contract: ${contractId}`)
  console.log(`  Create tx: ${createSent.hash} (ledger ${createResp.ledger})`)
  console.log(`  Explorer:  ${explorerContractUrl(contractId)}`)

  // 5. Initialize vault, deposit 20 XLM, register agent policy
  const og = new OrbitGuardClient({
    contractId,
    rpcUrl: RPC_URL,
    networkPassphrase: PASSPHRASE,
  })

  console.log('Calling initialize(owner, nativeXlmSac)...')
  const initTx = await og.initialize(ownerKp, nativeTokenId)
  console.log(`  initialize OK: ${initTx.txHash} (ledger ${initTx.ledger})`)

  console.log('Calling deposit(owner, 20 XLM)...')
  const depositTx = await og.deposit(ownerKp, 200_000_000n) // 20 XLM
  console.log(`  deposit OK: ${depositTx.txHash} (ledger ${depositTx.ledger})`)

  const expiresAtLedger = (await server.getLatestLedger()).sequence + 500_000 // ~30 days
  console.log(`Calling register_agent(perTx=0.5 XLM, window=1.2 XLM / 17280 ledgers, expires=${expiresAtLedger})...`)
  const registerTx = await og.registerAgent(ownerKp, {
    agentPublicKey: agentKp.publicKey(),
    perTxCapStroops: 5_000_000n,
    windowCapStroops: 12_000_000n,
    windowLedgers: 17_280,
    expiresAtLedger,
    allowedMerchants: [merchantKp.publicKey()],
  })
  console.log(`  register_agent OK: ${registerTx.txHash} (ledger ${registerTx.ledger})`)

  const deployment = {
    network: 'testnet',
    networkPassphrase: PASSPHRASE,
    protocolVersion: 30,
    rpcUrl: RPC_URL,
    contractId,
    contractExplorerUrl: explorerContractUrl(contractId),
    nativeTokenSac: nativeTokenId,
    deployedAt: new Date().toISOString(),
    accounts: {
      owner: ownerKp.publicKey(),
      agent: agentKp.publicKey(),
      merchant: merchantKp.publicKey(),
    },
    policy: {
      perTxCapStroops: '5000000',
      perTxCapXlm: '0.5',
      windowCapStroops: '12000000',
      windowCapXlm: '1.2',
      windowLedgers: 17_280,
      expiresAtLedger,
      allowedMerchants: [merchantKp.publicKey()],
    },
    transactions: {
      fundAgent: fundAgentTx,
      fundMerchant: fundMerchantTx,
      uploadWasm: { txHash: uploadSent.hash, ledger: uploadResp.ledger, explorerUrl: explorerTxUrl(uploadSent.hash) },
      createContract: { txHash: createSent.hash, ledger: createResp.ledger, explorerUrl: explorerTxUrl(createSent.hash) },
      initialize: { txHash: initTx.txHash, ledger: initTx.ledger, explorerUrl: initTx.explorerUrl },
      deposit: { txHash: depositTx.txHash, ledger: depositTx.ledger, explorerUrl: depositTx.explorerUrl },
      registerAgent: { txHash: registerTx.txHash, ledger: registerTx.ledger, explorerUrl: registerTx.explorerUrl },
    },
  }

  fs.mkdirSync(path.dirname(DEPLOY_OUT), { recursive: true })
  fs.writeFileSync(DEPLOY_OUT, JSON.stringify(deployment, null, 2) + '\n')
  console.log(`\nSaved public deployment manifest -> ${DEPLOY_OUT}`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
