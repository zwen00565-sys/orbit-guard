#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    Env, Vec,
};

const INSTANCE_TTL_THRESHOLD: u32 = 17_280; // ~1 day of ledgers
const INSTANCE_TTL_EXTEND_TO: u32 = 518_400; // ~30 days of ledgers
const PERSISTENT_TTL_THRESHOLD: u32 = 17_280;
const PERSISTENT_TTL_EXTEND_TO: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OrbitGuardError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    VaultPaused = 3,
    InvalidAmount = 4,
    InvalidPolicy = 5,
    AgentNotFound = 6,
    AgentRevoked = 7,
    AgentExpired = 8,
    MerchantNotAllowed = 9,
    ExceedsPerTxCap = 10,
    ExceedsWindowCap = 11,
    InvoiceAlreadyPaid = 12,
    InsufficientVaultBalance = 13,
    Overflow = 14,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Config,
    AgentPolicy(Address),
    Receipt(BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultConfig {
    pub owner: Address,
    pub token: Address,
    pub paused: bool,
    pub total_paid: i128,
    pub payment_count: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    pub per_tx_cap: i128,
    pub window_cap: i128,
    pub window_ledgers: u32,
    pub window_start_ledger: u32,
    pub window_spent: i128,
    pub expires_at_ledger: u32,
    pub allowed_merchants: Vec<Address>,
    pub active: bool,
    pub total_spent: i128,
    pub tx_count: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentReceipt {
    pub invoice_id: BytesN<32>,
    pub agent: Address,
    pub merchant: Address,
    pub amount: i128,
    pub tenant_memo: u64,
    pub ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct X402PaidEvent {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub invoice_id: BytesN<32>,
    pub amount: i128,
    pub tenant_memo: u64,
    pub ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultPauseEvent {
    pub owner: Address,
    pub paused: bool,
    pub ledger: u32,
}

#[contract]
pub struct OrbitGuardContract;

impl OrbitGuardContract {
    fn read_config(env: &Env) -> Result<VaultConfig, OrbitGuardError> {
        env.storage()
            .instance()
            .get(&DataKey::Config)
            .ok_or(OrbitGuardError::NotInitialized)
    }

    fn write_config(env: &Env, cfg: &VaultConfig) {
        env.storage().instance().set(&DataKey::Config, cfg);
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
    }

    fn validate_policy_params(
        env: &Env,
        per_tx_cap: i128,
        window_cap: i128,
        window_ledgers: u32,
        expires_at_ledger: u32,
    ) -> Result<(), OrbitGuardError> {
        if per_tx_cap <= 0 || window_cap < per_tx_cap || window_ledgers == 0 {
            return Err(OrbitGuardError::InvalidPolicy);
        }
        if expires_at_ledger <= env.ledger().sequence() {
            return Err(OrbitGuardError::InvalidPolicy);
        }
        Ok(())
    }

    fn effective_window_spent(policy: &AgentPolicy, now_ledger: u32) -> (u32, i128) {
        let end_ledger = policy
            .window_start_ledger
            .saturating_add(policy.window_ledgers);
        if now_ledger >= end_ledger {
            (now_ledger, 0)
        } else {
            (policy.window_start_ledger, policy.window_spent)
        }
    }
}

#[contractimpl]
impl OrbitGuardContract {
    /// Initialize the OrbitGuard vault with an owner address and SEP-41 token contract.
    pub fn initialize(env: Env, owner: Address, token: Address) -> Result<(), OrbitGuardError> {
        if env.storage().instance().has(&DataKey::Config) {
            return Err(OrbitGuardError::AlreadyInitialized);
        }
        owner.require_auth();

        let cfg = VaultConfig {
            owner,
            token,
            paused: false,
            total_paid: 0,
            payment_count: 0,
        };
        Self::write_config(&env, &cfg);
        Ok(())
    }

    /// Deposit SEP-41 tokens (e.g., native XLM SAC or USDC SAC) into the vault.
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<i128, OrbitGuardError> {
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }
        let cfg = Self::read_config(&env)?;
        from.require_auth();

        let contract_addr = env.current_contract_address();
        let client = token::Client::new(&env, &cfg.token);
        client.transfer(&from, &contract_addr, &amount);

        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
        Ok(client.balance(&contract_addr))
    }

    /// Withdraw unused tokens back to any recipient. Owner retains custody even while paused.
    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<i128, OrbitGuardError> {
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }
        let cfg = Self::read_config(&env)?;
        cfg.owner.require_auth();

        let contract_addr = env.current_contract_address();
        let client = token::Client::new(&env, &cfg.token);
        let bal = client.balance(&contract_addr);
        if bal < amount {
            return Err(OrbitGuardError::InsufficientVaultBalance);
        }
        client.transfer(&contract_addr, &to, &amount);
        Ok(client.balance(&contract_addr))
    }

    /// Authorize an AI agent key with strict on-chain spending guardrails.
    pub fn register_agent(
        env: Env,
        agent: Address,
        per_tx_cap: i128,
        window_cap: i128,
        window_ledgers: u32,
        expires_at_ledger: u32,
        allowed_merchants: Vec<Address>,
    ) -> Result<(), OrbitGuardError> {
        let cfg = Self::read_config(&env)?;
        cfg.owner.require_auth();
        Self::validate_policy_params(
            &env,
            per_tx_cap,
            window_cap,
            window_ledgers,
            expires_at_ledger,
        )?;

        let policy = AgentPolicy {
            per_tx_cap,
            window_cap,
            window_ledgers,
            window_start_ledger: env.ledger().sequence(),
            window_spent: 0,
            expires_at_ledger,
            allowed_merchants,
            active: true,
            total_spent: 0,
            tx_count: 0,
        };
        let key = DataKey::AgentPolicy(agent);
        env.storage().persistent().set(&key, &policy);
        env.storage().persistent().extend_ttl(
            &key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        Ok(())
    }

    /// Update limits or merchant allowlist for an existing agent without resetting active spend history.
    pub fn update_policy(
        env: Env,
        agent: Address,
        per_tx_cap: i128,
        window_cap: i128,
        window_ledgers: u32,
        expires_at_ledger: u32,
        allowed_merchants: Vec<Address>,
    ) -> Result<(), OrbitGuardError> {
        let cfg = Self::read_config(&env)?;
        cfg.owner.require_auth();
        Self::validate_policy_params(
            &env,
            per_tx_cap,
            window_cap,
            window_ledgers,
            expires_at_ledger,
        )?;

        let key = DataKey::AgentPolicy(agent);
        let mut policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(OrbitGuardError::AgentNotFound)?;

        let now = env.ledger().sequence();
        let (window_start, window_spent) = Self::effective_window_spent(&policy, now);
        policy.per_tx_cap = per_tx_cap;
        policy.window_cap = window_cap;
        policy.window_ledgers = window_ledgers;
        policy.window_start_ledger = window_start;
        policy.window_spent = window_spent;
        policy.expires_at_ledger = expires_at_ledger;
        policy.allowed_merchants = allowed_merchants;
        policy.active = true;

        env.storage().persistent().set(&key, &policy);
        env.storage().persistent().extend_ttl(
            &key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        Ok(())
    }

    /// Immediately revoke an AI agent key so it can no longer initiate payments.
    pub fn revoke_agent(env: Env, agent: Address) -> Result<(), OrbitGuardError> {
        let cfg = Self::read_config(&env)?;
        cfg.owner.require_auth();

        let key = DataKey::AgentPolicy(agent);
        let mut policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(OrbitGuardError::AgentNotFound)?;
        policy.active = false;
        env.storage().persistent().set(&key, &policy);
        env.storage().persistent().extend_ttl(
            &key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        Ok(())
    }

    /// Emergency circuit breaker: halts or resumes all agent payments in one transaction.
    pub fn set_paused(env: Env, paused: bool) -> Result<(), OrbitGuardError> {
        let mut cfg = Self::read_config(&env)?;
        cfg.owner.require_auth();
        cfg.paused = paused;
        Self::write_config(&env, &cfg);

        VaultPauseEvent {
            owner: cfg.owner,
            paused,
            ledger: env.ledger().sequence(),
        }
        .publish(&env);
        Ok(())
    }

    /// Execute a policy-checked HTTP 402 (x402) payment signed by an authorized AI agent key.
    pub fn pay_x402(
        env: Env,
        agent: Address,
        merchant: Address,
        amount: i128,
        invoice_id: BytesN<32>,
        tenant_memo: u64,
    ) -> Result<PaymentReceipt, OrbitGuardError> {
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }
        let mut cfg = Self::read_config(&env)?;
        if cfg.paused {
            return Err(OrbitGuardError::VaultPaused);
        }

        agent.require_auth();

        let receipt_key = DataKey::Receipt(invoice_id.clone());
        if env.storage().persistent().has(&receipt_key) {
            return Err(OrbitGuardError::InvoiceAlreadyPaid);
        }

        let policy_key = DataKey::AgentPolicy(agent.clone());
        let mut policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&policy_key)
            .ok_or(OrbitGuardError::AgentNotFound)?;

        if !policy.active {
            return Err(OrbitGuardError::AgentRevoked);
        }

        let now = env.ledger().sequence();
        if now > policy.expires_at_ledger {
            return Err(OrbitGuardError::AgentExpired);
        }

        if !policy.allowed_merchants.is_empty() && !policy.allowed_merchants.contains(&merchant) {
            return Err(OrbitGuardError::MerchantNotAllowed);
        }

        if amount > policy.per_tx_cap {
            return Err(OrbitGuardError::ExceedsPerTxCap);
        }

        let (window_start, window_spent) = Self::effective_window_spent(&policy, now);
        let next_window_spent = window_spent
            .checked_add(amount)
            .ok_or(OrbitGuardError::Overflow)?;
        if next_window_spent > policy.window_cap {
            return Err(OrbitGuardError::ExceedsWindowCap);
        }

        let contract_addr = env.current_contract_address();
        let client = token::Client::new(&env, &cfg.token);
        if client.balance(&contract_addr) < amount {
            return Err(OrbitGuardError::InsufficientVaultBalance);
        }

        // Effects before external transfer interaction
        policy.window_start_ledger = window_start;
        policy.window_spent = next_window_spent;
        policy.total_spent = policy
            .total_spent
            .checked_add(amount)
            .ok_or(OrbitGuardError::Overflow)?;
        policy.tx_count = policy
            .tx_count
            .checked_add(1)
            .ok_or(OrbitGuardError::Overflow)?;
        env.storage().persistent().set(&policy_key, &policy);
        env.storage().persistent().extend_ttl(
            &policy_key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );

        let receipt = PaymentReceipt {
            invoice_id: invoice_id.clone(),
            agent: agent.clone(),
            merchant: merchant.clone(),
            amount,
            tenant_memo,
            ledger: now,
        };
        env.storage().persistent().set(&receipt_key, &receipt);
        env.storage().persistent().extend_ttl(
            &receipt_key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );

        cfg.total_paid = cfg
            .total_paid
            .checked_add(amount)
            .ok_or(OrbitGuardError::Overflow)?;
        cfg.payment_count = cfg
            .payment_count
            .checked_add(1)
            .ok_or(OrbitGuardError::Overflow)?;
        Self::write_config(&env, &cfg);

        client.transfer(&contract_addr, &merchant, &amount);

        X402PaidEvent {
            agent,
            merchant,
            invoice_id,
            amount,
            tenant_memo,
            ledger: now,
        }
        .publish(&env);

        Ok(receipt)
    }

    pub fn get_config(env: Env) -> Result<VaultConfig, OrbitGuardError> {
        Self::read_config(&env)
    }

    pub fn vault_balance(env: Env) -> Result<i128, OrbitGuardError> {
        let cfg = Self::read_config(&env)?;
        let client = token::Client::new(&env, &cfg.token);
        Ok(client.balance(&env.current_contract_address()))
    }

    pub fn get_policy(env: Env, agent: Address) -> Result<AgentPolicy, OrbitGuardError> {
        env.storage()
            .persistent()
            .get(&DataKey::AgentPolicy(agent))
            .ok_or(OrbitGuardError::AgentNotFound)
    }

    /// Returns remaining budget for the agent in the current rolling ledger window.
    pub fn get_remaining_budget(env: Env, agent: Address) -> Result<i128, OrbitGuardError> {
        let policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&DataKey::AgentPolicy(agent))
            .ok_or(OrbitGuardError::AgentNotFound)?;
        let now = env.ledger().sequence();
        if !policy.active || now > policy.expires_at_ledger {
            return Ok(0);
        }
        let (_, window_spent) = Self::effective_window_spent(&policy, now);
        Ok(policy.window_cap.saturating_sub(window_spent))
    }

    pub fn get_receipt(env: Env, invoice_id: BytesN<32>) -> Option<PaymentReceipt> {
        env.storage().persistent().get(&DataKey::Receipt(invoice_id))
    }

    pub fn has_paid(env: Env, invoice_id: BytesN<32>) -> bool {
        env.storage().persistent().has(&DataKey::Receipt(invoice_id))
    }
}

#[cfg(test)]
mod test;
