import assert from 'node:assert/strict'
import test from 'node:test'
import { createGatewayServer } from '../src/server.mjs'

async function start(client) {
  const server = createGatewayServer({
    contractId: 'CTESTCONTRACT000000000000000000000000000000000000000000',
    merchant: 'GMERCHANT00000000000000000000000000000000000000000000000',
    agent: 'GAGENT00000000000000000000000000000000000000000000000000',
    client,
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { server, baseUrl: `http://127.0.0.1:${port}` }
}

test('GET /api/market-signal returns HTTP 402 challenge without proof headers', async () => {
  const { server, baseUrl } = await start({ verifyX402Payment: async () => ({ ok: false }) })
  try {
    const res = await fetch(`${baseUrl}/api/market-signal?pair=XLM-USD`)
    assert.equal(res.status, 402)
    const header = res.headers.get('x-payment-required')
    assert.ok(header)
    const challenge = JSON.parse(header)
    assert.equal(challenge.amountXlm, '0.5')
    assert.equal(challenge.invoiceId.length, 64)
  } finally {
    server.close()
  }
})

test('GET /api/market-signal returns HTTP 200 after verified on-chain payment proof', async () => {
  const { server, baseUrl } = await start({
    verifyX402Payment: async ({ txHash, invoiceIdHex }) => ({
      ok: true,
      txHash,
      ledger: 6400000,
      receipt: { invoice_id: invoiceIdHex, amount: '5000000' },
    }),
  })
  try {
    const cRes = await fetch(`${baseUrl}/api/market-signal?pair=XLM-USD`)
    assert.equal(cRes.status, 402)
    const { challenge } = await cRes.json()

    const pRes = await fetch(`${baseUrl}/api/market-signal?pair=XLM-USD`, {
      headers: {
        'x-payment-proof': 'a'.repeat(64),
        'x-invoice-id': challenge.invoiceId,
      },
    })
    assert.equal(pRes.status, 200)
    const body = await pRes.json()
    assert.equal(body.paid, true)
    assert.equal(body.data.pair, 'XLM-USD')
  } finally {
    server.close()
  }
})

test('GET /api/market-signal rejects unverified payment proof with 402', async () => {
  const { server, baseUrl } = await start({
    verifyX402Payment: async () => ({ ok: false, reason: 'Receipt missing' }),
  })
  try {
    const res = await fetch(`${baseUrl}/api/market-signal`, {
      headers: {
        'x-payment-proof': 'b'.repeat(64),
        'x-invoice-id': 'c'.repeat(64),
      },
    })
    assert.equal(res.status, 402)
    const body = await res.json()
    assert.equal(body.error, 'Payment Verification Failed')
  } finally {
    server.close()
  }
})
