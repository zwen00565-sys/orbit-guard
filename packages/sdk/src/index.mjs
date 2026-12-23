import crypto from 'node:crypto'
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk'

export { Address, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, rpc }

export const DEFAULT_RPC_URL =
  process.env.STELLAR_RPC_URL || 'https://soroban-rpc.testnet.stellar.gateway.fm'
export const DEFAULT_NETWORK_PASSPHRASE =
  process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET
export const STROOPS_PER_XLM = 10_000_000n

export const ERROR_CODES = Object.freeze({
  1: 'AlreadyInitialized',
  2: 'NotInitialized',
  3: 'VaultPaused',
  4: 'InvalidAmount',
  5: 'InvalidPolicy',
  6: 'AgentNotFound',
  7: 'AgentRevoked',
  8: 'AgentExpired',
  9: 'MerchantNotAllowed',
  10: 'ExceedsPerTxCap',
  11: 'ExceedsWindowCap',
  12: 'InvoiceAlreadyPaid',
  13: 'InsufficientVaultBalance',
  14: 'Overflow',
})

export function parseContractError(errText) {
  const str = String(errText || '')
  const match = str.match(/Error\(Contract,\s*#(\d+)\)/i)
  if (!match) return null
  const code = Number(match[1])
  return { code, name: ERROR_CODES[code] || `UnknownError_${code}`, raw: str }
}

export function deriveInvoiceId({ resource, nonce, amountStroops, merchant }) {
  const preimage = `${resource}|${nonce}|${String(amountStroops)}|${merchant}`
  return crypto.createHash('sha256').update(preimage).digest()
}

export function createX402Challenge({
  contractId,
  merchant,
  amountStroops,
  resource,
  nonce = crypto.randomBytes(12).toString('hex'),
  tenantMemo = 1001,
  networkPassphrase = DEFAULT_NETWORK_PASSPHRASE,
  rpcUrl = DEFAULT_RPC_URL,
}) {
  const invoiceBuf = deriveInvoiceId({ resource, nonce, amountStroops, merchant })
  return {
    protocol: 'x402-stellar-soroban-v1',
    network: networkPassphrase,
    rpcUrl,
    contractId,
    merchant,
    asset: 'native:XLM',
    amountStroops: String(amountStroops),
    amountXlm: formatXlm(amountStroops),
    resource,
    nonce,
    invoiceId: invoiceBuf.toString('hex'),
    tenantMemo: Number(tenantMemo),
    expiresAt: Math.floor(Date.now() / 1000) + 300,
  }
}

export function formatXlm(stroops) {
  const v = BigInt(stroops)
  const neg = v < 0n ? '-' : ''
  const abs = v < 0n ? -v : v
  const whole = abs / STROOPS_PER_XLM
  const frac = String(abs % STROOPS_PER_XLM).padStart(7, '0').replace(/0+$/, '')
  return `${neg}${whole}.${frac || '0'}`
}

export function parseXlmToStroops(xlmStr) {
  const s = String(xlmStr).trim()
  if (!/^\d+(\.\d{1,7})?$/.test(s)) {
    throw new Error(`Invalid XLM amount: ${xlmStr}`)
  }
  const [whole, frac = ''] = s.split('.')
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, '0'))
}

export function normalizeBigInts(value) {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(normalizeBigInts)
  if (value && typeof value === 'object') {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return Buffer.from(value).toString('hex')
    }
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, normalizeBigInts(v)]),
    )
  }
  return value
}

export function explorerContractUrl(contractId) {
  return `https://stellar.expert/explorer/testnet/contract/${contractId}`
}

export function explorerTxUrl(txHash) {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`
}

export class OrbitGuardClient {
  constructor({
    contractId,
    rpcUrl = DEFAULT_RPC_URL,
    networkPassphrase = DEFAULT_NETWORK_PASSPHRASE,
  }) {
    this.contractId = contractId
    this.rpcUrl = rpcUrl
    this.networkPassphrase = networkPassphrase
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') })
    this.contract = new Contract(contractId)
  }

  async simulateRead(method, args, sourcePublicKey) {
    const account = await this.server.getAccount(sourcePublicKey)
    const tx = new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build()

    const sim = await this.server.simulateTransaction(tx)
    if (rpc.Api.isSimulationError(sim)) {
      const parsed = parseContractError(sim.error)
      const err = new Error(parsed ? `${parsed.name} (#${parsed.code})` : sim.error)
      err.contractError = parsed
      throw err
    }
    const retval = sim.result?.retval
    return retval ? scValToNative(retval) : null
  }

  async invokeWrite(method, args, signerKeypair, { timeoutSec = 30, baseFee = '10000' } = {}) {
    const sourcePublic = signerKeypair.publicKey()
    const account = await this.server.getAccount(sourcePublic)
    const built = new TransactionBuilder(account, {
      fee: baseFee,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(timeoutSec)
      .build()

    const sim = await this.server.simulateTransaction(built)
    if (rpc.Api.isSimulationError(sim)) {
      const parsed = parseContractError(sim.error)
      const err = new Error(parsed ? `${parsed.name} (#${parsed.code})` : sim.error)
      err.contractError = parsed
      err.phase = 'simulation'
      throw err
    }

    const prepared = rpc.assembleTransaction(built, sim).build()
    prepared.sign(signerKeypair)
    const sent = await this.server.sendTransaction(prepared)
    if (sent.status === 'ERROR') {
      throw new Error(`sendTransaction ERROR: ${JSON.stringify(sent.errorResult || sent)}`)
    }

    let getResp = await this.server.getTransaction(sent.hash)
    const deadline = Date.now() + 45_000
    while (getResp.status === 'NOT_FOUND' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 1500))
      getResp = await this.server.getTransaction(sent.hash)
    }

    if (getResp.status !== 'SUCCESS') {
      throw new Error(`Transaction ${sent.hash} ended with status ${getResp.status}`)
    }

    let value = null
    if (getResp.returnValue) {
      value = scValToNative(getResp.returnValue)
    }
    return {
      txHash: sent.hash,
      ledger: getResp.ledger,
      status: getResp.status,
      explorerUrl: explorerTxUrl(sent.hash),
      value,
    }
  }

  async initialize(ownerKp, tokenContractId) {
    return this.invokeWrite(
      'initialize',
      [Address.fromString(ownerKp.publicKey()).toScVal(), Address.fromString(tokenContractId).toScVal()],
      ownerKp,
    )
  }

  async deposit(fromKp, amountStroops) {
    return this.invokeWrite(
      'deposit',
      [Address.fromString(fromKp.publicKey()).toScVal(), nativeToScVal(BigInt(amountStroops), { type: 'i128' })],
      fromKp,
    )
  }

  async withdraw(ownerKp, toPublicKey, amountStroops) {
    return this.invokeWrite(
      'withdraw',
      [Address.fromString(toPublicKey).toScVal(), nativeToScVal(BigInt(amountStroops), { type: 'i128' })],
      ownerKp,
    )
  }

  async registerAgent(
    ownerKp,
    { agentPublicKey, perTxCapStroops, windowCapStroops, windowLedgers, expiresAtLedger, allowedMerchants = [] },
  ) {
    const merchantsScVal = xdr.ScVal.scvVec(
      allowedMerchants.map(addr => Address.fromString(addr).toScVal()),
    )
    return this.invokeWrite(
      'register_agent',
      [
        Address.fromString(agentPublicKey).toScVal(),
        nativeToScVal(BigInt(perTxCapStroops), { type: 'i128' }),
        nativeToScVal(BigInt(windowCapStroops), { type: 'i128' }),
        nativeToScVal(Number(windowLedgers), { type: 'u32' }),
        nativeToScVal(Number(expiresAtLedger), { type: 'u32' }),
        merchantsScVal,
      ],
      ownerKp,
    )
  }

  async setPaused(ownerKp, paused) {
    return this.invokeWrite('set_paused', [nativeToScVal(Boolean(paused), { type: 'bool' })], ownerKp)
  }

  async payX402(agentKp, { merchant, amountStroops, invoiceIdHex, tenantMemo = 1001 }) {
    const invoiceBuf = Buffer.from(invoiceIdHex, 'hex')
    if (invoiceBuf.length !== 32) {
      throw new Error(`invoiceIdHex must decode to 32 bytes, got ${invoiceBuf.length}`)
    }
    return this.invokeWrite(
      'pay_x402',
      [
        Address.fromString(agentKp.publicKey()).toScVal(),
        Address.fromString(merchant).toScVal(),
        nativeToScVal(BigInt(amountStroops), { type: 'i128' }),
        xdr.ScVal.scvBytes(invoiceBuf),
        nativeToScVal(BigInt(tenantMemo), { type: 'u64' }),
      ],
      agentKp,
    )
  }

  async getConfig(sourcePublicKey) {
    return normalizeBigInts(await this.simulateRead('get_config', [], sourcePublicKey))
  }

  async getVaultBalance(sourcePublicKey) {
    const val = await this.simulateRead('vault_balance', [], sourcePublicKey)
    return val === null ? '0' : String(val)
  }

  async getPolicy(agentPublicKey, sourcePublicKey = agentPublicKey) {
    return normalizeBigInts(
      await this.simulateRead('get_policy', [Address.fromString(agentPublicKey).toScVal()], sourcePublicKey),
    )
  }

  async getRemainingBudget(agentPublicKey, sourcePublicKey = agentPublicKey) {
    const val = await this.simulateRead(
      'get_remaining_budget',
      [Address.fromString(agentPublicKey).toScVal()],
      sourcePublicKey,
    )
    return val === null ? '0' : String(val)
  }

  async hasPaid(invoiceIdHex, sourcePublicKey) {
    const invoiceBuf = Buffer.from(invoiceIdHex, 'hex')
    return Boolean(await this.simulateRead('has_paid', [xdr.ScVal.scvBytes(invoiceBuf)], sourcePublicKey))
  }

  async getReceipt(invoiceIdHex, sourcePublicKey) {
    const invoiceBuf = Buffer.from(invoiceIdHex, 'hex')
    return normalizeBigInts(
      await this.simulateRead('get_receipt', [xdr.ScVal.scvBytes(invoiceBuf)], sourcePublicKey),
    )
  }

  async verifyX402Payment({ txHash, invoiceIdHex, expectedMerchant, expectedAmountStroops, sourcePublicKey }) {
    const tx = await this.server.getTransaction(txHash)
    if (tx.status !== 'SUCCESS') {
      return { ok: false, reason: `Transaction status is ${tx.status}, expected SUCCESS` }
    }
    const receipt = await this.getReceipt(invoiceIdHex, sourcePublicKey)
    if (!receipt) {
      return { ok: false, reason: 'On-chain PaymentReceipt not found for invoiceId' }
    }
    if (receipt.merchant !== expectedMerchant) {
      return { ok: false, reason: `Merchant mismatch: got ${receipt.merchant}, expected ${expectedMerchant}` }
    }
    if (BigInt(receipt.amount) !== BigInt(expectedAmountStroops)) {
      return {
        ok: false,
        reason: `Amount mismatch: got ${receipt.amount}, expected ${expectedAmountStroops}`,
      }
    }
    return {
      ok: true,
      txHash,
      ledger: tx.ledger,
      receipt,
      explorerUrl: explorerTxUrl(txHash),
    }
  }
}
