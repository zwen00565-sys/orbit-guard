import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_RPC_URL,
  Keypair,
  OrbitGuardClient,
  deriveInvoiceId,
  explorerContractUrl,
  formatXlm,
} from '../packages/sdk/src/index.mjs'
import { createGatewayServer } from '../apps/x402-gateway/src/server.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const KEY_FILE = path.join(REPO_ROOT, '.testnet-keys/keys.json')
const DEPLOY_FILE = path.join(REPO_ROOT, 'deployments/testnet.json')
const PROOF_OUT = path.join(REPO_ROOT, 'deployments/testnet-proof.json')

async function main() {
  const keys = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'))
  const dep = JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'))

  const ownerKp = Keypair.fromSecret(keys.owner.secretKey)
  const agentKp = Keypair.fromSecret(keys.agent.secretKey)
  const merchantPub = dep.accounts.merchant

  const og = new OrbitGuardClient({
    contractId: dep.contractId,
    rpcUrl: dep.rpcUrl || DEFAULT_RPC_URL,
    networkPassphrase: dep.networkPassphrase,
  })

  const server = createGatewayServer({
    contractId: dep.contractId,
    merchant: merchantPub,
    agent: agentKp.publicKey(),
    rpcUrl: dep.rpcUrl || DEFAULT_RPC_URL,
    networkPassphrase: dep.networkPassphrase,
    client: og,
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const proof = {
    executedAt: new Date().toISOString(),
    network: 'testnet',
    contractId: dep.contractId,
    contractExplorerUrl: explorerContractUrl(dep.contractId),
    checks: {},
  }

  try {
    // 1. Happy path: HTTP 402 -> Agent signs OrbitGuard.pay_x402 -> HTTP 200
    console.log('=== [1/4] Happy path: HTTP 402 -> On-chain pay_x402 -> HTTP 200 ===')
    const r402 = await fetch(`${baseUrl}/api/market-signal?pair=XLM-USD`)
    if (r402.status !== 402) throw new Error(`Expected 402, got ${r402.status}`)
    const challenge = JSON.parse(r402.headers.get('x-payment-required'))
    console.log(`  Got 402 challenge: ${challenge.amountXlm} XLM, invoiceId=${challenge.invoiceId.slice(0, 16)}...`)

    const payTx = await og.payX402(agentKp, {
      merchant: challenge.merchant,
      amountStroops: challenge.amountStroops,
      invoiceIdHex: challenge.invoiceId,
      tenantMemo: challenge.tenantMemo,
    })
    console.log(`  Settled on-chain: tx=${payTx.txHash} (ledger ${payTx.ledger})`)

    const r200 = await fetch(`${baseUrl}/api/market-signal?pair=XLM-USD`, {
      headers: {
        'x-payment-proof': payTx.txHash,
        'x-invoice-id': challenge.invoiceId,
      },
    })
    if (r200.status !== 200) throw new Error(`Expected 200 after payment, got ${r200.status}: ${await r200.text()}`)
    const paidBody = await r200.json()
    console.log(`  Verified 200 OK! signal=${paidBody.data.signal}`)
    proof.checks.happyPathX402 = {
      passed: true,
      initialHttpStatus: 402,
      finalHttpStatus: 200,
      amountXlm: challenge.amountXlm,
      invoiceId: challenge.invoiceId,
      txHash: payTx.txHash,
      ledger: payTx.ledger,
      explorerUrl: payTx.explorerUrl,
      signal: paidBody.data.signal,
    }

    // 2. Guardrail: Per-tx cap exceeded (1.5 XLM > 0.5 XLM cap)
    console.log('=== [2/4] Guardrail: Per-Tx Cap Exceeded (1.5 XLM > 0.5 XLM) ===')
    const rPrem = await fetch(`${baseUrl}/api/premium-report`)
    const premChallenge = JSON.parse(rPrem.headers.get('x-payment-required'))
    try {
      await og.payX402(agentKp, {
        merchant: premChallenge.merchant,
        amountStroops: premChallenge.amountStroops,
        invoiceIdHex: premChallenge.invoiceId,
        tenantMemo: premChallenge.tenantMemo,
      })
      throw new Error('BUG: over-cap payment should have been rejected!')
    } catch (err) {
      console.log(`  Correctly rejected on-chain: ${err.message}`)
      proof.checks.perTxCapBlocked = {
        passed: err.contractError?.code === 10,
        attemptedAmountXlm: premChallenge.amountXlm,
        error: err.message,
        errorCode: err.contractError?.code ?? null,
      }
    }

    // 3. Guardrail: Invoice replay attack blocked
    console.log('=== [3/4] Guardrail: Invoice Replay Attack Blocked ===')
    try {
      await og.payX402(agentKp, {
        merchant: challenge.merchant,
        amountStroops: challenge.amountStroops,
        invoiceIdHex: challenge.invoiceId,
        tenantMemo: challenge.tenantMemo,
      })
      throw new Error('BUG: replayed invoice should have been rejected!')
    } catch (err) {
      console.log(`  Correctly rejected on-chain: ${err.message}`)
      proof.checks.replayBlocked = {
        passed: err.contractError?.code === 12,
        replayedInvoiceId: challenge.invoiceId,
        error: err.message,
        errorCode: err.contractError?.code ?? null,
      }
    }

    // 4. Guardrail: Owner emergency pause blocks agent, resume restores
    console.log('=== [4/4] Guardrail: Emergency Pause & Resume ===')
    const pauseTx = await og.setPaused(ownerKp, true)
    console.log(`  Paused vault: tx=${pauseTx.txHash} (ledger ${pauseTx.ledger})`)
    let pauseError = null
    try {
      const pausedInv = deriveInvoiceId({
        resource: '/api/market-signal?pair=BTC-USD',
        nonce: 'pause-test-' + Date.now(),
        amountStroops: '5000000',
        merchant: merchantPub,
      }).toString('hex')
      await og.payX402(agentKp, {
        merchant: merchantPub,
        amountStroops: '5000000',
        invoiceIdHex: pausedInv,
        tenantMemo: 999,
      })
      throw new Error('BUG: payment during pause should have been rejected!')
    } catch (err) {
      pauseError = err
      console.log(`  Payment while paused blocked: ${err.message}`)
    } finally {
      const resumeTx = await og.setPaused(ownerKp, false)
      console.log(`  Resumed vault: tx=${resumeTx.txHash} (ledger ${resumeTx.ledger})`)
      proof.checks.emergencyPause = {
        passed: pauseError?.contractError?.code === 3,
        pauseTxHash: pauseTx.txHash,
        pauseLedger: pauseTx.ledger,
        pauseExplorerUrl: pauseTx.explorerUrl,
        blockedError: pauseError?.message ?? null,
        blockedErrorCode: pauseError?.contractError?.code ?? null,
        resumeTxHash: resumeTx.txHash,
        resumeLedger: resumeTx.ledger,
        resumeExplorerUrl: resumeTx.explorerUrl,
      }
    }

    // Capture live post-demo on-chain summary
    const [cfg, vaultBal, remaining] = await Promise.all([
      og.getConfig(merchantPub),
      og.getVaultBalance(merchantPub),
      og.getRemainingBudget(agentKp.publicKey(), merchantPub),
    ])
    proof.finalOnChainState = {
      vaultBalanceStroops: vaultBal,
      vaultBalanceXlm: formatXlm(vaultBal),
      totalPaidStroops: cfg.total_paid,
      totalPaidXlm: formatXlm(cfg.total_paid),
      paymentCount: Number(cfg.payment_count),
      paused: cfg.paused,
      remainingBudgetStroops: remaining,
      remainingBudgetXlm: formatXlm(remaining),
    }

    fs.writeFileSync(PROOF_OUT, JSON.stringify(proof, null, 2) + '\n')
    console.log(`\nSaved live Testnet proof -> ${PROOF_OUT}`)
    console.log(JSON.stringify(proof.finalOnChainState, null, 2))
  } finally {
    server.close()
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
