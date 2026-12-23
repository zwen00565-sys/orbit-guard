#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, BytesN, Env, IntoVal,
};

fn setup() -> (
    Env,
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.sequence_number = 1_000;
    });

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let merchant = Address::generate(&env);
    let rogue_merchant = Address::generate(&env);

    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();
    StellarAssetClient::new(&env, &token_id).mint(&owner, &100_000_0000);

    let contract_id = env.register(OrbitGuardContract, ());
    let client = OrbitGuardContractClient::new(&env, &contract_id);
    client.initialize(&owner, &token_id);
    client.deposit(&owner, &50_000_0000);

    (
        env,
        contract_id,
        token_id,
        owner,
        agent,
        merchant,
        rogue_merchant,
    )
}

fn inv(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

#[test]
fn happy_path_x402_payment_and_receipt() {
    let (env, cid, tid, _owner, agent, merchant, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    let token = TokenClient::new(&env, &tid);

    client.register_agent(
        &agent,
        &5_000_000,  // 0.5 XLM per-tx cap
        &12_000_000, // 1.2 XLM window cap
        &100,
        &2_000,
        &vec![&env, merchant.clone()],
    );

    let invoice = inv(&env, 0xA1);
    assert!(!client.has_paid(&invoice));

    let receipt = client.pay_x402(&agent, &merchant, &5_000_000, &invoice, &4242);
    assert_eq!(receipt.invoice_id, invoice);
    assert_eq!(receipt.agent, agent);
    assert_eq!(receipt.merchant, merchant);
    assert_eq!(receipt.amount, 5_000_000);
    assert_eq!(receipt.tenant_memo, 4242);
    assert_eq!(receipt.ledger, 1_000);

    assert!(client.has_paid(&invoice));
    assert_eq!(client.get_receipt(&invoice), Some(receipt));
    assert_eq!(token.balance(&merchant), 5_000_000);
    assert_eq!(client.get_remaining_budget(&agent), 7_000_000);

    let cfg = client.get_config();
    assert_eq!(cfg.total_paid, 5_000_000);
    assert_eq!(cfg.payment_count, 1);
}

#[test]
fn rejects_double_initialization() {
    let (env, cid, tid, owner, _, _, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    let res = client.try_initialize(&owner, &tid);
    assert_eq!(res, Err(Ok(OrbitGuardError::AlreadyInitialized)));
}

#[test]
fn rejects_payment_exceeding_per_tx_cap() {
    let (env, cid, tid, _, agent, merchant, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    let token = TokenClient::new(&env, &tid);

    client.register_agent(
        &agent,
        &5_000_000,
        &20_000_000,
        &100,
        &2_000,
        &vec![&env, merchant.clone()],
    );

    let res = client.try_pay_x402(&agent, &merchant, &5_000_001, &inv(&env, 1), &1);
    assert_eq!(res, Err(Ok(OrbitGuardError::ExceedsPerTxCap)));
    assert_eq!(token.balance(&merchant), 0);
}

#[test]
fn enforces_rolling_window_cap_and_resets_after_window() {
    let (env, cid, tid, _, agent, merchant, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    let token = TokenClient::new(&env, &tid);

    client.register_agent(
        &agent,
        &5_000_000,
        &8_000_000,
        &100,
        &2_000,
        &vec![&env, merchant.clone()],
    );

    client.pay_x402(&agent, &merchant, &5_000_000, &inv(&env, 1), &1);
    assert_eq!(client.get_remaining_budget(&agent), 3_000_000);

    let err = client.try_pay_x402(&agent, &merchant, &4_000_000, &inv(&env, 2), &1);
    assert_eq!(err, Err(Ok(OrbitGuardError::ExceedsWindowCap)));

    env.ledger().with_mut(|li| {
        li.sequence_number = 1_100;
    });
    assert_eq!(client.get_remaining_budget(&agent), 8_000_000);

    let r2 = client.pay_x402(&agent, &merchant, &4_000_000, &inv(&env, 2), &1);
    assert_eq!(r2.ledger, 1_100);
    assert_eq!(client.get_remaining_budget(&agent), 4_000_000);
    assert_eq!(token.balance(&merchant), 9_000_000);
}

#[test]
fn rejects_unlisted_merchant_when_allowlist_set() {
    let (env, cid, tid, _, agent, merchant, rogue) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    let token = TokenClient::new(&env, &tid);

    client.register_agent(
        &agent,
        &5_000_000,
        &20_000_000,
        &100,
        &2_000,
        &vec![&env, merchant.clone()],
    );

    let err = client.try_pay_x402(&agent, &rogue, &1_000_000, &inv(&env, 3), &7);
    assert_eq!(err, Err(Ok(OrbitGuardError::MerchantNotAllowed)));
    assert_eq!(token.balance(&rogue), 0);
}

#[test]
fn allows_any_merchant_when_allowlist_is_empty() {
    let (env, cid, tid, _, agent, _, rogue) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    let token = TokenClient::new(&env, &tid);

    client.register_agent(
        &agent,
        &5_000_000,
        &20_000_000,
        &100,
        &2_000,
        &vec![&env],
    );

    let r = client.pay_x402(&agent, &rogue, &1_000_000, &inv(&env, 4), &9);
    assert_eq!(r.amount, 1_000_000);
    assert_eq!(token.balance(&rogue), 1_000_000);
}

#[test]
fn blocks_replay_of_same_invoice_id() {
    let (env, cid, tid, _, agent, merchant, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    let token = TokenClient::new(&env, &tid);

    client.register_agent(
        &agent,
        &5_000_000,
        &20_000_000,
        &100,
        &2_000,
        &vec![&env, merchant.clone()],
    );

    let invoice = inv(&env, 0x77);
    client.pay_x402(&agent, &merchant, &1_000_000, &invoice, &1);

    let replay = client.try_pay_x402(&agent, &merchant, &1_000_000, &invoice, &1);
    assert_eq!(replay, Err(Ok(OrbitGuardError::InvoiceAlreadyPaid)));
    assert_eq!(token.balance(&merchant), 1_000_000);
}

#[test]
fn blocks_expired_agent_session_key() {
    let (env, cid, _, _, agent, merchant, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);

    client.register_agent(
        &agent,
        &5_000_000,
        &20_000_000,
        &100,
        &1_050,
        &vec![&env, merchant.clone()],
    );

    env.ledger().with_mut(|li| {
        li.sequence_number = 1_051;
    });
    assert_eq!(client.get_remaining_budget(&agent), 0);

    let err = client.try_pay_x402(&agent, &merchant, &1_000_000, &inv(&env, 9), &1);
    assert_eq!(err, Err(Ok(OrbitGuardError::AgentExpired)));
}

#[test]
fn emergency_pause_blocks_agent_but_owner_can_still_withdraw() {
    let (env, cid, tid, owner, agent, merchant, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    let token = TokenClient::new(&env, &tid);

    client.register_agent(
        &agent,
        &5_000_000,
        &20_000_000,
        &100,
        &2_000,
        &vec![&env, merchant.clone()],
    );

    client.set_paused(&true);
    let err = client.try_pay_x402(&agent, &merchant, &1_000_000, &inv(&env, 10), &1);
    assert_eq!(err, Err(Ok(OrbitGuardError::VaultPaused)));

    let before = token.balance(&owner);
    let remaining_vault = client.withdraw(&owner, &10_000_000);
    assert_eq!(token.balance(&owner), before + 10_000_000);
    assert_eq!(remaining_vault, client.vault_balance());

    client.set_paused(&false);
    let ok = client.pay_x402(&agent, &merchant, &1_000_000, &inv(&env, 11), &1);
    assert_eq!(ok.amount, 1_000_000);
}

#[test]
fn revoke_agent_blocks_future_calls_and_update_policy_restores() {
    let (env, cid, _, _, agent, merchant, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);

    client.register_agent(
        &agent,
        &5_000_000,
        &20_000_000,
        &100,
        &2_000,
        &vec![&env, merchant.clone()],
    );

    client.revoke_agent(&agent);
    assert_eq!(client.get_remaining_budget(&agent), 0);
    let err = client.try_pay_x402(&agent, &merchant, &1_000_000, &inv(&env, 12), &1);
    assert_eq!(err, Err(Ok(OrbitGuardError::AgentRevoked)));

    client.update_policy(
        &agent,
        &2_000_000,
        &10_000_000,
        &200,
        &3_000,
        &vec![&env, merchant.clone()],
    );
    let r = client.pay_x402(&agent, &merchant, &2_000_000, &inv(&env, 13), &1);
    assert_eq!(r.amount, 2_000_000);
    assert_eq!(client.get_remaining_budget(&agent), 8_000_000);
}

#[test]
fn rejects_invalid_policy_and_zero_or_negative_amounts() {
    let (env, cid, _, owner, agent, _, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);

    assert_eq!(
        client.try_register_agent(&agent, &10_000_000, &5_000_000, &100, &2_000, &vec![&env]),
        Err(Ok(OrbitGuardError::InvalidPolicy))
    );
    assert_eq!(
        client.try_register_agent(&agent, &1_000_000, &5_000_000, &100, &1_000, &vec![&env]),
        Err(Ok(OrbitGuardError::InvalidPolicy))
    );
    assert_eq!(
        client.try_deposit(&owner, &0),
        Err(Ok(OrbitGuardError::InvalidAmount))
    );
    assert_eq!(
        client.try_withdraw(&owner, &-1),
        Err(Ok(OrbitGuardError::InvalidAmount))
    );
}

#[test]
fn rejects_unregistered_agent_and_insufficient_vault_balance() {
    let (env, cid, _, _, agent, merchant, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    let unknown = Address::generate(&env);

    assert_eq!(
        client.try_pay_x402(&unknown, &merchant, &100, &inv(&env, 20), &1),
        Err(Ok(OrbitGuardError::AgentNotFound))
    );

    client.register_agent(
        &agent,
        &900_000_000,
        &900_000_000,
        &100,
        &2_000,
        &vec![&env],
    );
    assert_eq!(
        client.try_pay_x402(&agent, &merchant, &600_000_000, &inv(&env, 21), &1),
        Err(Ok(OrbitGuardError::InsufficientVaultBalance))
    );
}

#[test]
#[should_panic]
fn non_owner_cannot_pause_vault() {
    let (env, cid, _, _owner, agent, merchant, _) = setup();
    let client = OrbitGuardContractClient::new(&env, &cid);
    client.register_agent(
        &agent,
        &5_000_000,
        &20_000_000,
        &100,
        &2_000,
        &vec![&env, merchant],
    );

    // Explicitly switch auth to the agent address only — owner did NOT sign set_paused
    env.mock_auths(&[MockAuth {
        address: &agent,
        invoke: &MockAuthInvoke {
            contract: &cid,
            fn_name: "set_paused",
            args: (true,).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let _ = client.set_paused(&true);
}
