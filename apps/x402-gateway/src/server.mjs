import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_NETWORK_PASSPHRASE,
  DEFAULT_RPC_URL,
  OrbitGuardClient,
  createX402Challenge,
  explorerContractUrl,
  formatXlm,
} from '@orbit-guard/sdk'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const STATIC_DIR = path.join(REPO_ROOT, 'apps/web/dist')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, null, 2)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-payment-proof, x-invoice-id, x-payment-required',
    'access-control-expose-headers': 'x-payment-required',
    ...extraHeaders,
  })
  res.end(body)
}

export function loadDeployment() {
  const depPath = path.join(REPO_ROOT, 'deployments/testnet.json')
  if (!fs.existsSync(depPath)) return null
  return JSON.parse(fs.readFileSync(depPath, 'utf8'))
}

export function loadProof() {
  const proofPath = path.join(REPO_ROOT, 'deployments/testnet-proof.json')
  if (!fs.existsSync(proofPath)) return null
  return JSON.parse(fs.readFileSync(proofPath, 'utf8'))
}

export function createGatewayServer({
  contractId,
  merchant,
  agent,
  rpcUrl = DEFAULT_RPC_URL,
  networkPassphrase = DEFAULT_NETWORK_PASSPHRASE,
  client = null,
} = {}) {
  const dep = loadDeployment()
  const resolvedContractId = contractId || process.env.ORBITGUARD_CONTRACT_ID || dep?.contractId || ''
  const resolvedMerchant = merchant || process.env.ORBITGUARD_MERCHANT || dep?.accounts?.merchant || ''
  const resolvedAgent = agent || process.env.ORBITGUARD_AGENT || dep?.accounts?.agent || ''
  const og =
    client ||
    (resolvedContractId
      ? new OrbitGuardClient({
          contractId: resolvedContractId,
          rpcUrl,
          networkPassphrase,
        })
      : null)

  // Track issued challenges in memory to bind invoiceId -> exact endpoint price
  const challenges = new Map()

  const PAID_ROUTES = {
    '/api/market-signal': {
      priceStroops: 5_000_000n, // 0.50 XLM (within agent 0.50 XLM per-tx cap)
      tenantMemo: 20261223,
      payload: url => ({
        pair: url.searchParams.get('pair') || 'XLM-USD',
        signal: 'RANGE_ACCUMULATION',
        confidence: 0.78,
        note: 'Synthetic paid API data served after verified Soroban x402 settlement.',
        generatedAt: new Date().toISOString(),
      }),
    },
    '/api/premium-report': {
      priceStroops: 15_000_000n, // 1.50 XLM (exceeds 0.50 XLM per-tx cap to showcase on-chain block)
      tenantMemo: 20269999,
      payload: () => ({
        report: 'Deep liquidity & multi-venue microstructure digest',
        generatedAt: new Date().toISOString(),
      }),
    },
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)

    if (req.method === 'OPTIONS') {
      sendJson(res, 204, {})
      return
    }

    if (url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'orbit-guard-x402-gateway',
        contractId: resolvedContractId,
        merchant: resolvedMerchant,
        agent: resolvedAgent,
        rpcUrl,
        networkPassphrase,
        explorerUrl: resolvedContractId ? explorerContractUrl(resolvedContractId) : null,
      })
      return
    }

    if (url.pathname === '/api/state') {
      try {
        if (!og || !resolvedMerchant) {
          sendJson(res, 200, { deployed: false, deployment: dep, proof: loadProof() })
          return
        }
        const [config, vaultBalance, policy, remainingBudget] = await Promise.all([
          og.getConfig(resolvedMerchant),
          og.getVaultBalance(resolvedMerchant),
          resolvedAgent ? og.getPolicy(resolvedAgent, resolvedMerchant).catch(() => null) : Promise.resolve(null),
          resolvedAgent ? og.getRemainingBudget(resolvedAgent, resolvedMerchant).catch(() => '0') : Promise.resolve('0'),
        ])
        sendJson(res, 200, {
          deployed: true,
          contractId: resolvedContractId,
          explorerUrl: explorerContractUrl(resolvedContractId),
          rpcUrl,
          config,
          vaultBalanceStroops: vaultBalance,
          vaultBalanceXlm: formatXlm(vaultBalance),
          policy,
          remainingBudgetStroops: remainingBudget,
          remainingBudgetXlm: formatXlm(remainingBudget),
          deployment: dep,
          proof: loadProof(),
        })
      } catch (err) {
        sendJson(res, 502, { error: err.message })
      }
      return
    }

    const route = PAID_ROUTES[url.pathname]
    if (route && req.method === 'GET') {
      if (!og || !resolvedContractId || !resolvedMerchant) {
        sendJson(res, 503, { error: 'OrbitGuard contract not deployed yet.' })
        return
      }
      const txHash = req.headers['x-payment-proof']
      const invoiceIdHex = req.headers['x-invoice-id']

      if (!txHash || !invoiceIdHex) {
        const challenge = createX402Challenge({
          contractId: resolvedContractId,
          merchant: resolvedMerchant,
          amountStroops: route.priceStroops,
          resource: url.pathname + url.search,
          tenantMemo: route.tenantMemo,
          networkPassphrase,
          rpcUrl,
        })
        challenges.set(challenge.invoiceId, challenge)
        sendJson(
          res,
          402,
          {
            error: 'Payment Required',
            message: `Settle ${challenge.amountXlm} XLM via OrbitGuard.pay_x402 and retry with X-Payment-Proof + X-Invoice-Id headers.`,
            challenge,
          },
          { 'x-payment-required': JSON.stringify(challenge) },
        )
        return
      }

      const issued = challenges.get(String(invoiceIdHex))
      const expectedAmount = issued ? issued.amountStroops : route.priceStroops
      try {
        const verification = await og.verifyX402Payment({
          txHash: String(txHash),
          invoiceIdHex: String(invoiceIdHex),
          expectedMerchant: resolvedMerchant,
          expectedAmountStroops: expectedAmount,
          sourcePublicKey: resolvedMerchant,
        })
        if (!verification.ok) {
          sendJson(res, 402, { error: 'Payment Verification Failed', reason: verification.reason })
          return
        }
        sendJson(res, 200, {
          paid: true,
          verification,
          data: route.payload(url),
        })
      } catch (err) {
        sendJson(res, 402, { error: 'Verification Error', message: err.message })
      }
      return
    }

    // Static web dashboard fallback
    if (fs.existsSync(STATIC_DIR)) {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '')
      const full = path.resolve(STATIC_DIR, rel)
      if (full.startsWith(STATIC_DIR) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = path.extname(full)
        res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' })
        fs.createReadStream(full).pipe(res)
        return
      }
      const indexFile = path.join(STATIC_DIR, 'index.html')
      if (fs.existsSync(indexFile)) {
        res.writeHead(200, { 'content-type': MIME['.html'] })
        fs.createReadStream(indexFile).pipe(res)
        return
      }
    }

    sendJson(res, 404, { error: 'Not Found', path: url.pathname })
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4020)
  const server = createGatewayServer()
  server.listen(port, '127.0.0.1', () => {
    console.log(`OrbitGuard x402 Gateway listening on http://127.0.0.1:${port}`)
  })
}
