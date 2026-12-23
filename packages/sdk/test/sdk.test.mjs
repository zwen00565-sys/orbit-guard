import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createX402Challenge,
  deriveInvoiceId,
  formatXlm,
  parseContractError,
  parseXlmToStroops,
} from '../src/index.mjs'

test('formatXlm and parseXlmToStroops round-trip cleanly', () => {
  assert.equal(parseXlmToStroops('0.5'), 5_000_000n)
  assert.equal(parseXlmToStroops('1.2345678'), 12_345_678n)
  assert.equal(formatXlm(5_000_000n), '0.5')
  assert.equal(formatXlm(200_000_000n), '20.0')
  assert.equal(formatXlm(12_345_678n), '1.2345678')
  assert.throws(() => parseXlmToStroops('1.12345678'))
})

test('deriveInvoiceId produces deterministic 32-byte sha256 digest', () => {
  const a = deriveInvoiceId({
    resource: '/api/market-signal?pair=XLM-USD',
    nonce: 'abc123',
    amountStroops: '5000000',
    merchant: 'GABC',
  })
  const b = deriveInvoiceId({
    resource: '/api/market-signal?pair=XLM-USD',
    nonce: 'abc123',
    amountStroops: '5000000',
    merchant: 'GABC',
  })
  const c = deriveInvoiceId({
    resource: '/api/market-signal?pair=XLM-USD',
    nonce: 'abc124',
    amountStroops: '5000000',
    merchant: 'GABC',
  })
  assert.equal(a.length, 32)
  assert.deepEqual(a, b)
  assert.notDeepEqual(a, c)
})

test('createX402Challenge formats required headers payload', () => {
  const ch = createX402Challenge({
    contractId: 'CTEST',
    merchant: 'GMERCHANT',
    amountStroops: 5_000_000n,
    resource: '/api/market-signal',
    nonce: 'n1',
    tenantMemo: 77,
  })
  assert.equal(ch.protocol, 'x402-stellar-soroban-v1')
  assert.equal(ch.amountXlm, '0.5')
  assert.equal(ch.invoiceId.length, 64)
  assert.equal(ch.tenantMemo, 77)
})

test('parseContractError maps Soroban error codes to OrbitGuardError names', () => {
  const e1 = parseContractError('HostError: Error(Contract, #10)')
  assert.equal(e1.code, 10)
  assert.equal(e1.name, 'ExceedsPerTxCap')

  const e2 = parseContractError('HostError: Error(Contract, #12)')
  assert.equal(e2.code, 12)
  assert.equal(e2.name, 'InvoiceAlreadyPaid')

  assert.equal(parseContractError('unrelated failure'), null)
})
