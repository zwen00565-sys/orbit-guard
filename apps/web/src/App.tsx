import { useEffect, useState } from 'react'

type TxLink = { txHash: string; ledger: number; explorerUrl: string }
type Proof = {
  executedAt?: string
  checks?: {
    happyPathX402?: { passed: boolean; amountXlm: string; txHash: string; ledger: number; explorerUrl: string; invoiceId: string; signal?: string }
    perTxCapBlocked?: { passed: boolean; attemptedAmountXlm: string; error: string }
    replayBlocked?: { passed: boolean; error: string }
    emergencyPause?: { passed: boolean; pauseTxHash: string; pauseExplorerUrl: string; resumeTxHash: string; resumeExplorerUrl: string; blockedError: string }
  }
}

type ApiState = {
  deployed: boolean
  contractId?: string
  explorerUrl?: string
  rpcUrl?: string
  vaultBalanceXlm?: string
  remainingBudgetXlm?: string
  config?: { owner: string; token: string; paused: boolean; total_paid: string; payment_count: string }
  policy?: {
    per_tx_cap: string
    window_cap: string
    window_ledgers: number
    expires_at_ledger: number
    allowed_merchants: string[]
    active: boolean
    total_spent: string
    tx_count: string
  } | null
  deployment?: {
    accounts?: { owner: string; agent: string; merchant: string }
    policy?: { perTxCapXlm: string; windowCapXlm: string }
    transactions?: Record<string, TxLink | null>
  } | null
  proof?: Proof | null
}

function fmtXlm(stroops?: string) {
  if (!stroops) return '0'
  return (Number(stroops) / 10_000_000).toFixed(2).replace(/\.00$/, '')
}

export default function App() {
  const [state, setState] = useState<ApiState | null>(null)
  const [challengeOut, setChallengeOut] = useState<string>('')
  const [loading, setLoading] = useState(true)

  async function refresh() {
    setLoading(true)
    try {
      const res = await fetch('/api/state')
      setState(await res.json())
    } catch (e) {
      setChallengeOut(`Failed to load /api/state: ${String(e)}`)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  async function probe(endpoint: string) {
    setChallengeOut(`GET ${endpoint} ...`)
    const res = await fetch(endpoint)
    const body = await res.json()
    setChallengeOut(`HTTP ${res.status} ${res.statusText}\n${JSON.stringify(body, null, 2)}`)
  }

  const windowCap = Number(state?.policy?.window_cap || 12_000_000)
  const remaining = Number(state?.remainingBudgetXlm ? Number(state.remainingBudgetXlm) * 10_000_000 : windowCap)
  const usedPct = Math.min(100, Math.max(0, Math.round(((windowCap - remaining) / windowCap) * 100)))

  return (
    <div className="wrap">
      <header>
        <div>
          <h1>OrbitGuard</h1>
          <p className="sub">
            Policy-Bound AI Agent Payment Vault &amp; HTTP 402 (<code>x402</code>) Microlayer on Stellar Soroban (Protocol 30)
          </p>
        </div>
        <div className={`badge ${state?.config?.paused ? 'warn' : 'ok'}`}>
          {state?.config?.paused ? 'VAULT PAUSED' : state?.deployed ? 'TESTNET LIVE · ACTIVE' : 'WAITING FOR DEPLOY'}
        </div>
      </header>

      <section className="grid">
        <div className="card">
          <div className="kpi-label">Vault Balance</div>
          <div className="kpi-val">{state?.vaultBalanceXlm ?? '—'} XLM</div>
        </div>
        <div className="card">
          <div className="kpi-label">Total Settled (x402)</div>
          <div className="kpi-val">{fmtXlm(state?.config?.total_paid)} XLM</div>
        </div>
        <div className="card">
          <div className="kpi-label">Settled Payments</div>
          <div className="kpi-val">{state?.config?.payment_count ?? '0'}</div>
        </div>
        <div className="card">
          <div className="kpi-label">Agent Remaining Budget</div>
          <div className="kpi-val">{state?.remainingBudgetXlm ?? '—'} XLM</div>
        </div>
      </section>

      <section className="cols">
        <div className="card">
          <h2>On-Chain Contract &amp; Agent Guardrails</h2>
          <div className="row">
            <span className="sub">Contract ID</span>
            <span className="mono">
              {state?.contractId ? (
                <a href={state.explorerUrl} target="_blank" rel="noreferrer">{state.contractId}</a>
              ) : 'Not deployed'}
            </span>
          </div>
          <div className="row">
            <span className="sub">Owner</span>
            <span className="mono">{state?.deployment?.accounts?.owner ?? state?.config?.owner ?? '—'}</span>
          </div>
          <div className="row">
            <span className="sub">Agent Key</span>
            <span className="mono">{state?.deployment?.accounts?.agent ?? '—'}</span>
          </div>
          <div className="row">
            <span className="sub">Allowed Merchant</span>
            <span className="mono">{state?.policy?.allowed_merchants?.[0] ?? 'Any'}</span>
          </div>
          <div className="row">
            <span className="sub">Per-Tx Cap / Window Cap</span>
            <span>{fmtXlm(state?.policy?.per_tx_cap)} XLM / {fmtXlm(state?.policy?.window_cap)} XLM</span>
          </div>
          <div className="bar-bg"><div className="bar-fill" style={{ width: `${usedPct}%` }} /></div>
          <div className="sub">Rolling window spend used: {usedPct}% ({state?.policy?.window_ledgers ?? 0} ledgers)</div>
        </div>

        <div className="card">
          <h2>Live HTTP 402 Challenge Probe</h2>
          <p className="sub" style={{ marginBottom: 12 }}>
            Trigger the local x402 merchant gateway directly to inspect its live Soroban payment challenge headers.
          </p>
          <div className="btns">
            <button onClick={() => void probe('/api/market-signal?pair=XLM-USD')}>
              GET /api/market-signal (0.5 XLM)
            </button>
            <button className="secondary" onClick={() => void probe('/api/premium-report')}>
              GET /api/premium-report (1.5 XLM)
            </button>
            <button className="secondary" onClick={() => void refresh()}>
              {loading ? 'Refreshing...' : 'Refresh On-Chain State'}
            </button>
          </div>
          <pre>{challengeOut || 'Click an endpoint above to receive an HTTP 402 X-Payment-Required challenge.'}</pre>
        </div>
      </section>

      <section className="card">
        <h2>Verified Stellar Testnet Guardrail Proof</h2>
        {state?.proof?.checks ? (
          <>
            <div className="row">
              <span>1. Happy Path HTTP 402 → <code>pay_x402</code> → HTTP 200</span>
              <span>
                <span className={state.proof.checks.happyPathX402?.passed ? 'pass' : 'fail'}>
                  {state.proof.checks.happyPathX402?.passed ? 'PASS' : 'FAIL'}
                </span>
                {' · '}
                <a href={state.proof.checks.happyPathX402?.explorerUrl} target="_blank" rel="noreferrer">
                  Tx #{state.proof.checks.happyPathX402?.txHash?.slice(0, 10)}…
                </a>
              </span>
            </div>
            <div className="row">
              <span>2. Per-Tx Cap Blocked (1.5 XLM &gt; 0.5 XLM cap)</span>
              <span className={state.proof.checks.perTxCapBlocked?.passed ? 'pass' : 'fail'}>
                {state.proof.checks.perTxCapBlocked?.passed ? `PASS (${state.proof.checks.perTxCapBlocked.error})` : 'FAIL'}
              </span>
            </div>
            <div className="row">
              <span>3. Invoice Replay Attack Blocked</span>
              <span className={state.proof.checks.replayBlocked?.passed ? 'pass' : 'fail'}>
                {state.proof.checks.replayBlocked?.passed ? `PASS (${state.proof.checks.replayBlocked.error})` : 'FAIL'}
              </span>
            </div>
            <div className="row">
              <span>4. Emergency Pause &amp; Resume Circuit Breaker</span>
              <span>
                <span className={state.proof.checks.emergencyPause?.passed ? 'pass' : 'fail'}>
                  {state.proof.checks.emergencyPause?.passed ? 'PASS' : 'FAIL'}
                </span>
                {' · '}
                <a href={state.proof.checks.emergencyPause?.pauseExplorerUrl} target="_blank" rel="noreferrer">Pause Tx</a>
                {' / '}
                <a href={state.proof.checks.emergencyPause?.resumeExplorerUrl} target="_blank" rel="noreferrer">Resume Tx</a>
              </span>
            </div>
          </>
        ) : (
          <p className="sub">No Testnet proof file yet. Run <code>pnpm demo:testnet</code> after deployment.</p>
        )}
      </section>
    </div>
  )
}
