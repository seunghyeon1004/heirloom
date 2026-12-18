//! LiteSVM tests for every Heirloom instruction, including the attack paths.
use {
    anchor_lang::{
        prelude::{Clock, Pubkey},
        solana_program::{instruction::Instruction, system_program},
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    heirloom::{state::Heir, Vault, VaultStatus, VAULT_SEED},
    litesvm::LiteSVM,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

const SOL: u64 = 1_000_000_000;
const INTERVAL: i64 = 90;
const GRACE: i64 = 30;

struct Env {
    svm: LiteSVM,
    owner: Keypair,
    heir_a: Keypair,
    heir_b: Keypair,
    guardian: Keypair,
    relay: Keypair,
    stranger: Keypair,
}

fn pid() -> Pubkey {
    heirloom::id()
}

fn vault_pda(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[VAULT_SEED, owner.as_ref()], &pid()).0
}

fn tvault_pda(vault: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[heirloom::TVAULT_SEED, vault.as_ref(), heirloom::USDC_MINT.as_ref()], &pid()).0
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        let bytes = include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/heirloom.so"));
        svm.add_program(pid(), bytes).unwrap();
        let env = Env {
            svm,
            owner: Keypair::new(),
            heir_a: Keypair::new(),
            heir_b: Keypair::new(),
            guardian: Keypair::new(),
            relay: Keypair::new(),
            stranger: Keypair::new(),
        };
        let mut env = env;
        for k in [
            env.owner.pubkey(),
            env.heir_a.pubkey(),
            env.heir_b.pubkey(),
            env.guardian.pubkey(),
            env.relay.pubkey(),
            env.stranger.pubkey(),
        ] {
            env.svm.airdrop(&k, 10 * SOL).unwrap();
        }
        env.set_time(1_700_000_000);
        env
    }

    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    fn set_time(&mut self, t: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp = t;
        self.svm.set_sysvar(&c);
    }

    fn advance(&mut self, secs: i64) {
        let t = self.now() + secs;
        self.set_time(t);
    }

    fn send(&mut self, ix: Instruction, signer: &Keypair) -> Result<(), String> {
        self.svm.expire_blockhash();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(&[ix], Some(&signer.pubkey()), &bh);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[signer]).unwrap();
        self.svm
            .send_transaction(tx)
            .map(|_| ())
            .map_err(|e| format!("{:?} {}", e.err, e.meta.logs.join("\n")))
    }

    /// Send with a separate fee payer (a sponsor), so `signer` may hold zero lamports.
    fn send_sponsored(&mut self, ix: Instruction, signer: &Keypair, sponsor: &Keypair) -> Result<(), String> {
        self.svm.expire_blockhash();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(&[ix], Some(&sponsor.pubkey()), &bh);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[sponsor, signer]).unwrap();
        self.svm
            .send_transaction(tx)
            .map(|_| ())
            .map_err(|e| format!("{:?} {}", e.err, e.meta.logs.join("\n")))
    }

    fn vault(&self) -> Vault {
        let acc = self.svm.get_account(&vault_pda(&self.owner.pubkey())).unwrap();
        Vault::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    fn lamports(&self, k: &Pubkey) -> u64 {
        self.svm.get_account(k).map(|a| a.lamports).unwrap_or(0)
    }

    fn heirs(&self, a: u16, b: u16) -> Vec<Heir> {
        vec![
            Heir { key: self.heir_a.pubkey(), share_bps: a },
            Heir { key: self.heir_b.pubkey(), share_bps: b },
        ]
    }

    fn init_ix(&self, heirs: Vec<Heir>, interval: i64, grace: i64) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Initialize {
                heirs,
                checkin_interval_secs: interval,
                grace_period_secs: grace,
                guardian: Some(self.guardian.pubkey()),
                heartbeat_authority: Some(self.relay.pubkey()),
            }
            .data(),
            heirloom::accounts::Initialize {
                owner: self.owner.pubkey(),
                vault: vault_pda(&self.owner.pubkey()),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn deposit_ix(&self, owner: &Pubkey, amount: u64) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Deposit { amount }.data(),
            heirloom::accounts::Deposit {
                owner: *owner,
                vault: vault_pda(owner),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn owner_metas(&self, signer: &Pubkey, vault: Pubkey) -> Vec<anchor_lang::prelude::AccountMeta> {
        heirloom::accounts::OwnerAction { owner: *signer, vault }.to_account_metas(None)
    }

    fn withdraw_ix(&self, signer: &Pubkey, amount: u64) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Withdraw { amount }.data(),
            self.owner_metas(signer, vault_pda(&self.owner.pubkey())),
        )
    }

    fn heartbeat_ix(&self, signer: &Pubkey) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Heartbeat {}.data(),
            heirloom::accounts::CheckIn { signer: *signer, vault: vault_pda(&self.owner.pubkey()) }
                .to_account_metas(None),
        )
    }

    fn claim_ix(&self, heir: &Pubkey) -> Instruction {
        self.claim_to_ix(heir, heir)
    }

    fn claim_to_ix(&self, heir: &Pubkey, recipient: &Pubkey) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Claim {}.data(),
            heirloom::accounts::Claim {
                heir: *heir,
                recipient: *recipient,
                vault: vault_pda(&self.owner.pubkey()),
            }
            .to_account_metas(None),
        )
    }

    /// Permissionless sweep; remaining accounts = claimed heirs in heir order.
    fn sweep_ix(&self, claimed: &[Pubkey]) -> Instruction {
        let mut metas =
            heirloom::accounts::SweepUnclaimed { vault: vault_pda(&self.owner.pubkey()) }.to_account_metas(None);
        metas.extend(claimed.iter().map(|k| anchor_lang::prelude::AccountMeta::new(*k, false)));
        Instruction::new_with_bytes(pid(), &heirloom::instruction::SweepUnclaimed {}.data(), metas)
    }

    fn close_ix(&self, owner: &Pubkey) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::CloseSettled {}.data(),
            heirloom::accounts::CloseSettled {
                vault: vault_pda(&self.owner.pubkey()),
                owner: *owner,
                token_vault: tvault_pda(&vault_pda(&self.owner.pubkey())),
                vault_token: anchor_spl::associated_token::get_associated_token_address(
                    &vault_pda(&self.owner.pubkey()),
                    &heirloom::USDC_MINT,
                ),
            }
                .to_account_metas(None),
        )
    }

    fn pause_ix(&self, signer: &Pubkey, secs: i64) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::GuardianPause { pause_secs: secs }.data(),
            heirloom::accounts::GuardianPause { guardian: *signer, vault: vault_pda(&self.owner.pubkey()) }
                .to_account_metas(None),
        )
    }

    fn cancel_ix(&self, signer: &Pubkey) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Cancel {}.data(),
            heirloom::accounts::Cancel {
                owner: *signer,
                vault: vault_pda(&self.owner.pubkey()),
                token_vault: tvault_pda(&vault_pda(&self.owner.pubkey())),
                vault_token: anchor_spl::associated_token::get_associated_token_address(
                    &vault_pda(&self.owner.pubkey()),
                    &heirloom::USDC_MINT,
                ),
            }
                .to_account_metas(None),
        )
    }

    fn update_ix(&self, signer: &Pubkey, heirs: Option<Vec<Heir>>, interval: Option<i64>) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::UpdateConfig {
                heirs,
                checkin_interval_secs: interval,
                grace_period_secs: None,
                guardian: None,
                heartbeat_authority: None,
            }
            .data(),
            self.owner_metas(signer, vault_pda(&self.owner.pubkey())),
        )
    }

    /// Standard setup: 60/40 vault funded with `amount`.
    fn funded(amount: u64) -> Self {
        let mut env = Env::new();
        let ix = env.init_ix(env.heirs(6_000, 4_000), INTERVAL, GRACE);
        let owner = env.owner.insecure_clone();
        env.send(ix, &owner).unwrap();
        let ix = env.deposit_ix(&owner.pubkey(), amount);
        env.send(ix, &owner).unwrap();
        env
    }

    fn rent_min(&self) -> u64 {
        let acc = self.svm.get_account(&vault_pda(&self.owner.pubkey())).unwrap();
        self.svm.minimum_balance_for_rent_exemption(acc.data.len())
    }
}

fn expect_err(r: Result<(), String>, needle: &str) {
    match r {
        Ok(()) => panic!("expected failure containing {needle}, got success"),
        Err(e) => assert!(e.contains(needle), "expected `{needle}` in error, got:\n{e}"),
    }
}

// ---------- initialize ----------

#[test]
fn initialize_stores_config() {
    let env = Env::funded(SOL);
    let v = env.vault();
    assert_eq!(v.owner, env.owner.pubkey());
    assert_eq!(v.heartbeat_authority, env.relay.pubkey());
    assert_eq!(v.guardian, Some(env.guardian.pubkey()));
    assert_eq!(v.heirs.len(), 2);
    assert_eq!(v.checkin_interval_secs, INTERVAL);
    assert_eq!(v.grace_period_secs, GRACE);
    assert_eq!(v.status, VaultStatus::Active);
    assert_eq!(v.last_heartbeat, env.now());
    assert_eq!(env.lamports(&vault_pda(&env.owner.pubkey())), env.rent_min() + SOL);
}

#[test]
fn initialize_rejects_bad_heirs_and_timing() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let cases: Vec<(Vec<Heir>, i64, i64, &str)> = vec![
        (env.heirs(6_000, 3_999), INTERVAL, GRACE, "SharesNotFull"),
        (env.heirs(6_000, 4_001), INTERVAL, GRACE, "SharesNotFull"),
        (env.heirs(10_000, 0), INTERVAL, GRACE, "ZeroShare"),
        (vec![], INTERVAL, GRACE, "InvalidHeirCount"),
        (
            vec![
                Heir { key: env.heir_a.pubkey(), share_bps: 5_000 },
                Heir { key: env.heir_a.pubkey(), share_bps: 5_000 },
            ],
            INTERVAL,
            GRACE,
            "DuplicateHeir",
        ),
        (
            vec![Heir { key: owner.pubkey(), share_bps: 10_000 }],
            INTERVAL,
            GRACE,
            "InvalidHeir",
        ),
        (
            (0..6).map(|_| Heir { key: Pubkey::new_unique(), share_bps: 1_000 }).collect(),
            INTERVAL,
            GRACE,
            "InvalidHeirCount",
        ),
        (env.heirs(6_000, 4_000), 59, GRACE, "InvalidInterval"),
        (env.heirs(6_000, 4_000), INTERVAL, -1, "InvalidGrace"),
        (env.heirs(6_000, 4_000), i64::MAX, GRACE, "InvalidInterval"),
    ];
    for (heirs, interval, grace, needle) in cases {
        let ix = env.init_ix(heirs, interval, grace);
        expect_err(env.send(ix, &owner), needle);
    }
    // And a valid one still works afterwards (nothing was created by the failures).
    let ix = env.init_ix(env.heirs(5_000, 5_000), 60, 0);
    env.send(ix, &owner).unwrap();
    // Re-initializing the same vault fails.
    let ix = env.init_ix(env.heirs(5_000, 5_000), 60, 0);
    expect_err(env.send(ix, &owner), "already in use");
}

// ---------- deposit / withdraw ----------

#[test]
fn owner_can_withdraw_but_not_below_rent() {
    let mut env = Env::funded(2 * SOL);
    let owner = env.owner.insecure_clone();
    let before = env.lamports(&owner.pubkey());
    let ix = env.withdraw_ix(&owner.pubkey(), SOL);
    env.send(ix, &owner).unwrap();
    assert_eq!(env.lamports(&owner.pubkey()), before + SOL - 5_000);
    // Withdrawing more than what sits above rent fails.
    let ix = env.withdraw_ix(&owner.pubkey(), SOL + 1);
    expect_err(env.send(ix, &owner), "InsufficientFunds");
    let ix = env.withdraw_ix(&owner.pubkey(), 0);
    expect_err(env.send(ix, &owner), "ZeroAmount");
    let ix = env.withdraw_ix(&owner.pubkey(), SOL);
    env.send(ix, &owner).unwrap();
    assert_eq!(env.lamports(&vault_pda(&owner.pubkey())), env.rent_min());
}

#[test]
fn non_owners_cannot_withdraw() {
    let mut env = Env::funded(SOL);
    for k in [
        env.heir_a.insecure_clone(),
        env.guardian.insecure_clone(),
        env.relay.insecure_clone(),
        env.stranger.insecure_clone(),
    ] {
        // Pointing at the owner's vault with another signer: PDA seeds / has_one reject it.
        let ix = env.withdraw_ix(&k.pubkey(), 1);
        expect_err(env.send(ix, &k), "ConstraintSeeds");
    }
    // Stranger cannot deposit into someone else's vault either (seeds bound to signer).
    let s = env.stranger.insecure_clone();
    let mut ix = env.deposit_ix(&s.pubkey(), 1);
    ix.accounts[1].pubkey = vault_pda(&env.owner.pubkey());
    expect_err(env.send(ix, &s), "ConstraintSeeds");
}

// ---------- heartbeat ----------

#[test]
fn heartbeat_by_owner_or_relay_only() {
    let mut env = Env::funded(SOL);
    let owner = env.owner.insecure_clone();
    let relay = env.relay.insecure_clone();
    env.advance(50);
    let ix = env.heartbeat_ix(&owner.pubkey());
    env.send(ix, &owner).unwrap();
    assert_eq!(env.vault().last_heartbeat, env.now());
    env.advance(50);
    let ix = env.heartbeat_ix(&relay.pubkey());
    env.send(ix, &relay).unwrap();
    assert_eq!(env.vault().last_heartbeat, env.now());
    for k in [env.heir_a.insecure_clone(), env.guardian.insecure_clone(), env.stranger.insecure_clone()] {
        let ix = env.heartbeat_ix(&k.pubkey());
        expect_err(env.send(ix, &k), "NotHeartbeatAuthority");
    }
}

#[test]
fn relay_key_cannot_move_funds_or_change_config() {
    let mut env = Env::funded(SOL);
    let relay = env.relay.insecure_clone();
    let ix = env.withdraw_ix(&relay.pubkey(), 1);
    expect_err(env.send(ix, &relay), "ConstraintSeeds");
    let ix = env.update_ix(&relay.pubkey(), None, Some(600));
    expect_err(env.send(ix, &relay), "ConstraintSeeds");
    let ix = env.cancel_ix(&relay.pubkey());
    expect_err(env.send(ix, &relay), "ConstraintSeeds");
}

// ---------- claim ----------

#[test]
fn claim_respects_exact_unlock_boundary() {
    let mut env = Env::funded(SOL);
    let a = env.heir_a.insecure_clone();
    let start = env.vault().last_heartbeat;
    env.set_time(start + INTERVAL + GRACE - 1);
    let ix = env.claim_ix(&a.pubkey());
    expect_err(env.send(ix, &a), "StillLocked");
    env.set_time(start + INTERVAL + GRACE);
    let ix = env.claim_ix(&a.pubkey());
    env.send(ix, &a).unwrap();
}

#[test]
fn heirs_split_by_shares_once_each() {
    let mut env = Env::funded(SOL + 7); // odd amount to force rounding dust
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    let s = env.stranger.insecure_clone();
    env.advance(INTERVAL + GRACE);
    let (a0, b0) = (env.lamports(&a.pubkey()), env.lamports(&b.pubkey()));

    let ix = env.claim_ix(&s.pubkey());
    expect_err(env.send(ix, &s), "NotHeir");

    let ix = env.claim_ix(&a.pubkey());
    env.send(ix, &a).unwrap();
    let pot = SOL + 7;
    let a_share = pot * 6_000 / 10_000;
    assert_eq!(env.lamports(&a.pubkey()), a0 + a_share - 5_000);
    let v = env.vault();
    assert_eq!(v.status, VaultStatus::Claiming);
    assert_eq!(v.claim_snapshot, pot);

    let ix = env.claim_ix(&a.pubkey());
    expect_err(env.send(ix, &a), "AlreadyClaimed");

    let ix = env.claim_ix(&b.pubkey());
    env.send(ix, &b).unwrap();
    // Last heir sweeps the remainder, including rounding dust.
    assert_eq!(env.lamports(&b.pubkey()), b0 + (pot - a_share) - 5_000);
    let v = env.vault();
    assert_eq!(v.status, VaultStatus::Settled);
    assert_eq!(v.claimed_total, pot);
    // Vault keeps exactly its rent-exempt minimum; nothing is stuck or over-paid.
    assert_eq!(env.lamports(&vault_pda(&env.owner.pubkey())), env.rent_min());

    let ix = env.claim_ix(&b.pubkey());
    expect_err(env.send(ix, &b), "VaultSettled");
}

#[test]
fn owner_and_guardian_lose_powers_once_claiming_starts() {
    let mut env = Env::funded(SOL);
    let owner = env.owner.insecure_clone();
    let g = env.guardian.insecure_clone();
    let a = env.heir_a.insecure_clone();
    env.advance(INTERVAL + GRACE + 1);
    let ix = env.claim_ix(&a.pubkey());
    env.send(ix, &a).unwrap();

    let ix = env.withdraw_ix(&owner.pubkey(), 1);
    expect_err(env.send(ix, &owner), "VaultNotActive");
    let ix = env.heartbeat_ix(&owner.pubkey());
    expect_err(env.send(ix, &owner), "VaultNotActive");
    let ix = env.cancel_ix(&owner.pubkey());
    expect_err(env.send(ix, &owner), "VaultNotActive");
    let ix = env.update_ix(&owner.pubkey(), None, Some(600));
    expect_err(env.send(ix, &owner), "VaultNotActive");
    let ix = env.pause_ix(&g.pubkey(), 3600);
    expect_err(env.send(ix, &g), "VaultNotActive");
    let ix = env.deposit_ix(&owner.pubkey(), 1);
    expect_err(env.send(ix, &owner), "VaultNotActive");
}

#[test]
fn owner_activity_before_first_claim_revives_vault() {
    let mut env = Env::funded(SOL);
    let owner = env.owner.insecure_clone();
    let a = env.heir_a.insecure_clone();
    env.advance(INTERVAL + GRACE + 100); // expired, but nobody claimed yet
    let ix = env.heartbeat_ix(&owner.pubkey());
    env.send(ix, &owner).unwrap();
    let ix = env.claim_ix(&a.pubkey());
    expect_err(env.send(ix, &a), "StillLocked");
}

#[test]
fn deposit_after_snapshot_is_impossible_and_stray_lamports_go_to_last_heir() {
    let mut env = Env::funded(SOL);
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    env.advance(INTERVAL + GRACE);
    let ix = env.claim_ix(&a.pubkey());
    env.send(ix, &a).unwrap();
    // Someone sends SOL straight to the PDA with a plain system transfer.
    let s = env.stranger.insecure_clone();
    let vault = vault_pda(&env.owner.pubkey());
    let ix = anchor_lang::solana_program::system_instruction::transfer(&s.pubkey(), &vault, 1_000);
    env.send(ix, &s).unwrap();
    let b0 = env.lamports(&b.pubkey());
    let ix = env.claim_ix(&b.pubkey());
    env.send(ix, &b).unwrap();
    assert_eq!(env.lamports(&b.pubkey()), b0 + SOL * 4 / 10 + 1_000 - 5_000);
    assert_eq!(env.lamports(&vault), env.rent_min());
}

// ---------- guardian ----------

#[test]
fn guardian_pause_delays_unlock_bounded() {
    let mut env = Env::funded(SOL);
    let g = env.guardian.insecure_clone();
    let a = env.heir_a.insecure_clone();
    let s = env.stranger.insecure_clone();

    let ix = env.pause_ix(&s.pubkey(), 3600);
    expect_err(env.send(ix, &s), "NotGuardian");
    let ix = env.pause_ix(&g.pubkey(), 0);
    expect_err(env.send(ix, &g), "InvalidPause");
    let ix = env.pause_ix(&g.pubkey(), 30 * 24 * 3600 + 1);
    expect_err(env.send(ix, &g), "InvalidPause");

    env.advance(INTERVAL + GRACE); // expired
    let ix = env.pause_ix(&g.pubkey(), 600);
    env.send(ix, &g).unwrap();
    let ix = env.claim_ix(&a.pubkey());
    expect_err(env.send(ix, &a), "StillLocked");
    // Guardian cannot withdraw or claim.
    let ix = env.withdraw_ix(&g.pubkey(), 1);
    expect_err(env.send(ix, &g), "ConstraintSeeds");
    let ix = env.claim_ix(&g.pubkey());
    expect_err(env.send(ix, &g), "NotHeir");

    for _ in 0..2 {
        let ix = env.pause_ix(&g.pubkey(), 600);
        env.send(ix, &g).unwrap();
    }
    let ix = env.pause_ix(&g.pubkey(), 600);
    expect_err(env.send(ix, &g), "TooManyPauses");

    env.advance(600);
    let ix = env.claim_ix(&a.pubkey());
    env.send(ix, &a).unwrap();
}

#[test]
fn owner_heartbeat_clears_pause_and_resets_pause_budget() {
    let mut env = Env::funded(SOL);
    let g = env.guardian.insecure_clone();
    let owner = env.owner.insecure_clone();
    for _ in 0..3 {
        let ix = env.pause_ix(&g.pubkey(), 3600);
        env.send(ix, &g).unwrap();
    }
    let ix = env.heartbeat_ix(&owner.pubkey());
    env.send(ix, &owner).unwrap();
    let v = env.vault();
    assert_eq!(v.pauses_used, 0);
    assert_eq!(v.paused_until, 0);
    let ix = env.pause_ix(&g.pubkey(), 3600);
    env.send(ix, &g).unwrap();
}

// ---------- update / cancel / guide ----------

#[test]
fn update_config_validates_and_counts_as_heartbeat() {
    let mut env = Env::funded(SOL);
    let owner = env.owner.insecure_clone();
    env.advance(80);
    let ix = env.update_ix(&owner.pubkey(), Some(env.heirs(7_000, 2_000)), None);
    expect_err(env.send(ix, &owner), "SharesNotFull");
    let ix = env.update_ix(&owner.pubkey(), None, Some(10));
    expect_err(env.send(ix, &owner), "InvalidInterval");
    let ix = env.update_ix(&owner.pubkey(), Some(env.heirs(2_500, 7_500)), Some(3600));
    env.send(ix, &owner).unwrap();
    let v = env.vault();
    assert_eq!(v.heirs[1].share_bps, 7_500);
    assert_eq!(v.checkin_interval_secs, 3600);
    assert_eq!(v.last_heartbeat, env.now());
}

#[test]
fn set_guide_hash_owner_only() {
    let mut env = Env::funded(SOL);
    let owner = env.owner.insecure_clone();
    let s = env.stranger.insecure_clone();
    let hash = [7u8; 32];
    let mk = |signer: &Pubkey, vault: Pubkey| {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::SetGuideHash { guide_hash: hash }.data(),
            heirloom::accounts::OwnerAction { owner: *signer, vault }.to_account_metas(None),
        )
    };
    let vault = vault_pda(&owner.pubkey());
    expect_err(env.send(mk(&s.pubkey(), vault), &s), "ConstraintSeeds");
    env.send(mk(&owner.pubkey(), vault), &owner).unwrap();
    assert_eq!(env.vault().guide_hash, hash);
}

#[test]
fn cancel_returns_everything_and_closes() {
    let mut env = Env::funded(3 * SOL);
    let owner = env.owner.insecure_clone();
    let vault = vault_pda(&owner.pubkey());
    let total = env.lamports(&vault);
    let before = env.lamports(&owner.pubkey());
    let s = env.stranger.insecure_clone();
    let ix = env.cancel_ix(&s.pubkey());
    expect_err(env.send(ix, &s), "ConstraintSeeds");
    let ix = env.cancel_ix(&owner.pubkey());
    env.send(ix, &owner).unwrap();
    assert_eq!(env.lamports(&owner.pubkey()), before + total - 5_000);
    assert!(env.svm.get_account(&vault).map(|a| a.lamports == 0).unwrap_or(true));
    // Owner can start over with a fresh vault.
    let ix = env.init_ix(env.heirs(5_000, 5_000), 60, 0);
    env.send(ix, &owner).unwrap();
}

#[test]
fn fake_vault_owned_by_another_program_is_rejected() {
    let mut env = Env::funded(SOL);
    let a = env.heir_a.insecure_clone();
    env.advance(INTERVAL + GRACE);
    // Copy the real vault's bytes into a system-owned account at the same address.
    let vault = vault_pda(&env.owner.pubkey());
    let mut acc = env.svm.get_account(&vault).unwrap();
    acc.owner = system_program::ID;
    env.svm.set_account(vault, acc).unwrap();
    let ix = env.claim_ix(&a.pubkey());
    expect_err(env.send(ix, &a), "AccountOwnedByWrongProgram");
}

#[test]
fn five_heirs_claim_in_any_order() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let heirs_kp: Vec<Keypair> = (0..5).map(|_| Keypair::new()).collect();
    for h in &heirs_kp {
        env.svm.airdrop(&h.pubkey(), SOL).unwrap();
    }
    let mk = |shares: [u16; 5]| -> Vec<Heir> {
        heirs_kp
            .iter()
            .zip(shares.iter())
            .map(|(k, s)| Heir { key: k.pubkey(), share_bps: *s })
            .collect()
    };
    // A zero share is rejected even when the total is right.
    let ix = env.init_ix(mk([3_334, 3_333, 3_333, 0, 0]), 60, 0);
    expect_err(env.send(ix, &owner), "ZeroShare");
    let heirs = mk([3_332, 3_333, 3_333, 1, 1]);
    let ix = env.init_ix(heirs.clone(), 60, 0);
    env.send(ix, &owner).unwrap();
    let pot = 1_000_003u64;
    let ix = env.deposit_ix(&owner.pubkey(), pot);
    env.send(ix, &owner).unwrap();
    env.advance(60);
    let order = [3usize, 0, 4, 2, 1];
    let mut paid = 0u64;
    for (n, &i) in order.iter().enumerate() {
        let before = env.lamports(&heirs_kp[i].pubkey());
        let ix = env.claim_ix(&heirs_kp[i].pubkey());
        env.send(ix, &heirs_kp[i]).unwrap();
        let got = env.lamports(&heirs_kp[i].pubkey()) + 5_000 - before;
        if n < 4 {
            assert_eq!(got, pot * heirs[i].share_bps as u64 / 10_000);
        }
        paid += got;
    }
    assert_eq!(paid, pot);
    assert_eq!(env.vault().status, VaultStatus::Settled);
}

// ---------- bug A: tiny share to a brand-new heir wallet ----------

/// 99.99% / 0.01% split of 1 SOL to a brand-new small heir wallet (zero
/// lamports) whose fee is paid by someone else. The small heir is owed
/// 100_000 lamports, below the 890_880 rent-exempt minimum of an empty wallet,
/// so crediting the heir's own wallet can never succeed.
fn tiny_share_env() -> (Env, Keypair, Keypair) {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let big = env.heir_a.insecure_clone();
    let small = Keypair::new();
    let heirs = vec![
        Heir { key: big.pubkey(), share_bps: 9_999 },
        Heir { key: small.pubkey(), share_bps: 1 },
    ];
    let ix = env.init_ix(heirs, INTERVAL, GRACE);
    env.send(ix, &owner).unwrap();
    let ix = env.deposit_ix(&owner.pubkey(), SOL);
    env.send(ix, &owner).unwrap();
    env.advance(INTERVAL + GRACE);
    (env, big, small)
}

#[test]
fn tiny_share_to_brand_new_heir_wallet_can_still_be_claimed() {
    let (mut env, _big, small) = tiny_share_env();
    let sponsor = env.stranger.insecure_clone();
    // Paying the heir's own empty wallet fails with a clear, retryable error
    // (before the fix this was the runtime's InsufficientFundsForRent, forever).
    let ix = env.claim_ix(&small.pubkey());
    expect_err(env.send_sponsored(ix, &small, &sponsor), "RecipientNotRentExempt");
    assert_eq!(env.vault().status, VaultStatus::Active, "failed claim changed nothing");
    // The heir names a funded recipient (here the sponsor) and the claim goes through.
    let before = env.lamports(&sponsor.pubkey());
    let ix = env.claim_to_ix(&small.pubkey(), &sponsor.pubkey());
    env.send_sponsored(ix, &small, &sponsor).unwrap();
    assert_eq!(env.lamports(&sponsor.pubkey()), before + 100_000 - 10_000);
    assert_eq!(env.lamports(&small.pubkey()), 0);
    assert_eq!(env.vault().claimed_bitmap, 0b10);
}

#[test]
fn tiny_share_as_last_heir_does_not_freeze_the_vault() {
    let (mut env, big, small) = tiny_share_env();
    let sponsor = env.stranger.insecure_clone();
    let ix = env.claim_ix(&big.pubkey());
    env.send(ix, &big).unwrap();
    // The last heir sweeps the remainder; it is still below rent for an empty wallet.
    let ix = env.claim_ix(&small.pubkey());
    expect_err(env.send_sponsored(ix, &small, &sponsor), "RecipientNotRentExempt");
    let ix = env.claim_to_ix(&small.pubkey(), &sponsor.pubkey());
    env.send_sponsored(ix, &small, &sponsor).unwrap();
    assert_eq!(env.vault().status, VaultStatus::Settled);
    assert_eq!(env.lamports(&vault_pda(&env.owner.pubkey())), env.rent_min());
}

#[test]
fn claim_recipient_rules() {
    let mut env = Env::funded(SOL);
    let a = env.heir_a.insecure_clone();
    let s = env.stranger.insecure_clone();
    env.advance(INTERVAL + GRACE);
    let vault = vault_pda(&env.owner.pubkey());
    // The vault cannot pay itself.
    let ix = env.claim_to_ix(&a.pubkey(), &vault);
    expect_err(env.send(ix, &a), "InvalidRecipient");
    // A program account cannot be credited: the runtime demotes it to read-only,
    // so the `mut` constraint rejects it (the handler also checks `executable`).
    let ix = env.claim_to_ix(&a.pubkey(), &system_program::ID);
    expect_err(env.send(ix, &a), "ConstraintMut");
    // Naming a recipient does not let a non-heir claim: the heir must sign.
    let ix = env.claim_to_ix(&s.pubkey(), &s.pubkey());
    expect_err(env.send(ix, &s), "NotHeir");
    // A funded recipient of the heir's choosing gets exactly the share.
    let before = env.lamports(&s.pubkey());
    let ix = env.claim_to_ix(&a.pubkey(), &s.pubkey());
    env.send(ix, &a).unwrap();
    assert_eq!(env.lamports(&s.pubkey()), before + SOL * 6 / 10);
}

// ---------- bug B: a lost heir key must not freeze the vault ----------

const YEAR: i64 = heirloom::CLAIM_WINDOW_SECS;

#[test]
fn lost_heir_key_vault_settles_after_claim_deadline() {
    let mut env = Env::funded(SOL);
    let a = env.heir_a.insecure_clone(); // heir_b lost their key and never claims
    let cranker = env.stranger.insecure_clone();
    env.advance(INTERVAL + GRACE + 500);
    let first_claim = env.now();
    let ix = env.claim_ix(&a.pubkey());
    env.send(ix, &a).unwrap();
    assert_eq!(env.vault().paused_until, first_claim, "first-claim time recorded");

    // One second before the deadline: the sweep is refused, b's share is safe.
    env.set_time(first_claim + YEAR - 1);
    let ix = env.sweep_ix(&[a.pubkey()]);
    expect_err(env.send(ix, &cranker), "ClaimWindowOpen");

    // At the deadline anyone may crank it; the remainder goes to the heir who claimed.
    env.set_time(first_claim + YEAR);
    let a0 = env.lamports(&a.pubkey());
    let c0 = env.lamports(&cranker.pubkey());
    let ix = env.sweep_ix(&[a.pubkey()]);
    env.send(ix, &cranker).unwrap();
    assert_eq!(env.lamports(&a.pubkey()), a0 + SOL * 4 / 10);
    assert_eq!(env.lamports(&cranker.pubkey()), c0 - 5_000, "cranker earns nothing");
    let v = env.vault();
    assert_eq!(v.status, VaultStatus::Settled);
    assert_eq!(v.claimed_total, SOL);
    assert_eq!(env.lamports(&vault_pda(&env.owner.pubkey())), env.rent_min());
    // The forfeited heir cannot claim any more.
    let b = env.heir_b.insecure_clone();
    let ix = env.claim_ix(&b.pubkey());
    expect_err(env.send(ix, &b), "VaultSettled");
}

#[test]
fn slow_heir_can_still_claim_until_someone_sweeps() {
    let mut env = Env::funded(SOL);
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    env.advance(INTERVAL + GRACE);
    let ix = env.claim_ix(&a.pubkey());
    env.send(ix, &a).unwrap();
    env.advance(YEAR + 10);
    // Past the deadline but nobody swept: b's ordinary claim still works and settles.
    let ix = env.claim_ix(&b.pubkey());
    env.send(ix, &b).unwrap();
    assert_eq!(env.vault().status, VaultStatus::Settled);
}

#[test]
fn sweep_cannot_be_used_early_or_with_wrong_accounts() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let hs: Vec<Keypair> = (0..3).map(|_| Keypair::new()).collect();
    for h in &hs {
        env.svm.airdrop(&h.pubkey(), SOL).unwrap();
    }
    let heirs: Vec<Heir> = hs
        .iter()
        .zip([5_000u16, 3_000, 2_000])
        .map(|(k, s)| Heir { key: k.pubkey(), share_bps: s })
        .collect();
    let ix = env.init_ix(heirs, INTERVAL, GRACE);
    env.send(ix, &owner).unwrap();
    let ix = env.deposit_ix(&owner.pubkey(), 5 * SOL);
    env.send(ix, &owner).unwrap();
    let s = env.stranger.insecure_clone();

    // Active vault: no sweep, even far in the future (owner may still be alive).
    env.advance(3 * YEAR);
    let ix = env.sweep_ix(&[]);
    expect_err(env.send(ix, &s), "NotClaiming");

    // Even when the unlock was long ago, the window counts from the first claim.
    let first = env.now();
    let ix = env.claim_ix(&hs[0].pubkey());
    env.send(ix, &hs[0]).unwrap();
    let ix = env.sweep_ix(&[hs[0].pubkey()]);
    expect_err(env.send(ix, &s), "ClaimWindowOpen");
    let ix = env.claim_ix(&hs[2].pubkey());
    env.send(ix, &hs[2]).unwrap();
    env.set_time(first + YEAR);

    // Wrong account lists are rejected: missing heir, wrong order, unclaimed heir,
    // a stranger slipped in, or a read-only account.
    for list in [
        vec![hs[0].pubkey()],
        vec![hs[2].pubkey(), hs[0].pubkey()],
        vec![hs[0].pubkey(), hs[1].pubkey(), hs[2].pubkey()],
        vec![hs[0].pubkey(), s.pubkey()],
    ] {
        let ix = env.sweep_ix(&list);
        expect_err(env.send(ix, &s), "WrongHeirAccounts");
    }
    let mut ix = env.sweep_ix(&[hs[0].pubkey(), hs[2].pubkey()]);
    ix.accounts[2].is_writable = false;
    expect_err(env.send(ix, &s), "WrongHeirAccounts");

    // Correct list: the 1.5 SOL of heir 1 is split 5:2 between heirs 0 and 2.
    let (h0, h2) = (env.lamports(&hs[0].pubkey()), env.lamports(&hs[2].pubkey()));
    let ix = env.sweep_ix(&[hs[0].pubkey(), hs[2].pubkey()]);
    env.send(ix, &s).unwrap();
    let left = 5 * SOL * 3 / 10;
    let to0 = left * 5 / 7;
    assert_eq!(env.lamports(&hs[0].pubkey()), h0 + to0);
    assert_eq!(env.lamports(&hs[2].pubkey()), h2 + (left - to0));
    let v = env.vault();
    assert_eq!(v.status, VaultStatus::Settled);
    assert_eq!(v.claimed_bitmap, 0b111);
    assert_eq!(v.claimed_total, 5 * SOL);
    // A second sweep does nothing.
    let ix = env.sweep_ix(&[hs[0].pubkey(), hs[2].pubkey()]);
    expect_err(env.send(ix, &s), "NotClaiming");
}

/// Three heirs: `big` claims, `small` (1 bps) claims through a sponsor and
/// keeps an empty wallet, `lost` never claims. Returns the env at the deadline.
fn sweep_dust_env() -> (Env, Keypair, Keypair, Keypair) {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let big = env.heir_a.insecure_clone();
    let small = Keypair::new();
    let lost = Keypair::new();
    let sponsor = env.stranger.insecure_clone();
    let heirs = vec![
        Heir { key: big.pubkey(), share_bps: 5_000 },
        Heir { key: small.pubkey(), share_bps: 1 },
        Heir { key: lost.pubkey(), share_bps: 4_999 },
    ];
    let ix = env.init_ix(heirs, INTERVAL, GRACE);
    env.send(ix, &owner).unwrap();
    let ix = env.deposit_ix(&owner.pubkey(), SOL);
    env.send(ix, &owner).unwrap();
    env.advance(INTERVAL + GRACE);
    let ix = env.claim_ix(&big.pubkey());
    env.send(ix, &big).unwrap();
    let ix = env.claim_to_ix(&small.pubkey(), &sponsor.pubkey());
    env.send_sponsored(ix, &small, &sponsor).unwrap();
    env.advance(YEAR);
    (env, big, small, sponsor)
}

#[test]
fn sweep_payouts_do_not_depend_on_a_co_heirs_wallet_balance() {
    // Audit Low-1: a co-heir must not gain by sweeping while another claimed
    // heir's wallet happens to be empty. Each claimed heir's amount is fixed
    // pro rata over all claimed heirs; an undeliverable sliver stays in the
    // vault (it goes to the owner with the rent at close_settled).
    let (mut env, big, small, sponsor) = sweep_dust_env();
    let left = SOL - SOL / 2 - SOL / 10_000; // the lost heir's 49.99%
    let to_big = (left as u128 * 5_000 / 5_001) as u64;
    let to_small = left - to_big; // about 99_960 lamports, below an empty wallet's rent

    // Timing 1: small's wallet is funded when the sweep runs.
    let funded = env.on_fork(|e| {
        e.svm.airdrop(&small.pubkey(), SOL).unwrap();
        let (b0, s0) = (e.lamports(&big.pubkey()), e.lamports(&small.pubkey()));
        let ix = e.sweep_ix(&[big.pubkey(), small.pubkey()]);
        e.send(ix, &sponsor).unwrap();
        (e.lamports(&big.pubkey()) - b0, e.lamports(&small.pubkey()) - s0)
    });
    assert_eq!(funded, (to_big, to_small));

    // Timing 2: small's wallet is empty. Big still gets exactly the same.
    let b0 = env.lamports(&big.pubkey());
    let ix = env.sweep_ix(&[big.pubkey(), small.pubkey()]);
    env.send(ix, &sponsor).unwrap();
    assert_eq!(env.lamports(&big.pubkey()) - b0, to_big, "co-heir gained by timing");
    assert_eq!(env.lamports(&small.pubkey()), 0);
    let vault = vault_pda(&env.owner.pubkey());
    assert_eq!(env.lamports(&vault), env.rent_min() + to_small);
    let v = env.vault();
    assert_eq!(v.status, VaultStatus::Settled);
    assert_eq!(v.claimed_total, SOL - to_small, "claimed_total counts only what was paid");

    // The undelivered sliver leaves with the rent, to the owner.
    let owner = env.owner.pubkey();
    let o0 = env.lamports(&owner);
    let rent = env.rent_min();
    let ix = env.close_ix(&owner);
    env.send(ix, &sponsor).unwrap();
    assert_eq!(env.lamports(&owner), o0 + rent + to_small);
}

#[test]
fn sweep_never_fails_when_no_claimed_heir_can_receive() {
    // 0.001 SOL pot, 50/50. Heir A claims 500_000 lamports through a sponsor
    // and keeps an empty wallet; B is lost. A's 500_000 sweep portion is below
    // an empty wallet's rent. Before the fix the sweep failed and the vault
    // stayed in Claiming; now it settles and the sliver waits for close.
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let a = Keypair::new();
    let lost = Keypair::new();
    let sponsor = env.stranger.insecure_clone();
    let heirs = vec![Heir { key: a.pubkey(), share_bps: 5_000 }, Heir { key: lost.pubkey(), share_bps: 5_000 }];
    let ix = env.init_ix(heirs, INTERVAL, GRACE);
    env.send(ix, &owner).unwrap();
    let ix = env.deposit_ix(&owner.pubkey(), 1_000_000);
    env.send(ix, &owner).unwrap();
    env.advance(INTERVAL + GRACE);
    let ix = env.claim_to_ix(&a.pubkey(), &sponsor.pubkey());
    env.send_sponsored(ix, &a, &sponsor).unwrap();
    env.advance(YEAR);
    let ix = env.sweep_ix(&[a.pubkey()]);
    env.send(ix, &sponsor).unwrap();
    assert_eq!(env.vault().status, VaultStatus::Settled);
    assert_eq!(env.lamports(&a.pubkey()), 0);
    assert_eq!(env.lamports(&vault_pda(&owner.pubkey())), env.rent_min() + 500_000);
}

// ---------- close_settled ----------

#[test]
fn close_settled_returns_rent_to_owner_only_when_settled() {
    let mut env = Env::funded(SOL);
    let owner = env.owner.insecure_clone();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    let s = env.stranger.insecure_clone();
    let vault = vault_pda(&owner.pubkey());
    // Not while Active, not while Claiming.
    let ix = env.close_ix(&owner.pubkey());
    expect_err(env.send(ix, &s), "VaultNotSettled");
    env.advance(INTERVAL + GRACE);
    let ix = env.claim_ix(&a.pubkey());
    env.send(ix, &a).unwrap();
    let ix = env.close_ix(&owner.pubkey());
    expect_err(env.send(ix, &s), "VaultNotSettled");
    let ix = env.claim_ix(&b.pubkey());
    env.send(ix, &b).unwrap();
    // Lamports that arrive after settlement are not stuck either.
    let ix = anchor_lang::solana_program::system_instruction::transfer(&s.pubkey(), &vault, 777);
    env.send(ix, &s).unwrap();
    // Rent cannot be redirected to anyone but the owner.
    let ix = env.close_ix(&s.pubkey());
    expect_err(env.send(ix, &s), "ConstraintHasOne");
    let total = env.lamports(&vault);
    assert_eq!(total, env.rent_min() + 777);
    let before = env.lamports(&owner.pubkey());
    let ix = env.close_ix(&owner.pubkey());
    env.send(ix, &s).unwrap(); // anyone may crank it
    assert_eq!(env.lamports(&owner.pubkey()), before + total);
    assert!(env.svm.get_account(&vault).map(|a| a.lamports == 0).unwrap_or(true));
    // The owner can open a fresh vault afterwards.
    let ix = env.init_ix(env.heirs(5_000, 5_000), 60, 0);
    env.send(ix, &owner).unwrap();
    assert_eq!(env.vault().status, VaultStatus::Active);
}

// ---------- layout compatibility with vaults already on devnet ----------

/// Encode a vault exactly as the deployed (pre-change) program wrote it:
/// discriminator + Borsh fields in declaration order, zero padded to 371 bytes.
fn legacy_vault_bytes(owner: &Pubkey, heirs: &[Heir], last_heartbeat: i64, bump: u8) -> Vec<u8> {
    legacy_vault_bytes_in(owner, heirs, last_heartbeat, bump, LegacyClaim::default())
}

/// Claim state of a legacy vault: status byte (0 Active, 1 Claiming), first-claim time,
/// claimed bitmap, snapshot and total paid, as the deployed program stores them.
#[derive(Default)]
struct LegacyClaim {
    status: u8,
    paused_until: i64,
    bitmap: u8,
    snapshot: u64,
    claimed_total: u64,
}

fn legacy_vault_bytes_in(owner: &Pubkey, heirs: &[Heir], last_heartbeat: i64, bump: u8, c: LegacyClaim) -> Vec<u8> {
    use anchor_lang::Discriminator;
    let mut d = Vec::new();
    d.extend_from_slice(Vault::DISCRIMINATOR);
    d.extend_from_slice(owner.as_ref()); // owner
    d.extend_from_slice(owner.as_ref()); // heartbeat_authority
    d.push(0); // guardian: None
    d.extend_from_slice(&(heirs.len() as u32).to_le_bytes());
    for h in heirs {
        d.extend_from_slice(h.key.as_ref());
        d.extend_from_slice(&h.share_bps.to_le_bytes());
    }
    d.extend_from_slice(&INTERVAL.to_le_bytes()); // checkin_interval_secs
    d.extend_from_slice(&GRACE.to_le_bytes()); // grace_period_secs
    d.extend_from_slice(&last_heartbeat.to_le_bytes()); // last_heartbeat
    d.extend_from_slice(&last_heartbeat.to_le_bytes()); // created_at
    d.extend_from_slice(&c.paused_until.to_le_bytes()); // paused_until
    d.push(0); // pauses_used
    d.push(c.status); // status
    d.push(c.bitmap); // claimed_bitmap
    d.extend_from_slice(&c.snapshot.to_le_bytes()); // claim_snapshot
    d.extend_from_slice(&c.claimed_total.to_le_bytes()); // claimed_total
    d.extend_from_slice(&[0u8; 32]); // guide_hash
    d.push(bump);
    assert!(d.len() <= 371);
    d.resize(371, 0);
    d
}

#[test]
fn vaults_written_by_the_deployed_program_still_work() {
    use anchor_lang::Space;
    assert_eq!(8 + Vault::INIT_SPACE, 371, "account size must not change");
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let hs: Vec<Keypair> = (0..5).map(|_| Keypair::new()).collect();
    let heirs: Vec<Heir> = hs.iter().map(|k| Heir { key: k.pubkey(), share_bps: 2_000 }).collect();
    let (vault, bump) = Pubkey::find_program_address(&[VAULT_SEED, owner.pubkey().as_ref()], &pid());
    // Five heirs fill the account exactly: the tightest legacy case.
    let data = legacy_vault_bytes(&owner.pubkey(), &heirs, env.now(), bump);
    let rent = env.svm.minimum_balance_for_rent_exemption(371);
    env.svm
        .set_account(
            vault,
            solana_account::Account { lamports: rent + SOL, data, owner: pid(), executable: false, rent_epoch: 0 },
        )
        .unwrap();
    let v = env.vault();
    assert_eq!(v.heirs, heirs);
    assert_eq!(v.status, VaultStatus::Active);
    // Old vault keeps working end to end with the new program: heartbeat, claims,
    // sweep after the deadline and close.
    let ix = env.heartbeat_ix(&owner.pubkey());
    env.send(ix, &owner).unwrap();
    env.advance(INTERVAL + GRACE);
    for h in &hs[..4] {
        let ix = env.claim_to_ix(&h.pubkey(), &env.stranger.pubkey());
        env.send_sponsored(ix, h, &env.stranger.insecure_clone()).unwrap();
    }
    env.advance(YEAR);
    let ix = env.sweep_ix(&[]);
    expect_err(env.send(ix, &owner), "WrongHeirAccounts");
    // The four claimed heirs have empty wallets, but the forfeited 0.2 SOL split
    // four ways (0.05 SOL each) is above an empty wallet's rent minimum.
    let claimed: Vec<Pubkey> = hs[..4].iter().map(|k| k.pubkey()).collect();
    let ix = env.sweep_ix(&claimed);
    env.send(ix, &owner).unwrap();
    assert_eq!(env.vault().status, VaultStatus::Settled);
    let ix = env.close_ix(&owner.pubkey());
    env.send(ix, &owner).unwrap();
}

/// A vault the deployed program left mid-Claiming (heir 0 claimed SOL at t0, no token ever
/// involved) behaves exactly as on main: later SOL claims do not move the window, and the
/// sweep opens one window after t0.
#[test]
fn a_deployed_vault_left_mid_claiming_keeps_its_sol_window() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let hs: Vec<Keypair> = (0..3).map(|_| Keypair::new()).collect();
    let heirs: Vec<Heir> = vec![
        Heir { key: hs[0].pubkey(), share_bps: 5_000 },
        Heir { key: hs[1].pubkey(), share_bps: 3_000 },
        Heir { key: hs[2].pubkey(), share_bps: 2_000 },
    ];
    let (vault, bump) = Pubkey::find_program_address(&[VAULT_SEED, owner.pubkey().as_ref()], &pid());
    let t0 = env.now();
    let hb = t0 - INTERVAL - GRACE - 50;
    let paid0 = SOL / 2;
    let c = LegacyClaim { status: 1, paused_until: t0, bitmap: 1, snapshot: SOL, claimed_total: paid0 };
    let data = legacy_vault_bytes_in(&owner.pubkey(), &heirs, hb, bump, c);
    let rent = env.svm.minimum_balance_for_rent_exemption(371);
    env.svm
        .set_account(
            vault,
            solana_account::Account { lamports: rent + SOL - paid0, data, owner: pid(), executable: false, rent_epoch: 0 },
        )
        .unwrap();
    let v = env.vault();
    assert_eq!((v.status, v.claimed_bitmap, v.paused_until), (VaultStatus::Claiming, 1, t0));
    // Heir 1 claims later; that is not the first SOL claim, so the window stays at t0.
    env.advance(1_000);
    let ix = env.claim_to_ix(&hs[1].pubkey(), &env.stranger.pubkey());
    env.send_sponsored(ix, &hs[1], &env.stranger.insecure_clone()).unwrap();
    assert_eq!(env.vault().paused_until, t0);
    assert_eq!(env.vault().claimed_total, paid0 + SOL * 3 / 10);
    let claimed = [hs[0].pubkey(), hs[1].pubkey()];
    env.advance(YEAR - 1_000 - 1);
    let ix = env.sweep_ix(&claimed);
    expect_err(env.send(ix, &owner), "ClaimWindowOpen");
    env.advance(1);
    let ix = env.sweep_ix(&claimed);
    env.send(ix, &owner).unwrap();
    assert_eq!(env.vault().status, VaultStatus::Settled);
}

// ---------- account-constraint negative tests (every instruction) ----------

impl Env {
    /// Send `ix` paid by `payer`, signed by `signers`; returns compute units used.
    fn send_by(&mut self, ix: Instruction, payer: &Keypair, signers: &[&Keypair]) -> Result<u64, String> {
        self.svm.expire_blockhash();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(&[ix], Some(&payer.pubkey()), &bh);
        let mut all = vec![payer];
        all.extend(signers.iter().copied().filter(|k| k.pubkey() != payer.pubkey()));
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &all).map_err(|e| e.to_string())?;
        self.svm
            .send_transaction(tx)
            .map(|m| m.compute_units_consumed)
            .map_err(|e| format!("{:?} {}", e.err, e.meta.logs.join("\n")))
    }

    fn guide_ix(&self, signer: &Pubkey) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::SetGuideHash { guide_hash: [1; 32] }.data(),
            self.owner_metas(signer, vault_pda(&self.owner.pubkey())),
        )
    }

    /// Run `f` on a copy of the chain and throw the copy away.
    fn on_fork<R>(&mut self, f: impl FnOnce(&mut Env) -> R) -> R {
        let saved = self.svm.clone();
        let r = f(self);
        self.svm = saved;
        r
    }
}

/// Every instruction that takes the vault, with the key that must sign it
/// (None for the permissionless ones). Built against `env`'s owner vault.
fn every_vault_ix(env: &Env) -> Vec<(&'static str, Instruction, Option<Keypair>)> {
    let o = env.owner.pubkey();
    let a = env.heir_a.pubkey();
    vec![
        ("deposit", env.deposit_ix(&o, 1), Some(env.owner.insecure_clone())),
        ("withdraw", env.withdraw_ix(&o, 1), Some(env.owner.insecure_clone())),
        ("heartbeat", env.heartbeat_ix(&o), Some(env.owner.insecure_clone())),
        ("update_config", env.update_ix(&o, None, Some(600)), Some(env.owner.insecure_clone())),
        ("set_guide_hash", env.guide_ix(&o), Some(env.owner.insecure_clone())),
        ("cancel", env.cancel_ix(&o), Some(env.owner.insecure_clone())),
        ("guardian_pause", env.pause_ix(&env.guardian.pubkey(), 60), Some(env.guardian.insecure_clone())),
        ("claim", env.claim_ix(&a), Some(env.heir_a.insecure_clone())),
        ("sweep_unclaimed", env.sweep_ix(&[]), None),
        ("close_settled", env.close_ix(&o), None),
    ]
}

fn vault_index(ix: &Instruction, vault: &Pubkey) -> usize {
    ix.accounts.iter().position(|m| m.pubkey == *vault).unwrap()
}

#[test]
fn every_instruction_rejects_a_vault_owned_by_another_program() {
    let mut env = Env::funded(SOL);
    let vault = vault_pda(&env.owner.pubkey());
    let payer = env.stranger.insecure_clone();
    for (name, ix, signer) in every_vault_ix(&env) {
        let r = env.on_fork(|e| {
            // Same address, same bytes, but owned by the system program.
            let mut acc = e.svm.get_account(&vault).unwrap();
            acc.owner = system_program::ID;
            e.svm.set_account(vault, acc).unwrap();
            let signers: Vec<&Keypair> = signer.iter().collect();
            e.send_by(ix, &payer, &signers)
        });
        assert!(r.as_ref().is_err_and(|e| e.contains("AccountOwnedByWrongProgram")), "{name}: {r:?}");
    }
}

#[test]
fn every_instruction_rejects_a_vault_at_a_non_pda_address() {
    // A program-owned copy of a real vault, at an address the seeds do not produce.
    let mut env = Env::funded(SOL);
    let vault = vault_pda(&env.owner.pubkey());
    let fake = Pubkey::new_unique();
    let acc = env.svm.get_account(&vault).unwrap();
    env.svm.set_account(fake, acc).unwrap();
    let payer = env.stranger.insecure_clone();
    for (name, mut ix, signer) in every_vault_ix(&env) {
        let i = vault_index(&ix, &vault);
        ix.accounts[i].pubkey = fake;
        let signers: Vec<&Keypair> = signer.iter().collect();
        let r = env.send_by(ix, &payer, &signers).map(|_| ());
        assert!(r.as_ref().is_err_and(|e| e.contains("ConstraintSeeds")), "{name}: {r:?}");
    }
}

#[test]
fn every_instruction_rejects_a_vault_with_a_wrong_discriminator() {
    let mut env = Env::funded(SOL);
    let vault = vault_pda(&env.owner.pubkey());
    let payer = env.stranger.insecure_clone();
    for (name, ix, signer) in every_vault_ix(&env) {
        let r = env.on_fork(|e| {
            let mut acc = e.svm.get_account(&vault).unwrap();
            acc.data[0] ^= 0xff;
            e.svm.set_account(vault, acc).unwrap();
            let signers: Vec<&Keypair> = signer.iter().collect();
            e.send_by(ix, &payer, &signers)
        });
        assert!(r.as_ref().is_err_and(|e| e.contains("AccountDiscriminatorMismatch")), "{name}: {r:?}");
    }
}

#[test]
fn every_instruction_rejects_a_read_only_vault() {
    let mut env = Env::funded(SOL);
    let vault = vault_pda(&env.owner.pubkey());
    let payer = env.stranger.insecure_clone();
    for (name, mut ix, signer) in every_vault_ix(&env) {
        let i = vault_index(&ix, &vault);
        ix.accounts[i].is_writable = false;
        let signers: Vec<&Keypair> = signer.iter().collect();
        let r = env.send_by(ix, &payer, &signers).map(|_| ());
        assert!(r.as_ref().is_err_and(|e| e.contains("ConstraintMut")), "{name}: {r:?}");
    }
}

#[test]
fn every_signed_instruction_rejects_a_missing_signature() {
    // The authority's key is in the account list but did not sign; a stranger pays.
    let mut env = Env::funded(SOL);
    let payer = env.stranger.insecure_clone();
    let mut list = every_vault_ix(&env);
    list.push(("initialize", env.init_ix(env.heirs(5_000, 5_000), 60, 0), Some(env.owner.insecure_clone())));
    for (name, mut ix, signer) in list {
        let Some(signer) = signer else { continue };
        for m in ix.accounts.iter_mut().filter(|m| m.pubkey == signer.pubkey()) {
            m.is_signer = false;
        }
        let r = env.send_by(ix, &payer, &[]).map(|_| ());
        assert!(r.as_ref().is_err_and(|e| e.contains("AccountNotSigner")), "{name}: {r:?}");
    }
}

#[test]
fn every_signed_instruction_rejects_the_wrong_signer() {
    // A stranger signs in the authority's slot (vault account unchanged).
    let mut env = Env::funded(SOL);
    env.advance(INTERVAL + GRACE);
    let s = env.stranger.insecure_clone();
    let expected = [
        ("deposit", "ConstraintSeeds"),
        ("withdraw", "ConstraintSeeds"),
        ("heartbeat", "NotHeartbeatAuthority"),
        ("update_config", "ConstraintSeeds"),
        ("set_guide_hash", "ConstraintSeeds"),
        ("cancel", "ConstraintSeeds"),
        ("guardian_pause", "NotGuardian"),
        ("claim", "NotHeir"),
    ];
    let mut checked = 0;
    for (name, mut ix, signer) in every_vault_ix(&env) {
        let Some(signer) = signer else { continue };
        for m in ix.accounts.iter_mut().filter(|m| m.pubkey == signer.pubkey()) {
            m.pubkey = s.pubkey();
        }
        if name == "claim" {
            ix.accounts[1].pubkey = s.pubkey(); // recipient: the stranger too
        }
        let want = expected.iter().find(|(n, _)| *n == name).unwrap().1;
        let r = env.send_by(ix, &s, &[]).map(|_| ());
        assert!(r.as_ref().is_err_and(|e| e.contains(want)), "{name}: {r:?}");
        checked += 1;
    }
    assert_eq!(checked, expected.len());
}

#[test]
fn system_program_slot_rejects_another_program() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let fake_program = Pubkey::new_unique();
    let mut ix = env.init_ix(env.heirs(5_000, 5_000), 60, 0);
    ix.accounts[2].pubkey = fake_program;
    expect_err(env.send(ix, &owner), "InvalidProgramId");
    let ix = env.init_ix(env.heirs(5_000, 5_000), 60, 0);
    env.send(ix, &owner).unwrap();
    let mut ix = env.deposit_ix(&owner.pubkey(), 1);
    ix.accounts[2].pubkey = fake_program;
    expect_err(env.send(ix, &owner), "InvalidProgramId");
}

#[test]
fn unknown_instruction_and_short_data_are_rejected() {
    let mut env = Env::funded(SOL);
    let owner = env.owner.insecure_clone();
    let mut ix = env.heartbeat_ix(&owner.pubkey());
    ix.data = vec![0xde, 0xad, 0xbe, 0xef, 0, 0, 0, 0];
    expect_err(env.send(ix, &owner), "InstructionFallbackNotFound");
    let mut ix = env.withdraw_ix(&owner.pubkey(), 1);
    ix.data.truncate(10); // discriminator + 2 of 8 amount bytes
    expect_err(env.send(ix, &owner), "InstructionDidNotDeserialize");
}

// ---------- compute units ----------

#[test]
fn compute_units_per_instruction_stay_within_budget() {
    // Worst case shapes: five heirs, four claims, a sweep over four claimed heirs.
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let relay = env.relay.insecure_clone();
    let g = env.guardian.insecure_clone();
    let payer = env.stranger.insecure_clone();
    let hs: Vec<Keypair> = (0..5).map(|_| Keypair::new()).collect();
    let heirs: Vec<Heir> = hs.iter().map(|k| Heir { key: k.pubkey(), share_bps: 2_000 }).collect();
    let mut cu: Vec<(&str, u64)> = vec![];
    let mut run = |env: &mut Env, name: &'static str, ix: Instruction, signers: &[&Keypair]| {
        let used = env.send_by(ix, &payer, signers).unwrap_or_else(|e| panic!("{name}: {e}"));
        cu.push((name, used));
    };
    let ix = env.init_ix(heirs.clone(), INTERVAL, GRACE);
    run(&mut env, "initialize (5 heirs)", ix, &[&owner]);
    let ix = env.deposit_ix(&owner.pubkey(), 2 * SOL);
    run(&mut env, "deposit", ix, &[&owner]);
    let ix = env.heartbeat_ix(&relay.pubkey());
    run(&mut env, "heartbeat (relay)", ix, &[&relay]);
    let ix = env.withdraw_ix(&owner.pubkey(), SOL / 2);
    run(&mut env, "withdraw", ix, &[&owner]);
    let ix = Instruction::new_with_bytes(
        pid(),
        &heirloom::instruction::UpdateConfig {
            heirs: Some(heirs.clone()),
            checkin_interval_secs: Some(INTERVAL),
            grace_period_secs: Some(GRACE),
            guardian: Some(Some(g.pubkey())),
            heartbeat_authority: Some(relay.pubkey()),
        }
        .data(),
        env.owner_metas(&owner.pubkey(), vault_pda(&owner.pubkey())),
    );
    run(&mut env, "update_config (all fields)", ix, &[&owner]);
    let ix = env.guide_ix(&owner.pubkey());
    run(&mut env, "set_guide_hash", ix, &[&owner]);
    let ix = env.pause_ix(&g.pubkey(), 60);
    run(&mut env, "guardian_pause", ix, &[&g]);
    env.advance(INTERVAL + GRACE + 60);
    for (n, h) in hs[..4].iter().enumerate() {
        let ix = env.claim_ix(&h.pubkey());
        let ix = Instruction { accounts: { let mut a = ix.accounts; a[1].pubkey = payer.pubkey(); a }, ..ix };
        run(&mut env, if n == 0 { "claim (first)" } else { "claim" }, ix, &[h]);
    }
    env.advance(YEAR);
    let claimed: Vec<Pubkey> = hs[..4].iter().map(|k| k.pubkey()).collect();
    for k in &claimed {
        env.svm.airdrop(k, SOL).unwrap();
    }
    let ix = env.sweep_ix(&claimed);
    run(&mut env, "sweep_unclaimed (4 heirs)", ix, &[]);
    let ix = env.close_ix(&owner.pubkey());
    run(&mut env, "close_settled", ix, &[]);

    // A last claim (settling) on a second vault, and cancel.
    let mut env2 = Env::funded(SOL);
    let (a, b, o2) = (env2.heir_a.insecure_clone(), env2.heir_b.insecure_clone(), env2.owner.insecure_clone());
    let ix = env2.cancel_ix(&o2.pubkey());
    let used = env2.on_fork(|e| e.send_by(ix, &o2, &[]).unwrap());
    cu.push(("cancel", used));
    env2.advance(INTERVAL + GRACE);
    let ix = env2.claim_ix(&a.pubkey());
    env2.send(ix, &a).unwrap();
    let ix = env2.claim_ix(&b.pubkey());
    cu.push(("claim (last, settles)", env2.send_by(ix, &b, &[]).unwrap()));

    let mut max = 0;
    for (name, used) in &cu {
        eprintln!("CU {name:<28} {used:>6}");
        max = max.max(*used);
    }
    // Default budget is 200_000 per instruction. Measured max is about 10_300
    // (sweep over four heirs); 15_000 catches regressions early.
    assert!(max < 15_000, "an instruction used {max} CU");
}

#[test]
fn vault_pda_cannot_be_an_heir() {
    // A PDA cannot sign, so that share could never be claimed (finding L-2).
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let vault = vault_pda(&owner.pubkey());
    let heirs = vec![
        Heir { key: env.heir_a.pubkey(), share_bps: 5_000 },
        Heir { key: vault, share_bps: 5_000 },
    ];
    let ix = env.init_ix(heirs.clone(), INTERVAL, GRACE);
    expect_err(env.send(ix, &owner), "InvalidHeir");
    let ix = env.init_ix(env.heirs(5_000, 5_000), INTERVAL, GRACE);
    env.send(ix, &owner).unwrap();
    let ix = env.update_ix(&owner.pubkey(), Some(heirs), None);
    expect_err(env.send(ix, &owner), "InvalidHeir");
}

#[test]
fn heir_keys_that_can_never_sign_are_rejected() {
    // Audit Info-5: an off-curve key (any PDA) has no private key, so that
    // heir could never claim. Rejected up front in initialize and update_config.
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let pda = Pubkey::find_program_address(&[b"not-a-wallet"], &system_program::ID).0;
    let heirs = vec![Heir { key: env.heir_a.pubkey(), share_bps: 5_000 }, Heir { key: pda, share_bps: 5_000 }];
    let ix = env.init_ix(heirs.clone(), INTERVAL, GRACE);
    expect_err(env.send(ix, &owner), "InvalidHeir");
    let ix = env.init_ix(env.heirs(5_000, 5_000), INTERVAL, GRACE);
    env.send(ix, &owner).unwrap();
    let ix = env.update_ix(&owner.pubkey(), Some(heirs), None);
    expect_err(env.send(ix, &owner), "InvalidHeir");
}
