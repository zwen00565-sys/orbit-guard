# OrbitGuard

**Policy-Bound AI Agent Payment Vault & HTTP `402` (`x402`) Microlayer on Stellar Soroban (Protocol 30).**

Give autonomous AI agents a dedicated on-chain spending budget without handing over your treasury key. Owners deposit SEP-41 tokens (native XLM SAC on Testnet) into an **OrbitGuard** Soroban vault, assign scoped session policies (per-transaction cap, rolling ledger-window cap, merchant allowlist, and expiry ledger), and retain an instant emergency pause & withdrawal circuit breaker. When an agent hits an `HTTP 402 Payment Required` API endpoint, it settles the unique `invoice_id` on Stellar Soroban via `pay_x402`, preventing overspending, rogue merchants, and invoice replay attacks on-chain.

## Architecture

```mermaid
flowchart LR
    Owner["Vault Owner"] -->|"deposit / register_agent / set_paused / withdraw"| Vault["OrbitGuard Contract (Soroban Protocol 30)"]
    Agent["AI Agent Session Key"] -->|"1. GET /api/market-signal"| Gateway["x402 API Gateway"]
    Gateway -->|"2. HTTP 402 + X-Payment-Required"| Agent
    Agent -->|"3. pay_x402(merchant, amount, invoice_id, tenant_memo)"| Vault
    Vault -->|"4. SEP-41 Transfer + PaymentReceipt"| Merchant["Allowlisted Merchant"]
    Agent -->|"5. Retry with X-Payment-Proof (txHash)"| Gateway
    Gateway -->|"6. Verify receipt on-chain → HTTP 200"| Agent
```

## Live Stellar Testnet Deployment

| Field | Value |
| :--- | :--- |
| **Network** | Stellar Testnet (`Test SDF Network ; September 2015`, Protocol 30) |
| **Contract ID** | [`CAHG7X7T6L4LPVY2LLJO7GSLQ5RCI56TDS2Z5PO3DAQMPR5SKZDJMSQV`](https://stellar.expert/explorer/testnet/contract/CAHG7X7T6L4LPVY2LLJO7GSLQ5RCI56TDS2Z5PO3DAQMPR5SKZDJMSQV) |
| **Native XLM SAC** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| **Owner** | `GCUASOV4G26YGJ36VK7RLBMO4B25DU3NBGVFSTQ2KFQWDJS7ORSGEXTO` |
| **Agent Session Key** | `GAIYEVGUML7MUFI46JY5EJ32UBVC54DYXXIEQDZHKMY5ADDUD2NY6U7Z` |
| **Allowlisted Merchant** | `GD4H3JABRZW7EZYTQARWNUOZATAHOGHUKZWL6IIGXSYYF5ZQZ2J2TIXX` |
| **Active Policy** | `0.5 XLM` per-tx cap · `1.2 XLM` / `17,280` ledgers rolling window · expires ledger `6895604` |
| **Deployed At** | `2026-12-23T04:54:44.198Z` |

### Verified Deployment Transactions

| Step | Ledger | Transaction |
| :--- | :---: | :--- |
| `uploadWasm` (`14,727` B spec-shaken) | `6395601` | [`806d02dc...ae70d1`](https://stellar.expert/explorer/testnet/tx/806d02dc10de3425543feb96ffb525e2a022f475efae84ba32a598ae02ae70d1) |
| `createContract` | `6395602` | [`f1e8c384...89e24b`](https://stellar.expert/explorer/testnet/tx/f1e8c384eb512f4094f4771fced352ef4db233c55b4b7a37e6d41f907789e24b) |
| `initialize` | `6395603` | [`dcf18ad4...63a7be`](https://stellar.expert/explorer/testnet/tx/dcf18ad42feadcd1ca90eb77942bf3980c4a20c8bbef2175a93eb5b47e63a7be) |
| `deposit` (`20 XLM`) | `6395604` | [`cfee52ea...f1eb75`](https://stellar.expert/explorer/testnet/tx/cfee52ea3843f30c9c6a7e7e327918527ed098aa50d7d887d0efd2033ef1eb75) |
| `register_agent` | `6395605` | [`f75a1dc8...8b9de0`](https://stellar.expert/explorer/testnet/tx/f75a1dc84c0fe5de4be993d2558131f6dbafa87ee64fdbb9b4a84a208b8b9de0) |

## Live On-Chain Guardrail Proof (`deployments/testnet-proof.json`)

| Check | Result | On-Chain Evidence |
| :--- | :---: | :--- |
| 1. Happy Path `HTTP 402 → pay_x402 → HTTP 200` (`0.5 XLM`) | **PASS** | Ledger `6395606` · [`96c5fbde...52f7b3`](https://stellar.expert/explorer/testnet/tx/96c5fbdee9b970a14d6359727db7b27234304fcb8054bc34f7fc12f54a52f7b3) |
| 2. Per-Tx Cap Exceeded (`1.5 XLM > 0.5 XLM`) | **PASS** | Rejected in simulation: `ExceedsPerTxCap (#10)` |
| 3. Invoice Replay Attack | **PASS** | Rejected in simulation: `InvoiceAlreadyPaid (#12)` |
| 4. Emergency Pause & Resume Circuit Breaker | **PASS** | Pause [`9efb77c1...1e532c`](https://stellar.expert/explorer/testnet/tx/9efb77c118ba3fd27bae591d2f6de44d77c366b5dfa8d2252b3462bd7b1e532c) (`6395608`) → blocked `VaultPaused (#3)` → Resume [`45e8aee5...befe50`](https://stellar.expert/explorer/testnet/tx/45e8aee58e38dc569579ea2f0e37aac10b181a695268f7cca1d5b588debefe50) (`6395609`) |

Post-proof on-chain vault state: **Balance `19.5 XLM`** · **Total Paid `0.5 XLM`** · **Payments `1`** · **Paused `false`** · **Remaining Window Budget `0.7 XLM`**.

## Key Features

- **Soroban Smart Contract (`contracts/orbit-guard`, `#![no_std]`, zero `unsafe`)**:
  - `initialize`, `deposit`, `withdraw` (owner retains withdrawal access even while paused)
  - `register_agent`, `update_policy`, `revoke_agent`, `set_paused`
  - `pay_x402`: checks pause state, unique `invoice_id` replay protection, active & unexpired agent key, merchant allowlist, per-tx cap, rolling-window cap with automatic reset, and vault balance; writes state before SEP-41 token transfer and emits `X402PaidEvent` + stores durable `PaymentReceipt`
  - Read views: `get_config`, `vault_balance`, `get_policy`, `get_remaining_budget`, `get_receipt`, `has_paid`
- **Offline Spec-Shaker (`tools/shake-wasm`)**: Uses `soroban-spec 30.1.0` (`Model::References`) to shake and reduce `contractspecv0` (`30 → 20` entries, `18,843 → 14,727` bytes) to a Protocol-30-compliant WASM binary without requiring external CLI binaries.
- **TypeScript/JS SDK (`packages/sdk`)**: Zero-config wrapper for `OrbitGuardClient`, deterministic `deriveInvoiceId`, `createX402Challenge`, XLM/stroops conversion, and Soroban contract error decoding.
- **HTTP `402` Gateway (`apps/x402-gateway`)**: Serves `/api/market-signal` (`0.5 XLM`) and `/api/premium-report` (`1.5 XLM`) with `X-Payment-Required` challenges and verifies settled on-chain receipts before releasing HTTP `200` data.
- **Web Dashboard (`apps/web`)**: React + Vite control panel displaying live vault balance, rolling budget usage, `x402` endpoint probes, and verified Testnet proof links.

## Repository Structure

```text
orbit-guard/
├── contracts/orbit-guard/     # Soroban Protocol 30 smart contract & 13 unit tests
├── tools/shake-wasm/          # soroban-spec 30.1.0 contractspecv0 shaker & reducer
├── packages/sdk/              # OrbitGuard JS SDK & x402 helpers
├── apps/x402-gateway/         # HTTP 402 merchant gateway & proof verifier
├── apps/web/                  # React + Vite monitoring & x402 probe dashboard
├── scripts/                   # Keygen, Testnet deployer & 4-check live proof runner
└── deployments/               # Public Testnet manifest & live guardrail proof JSON
```

## Quick Start & Reproduction

### Prerequisites
- Rust with `wasm32v1-none` target
- Node.js `>= 22` and `pnpm`

### 1. Run Contract Unit Tests (`13/13`)
```bash
cargo test --workspace
```

### 2. Build & Spec-Shake the Soroban WASM
```bash
pnpm build:contract
```

### 3. Install Dependencies, Run JS Tests (`7/7`), and Build Dashboard
```bash
pnpm install
pnpm test
pnpm build
```

### 4. Run the Local `x402` Gateway & Dashboard
```bash
pnpm gateway
```

### 5. Deploy & Reproduce Live Proof on Stellar Testnet
```bash
pnpm keys             # Generates gitignored disposable keys in .testnet-keys/keys.json
# Fund the printed Owner public key once via https://friendbot.stellar.org/?addr=<OWNER_PUB>
pnpm deploy:testnet   # Uploads WASM, instantiates contract, initializes vault & policy
pnpm demo:testnet     # Runs all 4 live HTTP 402 & guardrail checks on Testnet
```

## Security Notes

- Private keys for Testnet deployment live solely in gitignored `.testnet-keys/keys.json` (`0600` permissions) and are never committed or shipped to clients.
- `pay_x402` follows checks-effects-interactions: state updates and receipt recording occur before invoking the SEP-41 token transfer.
- `withdraw` stays available while paused so the vault owner can always rescue funds.

## AI-Assistance Disclosure

Architecture iteration, contract/SDK implementation, test coverage, and documentation were developed with AI coding assistance and verified through local Rust/JS test suites and live Stellar Testnet Protocol 30 transactions.
