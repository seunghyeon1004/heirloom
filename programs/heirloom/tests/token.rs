//! LiteSVM tests for USDC next to SOL: deposit, withdraw, claim, sweep and close of the
//! token vault, how a token claim ends owner powers for SOL too, and the attack paths.
//! The mint is written at the allowlisted devnet USDC address with a test authority.
use {
    anchor_lang::{
        prelude::{Clock, Pubkey},
        solana_program::{instruction::Instruction, program_option::COption, program_pack::Pack, system_program},
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    anchor_spl::{
        associated_token::{self, get_associated_token_address},
        token::spl_token::{
            self,
            state::{Account as SplAccount, AccountState, Mint as SplMint},
        },
    },
    heirloom::{state::Heir, TokenVault, Vault, VaultStatus, TVAULT_SEED, USDC_MINT, VAULT_SEED},
    litesvm::LiteSVM,
    solana_account::Account,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

const SOL: u64 = 1_000_000_000;
const USDC: u64 = 1_000_000;
const INTERVAL: i64 = 90;
const GRACE: i64 = 30;
const WINDOW: i64 = heirloom::CLAIM_WINDOW_SECS;

fn pid() -> Pubkey {
    heirloom::id()
}
fn vault_pda(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[VAULT_SEED, owner.as_ref()], &pid()).0
}
fn tvault_pda(vault: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[TVAULT_SEED, vault.as_ref(), mint.as_ref()], &pid()).0
}
fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    get_associated_token_address(owner, mint)
}

struct Env {
    svm: LiteSVM,
    owner: Keypair,
    heir_a: Keypair,
    heir_b: Keypair,
    guardian: Keypair,
    stranger: Keypair,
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
            stranger: Keypair::new(),
        };
        let mut env = env;
        for k in [env.owner.pubkey(), env.heir_a.pubkey(), env.heir_b.pubkey(), env.guardian.pubkey(), env.stranger.pubkey()] {
            env.svm.airdrop(&k, 10 * SOL).unwrap();
        }
        env.write_mint(&USDC_MINT);
        env.set_time(1_700_000_000);
        env
    }

    fn write_mint(&mut self, at: &Pubkey) {
        let mut data = vec![0u8; SplMint::LEN];
        SplMint::pack(
            SplMint {
                mint_authority: COption::Some(Pubkey::new_unique()),
                supply: 1_000_000 * USDC,
                decimals: 6,
                is_initialized: true,
                freeze_authority: COption::Some(Pubkey::new_unique()),
            },
            &mut data,
        )
        .unwrap();
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(*at, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 })
            .unwrap();
    }

    /// Write a token account directly (as if created and funded earlier).
    fn write_token(&mut self, at: Pubkey, mint: &Pubkey, owner: &Pubkey, amount: u64, frozen: bool) {
        let mut data = vec![0u8; SplAccount::LEN];
        SplAccount::pack(
            SplAccount {
                mint: *mint,
                owner: *owner,
                amount,
                delegate: COption::None,
                state: if frozen { AccountState::Frozen } else { AccountState::Initialized },
                is_native: COption::None,
                delegated_amount: 0,
                close_authority: COption::None,
            },
            &mut data,
        )
        .unwrap();
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(at, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 })
            .unwrap();
    }

    /// Give `owner` an ATA with `amount` USDC.
    fn fund_usdc(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let a = ata(owner, &USDC_MINT);
        self.write_token(a, &USDC_MINT, owner, amount, false);
        a
    }

    fn token_balance(&self, k: &Pubkey) -> u64 {
        self.svm
            .get_account(k)
            .filter(|a| a.owner == spl_token::ID && a.data.len() == SplAccount::LEN)
            .map(|a| SplAccount::unpack(&a.data).unwrap().amount)
            .unwrap_or(0)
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

    fn send_many(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), String> {
        self.svm.expire_blockhash();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(ixs, Some(&signers[0].pubkey()), &bh);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).unwrap();
        self.svm
            .send_transaction(tx)
            .map(|_| ())
            .map_err(|e| format!("{:?} {}", e.err, e.meta.logs.join("\n")))
    }
    fn send(&mut self, ix: Instruction, signer: &Keypair) -> Result<(), String> {
        self.send_many(&[ix], &[signer])
    }

    fn vault_key(&self) -> Pubkey {
        vault_pda(&self.owner.pubkey())
    }
    fn vault(&self) -> Vault {
        let acc = self.svm.get_account(&self.vault_key()).unwrap();
        Vault::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }
    fn tvault(&self) -> Option<TokenVault> {
        let acc = self.svm.get_account(&tvault_pda(&self.vault_key(), &USDC_MINT))?;
        if acc.data.is_empty() {
            return None;
        }
        Some(TokenVault::try_deserialize(&mut acc.data.as_slice()).unwrap())
    }
    fn vault_ata(&self) -> Pubkey {
        ata(&self.vault_key(), &USDC_MINT)
    }
    fn lamports(&self, k: &Pubkey) -> u64 {
        self.svm.get_account(k).map(|a| a.lamports).unwrap_or(0)
    }
    fn sol_withdrawable(&self) -> u64 {
        let acc = self.svm.get_account(&self.vault_key()).unwrap();
        acc.lamports - self.svm.minimum_balance_for_rent_exemption(acc.data.len())
    }

    // ---------- instruction builders ----------

    fn init_vault(&mut self, sol: u64) {
        let owner = self.owner.pubkey();
        let init = Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Initialize {
                heirs: vec![
                    Heir { key: self.heir_a.pubkey(), share_bps: 6000 },
                    Heir { key: self.heir_b.pubkey(), share_bps: 4000 },
                ],
                checkin_interval_secs: INTERVAL,
                grace_period_secs: GRACE,
                guardian: Some(self.guardian.pubkey()),
                heartbeat_authority: None,
            }
            .data(),
            heirloom::accounts::Initialize { owner, vault: self.vault_key(), system_program: system_program::ID }
                .to_account_metas(None),
        );
        let dep = Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Deposit { amount: sol }.data(),
            heirloom::accounts::Deposit { owner, vault: self.vault_key(), system_program: system_program::ID }
                .to_account_metas(None),
        );
        let o = self.owner.insecure_clone();
        self.send_many(&[init, dep], &[&o]).unwrap();
    }

    fn token_deposit_ix(&self, signer: &Pubkey, mint: &Pubkey, from: &Pubkey, amount: u64) -> Instruction {
        let vault = vault_pda(signer);
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::TokenDeposit { amount }.data(),
            heirloom::accounts::TokenDeposit {
                owner: *signer,
                vault,
                mint: *mint,
                token_vault: tvault_pda(&vault, mint),
                vault_token: ata(&vault, mint),
                owner_token: *from,
                token_program: spl_token::ID,
                associated_token_program: associated_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn token_withdraw_ix(&self, signer: &Pubkey, to: &Pubkey, amount: u64) -> Instruction {
        let vault = self.vault_key();
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::TokenWithdraw { amount }.data(),
            heirloom::accounts::TokenWithdraw {
                owner: *signer,
                vault,
                mint: USDC_MINT,
                token_vault: tvault_pda(&vault, &USDC_MINT),
                vault_token: self.vault_ata(),
                owner_token: *to,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        )
    }

    fn token_claim_ix(&self, heir: &Pubkey, recipient: &Pubkey) -> Instruction {
        let vault = self.vault_key();
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::TokenClaim {}.data(),
            heirloom::accounts::TokenClaim {
                heir: *heir,
                payer: *heir,
                vault,
                mint: USDC_MINT,
                token_vault: tvault_pda(&vault, &USDC_MINT),
                vault_token: self.vault_ata(),
                recipient_token: *recipient,
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn token_sweep_ix(&self, payees: &[Pubkey]) -> Instruction {
        let vault = self.vault_key();
        let mut metas = heirloom::accounts::TokenSweepUnclaimed {
            vault,
            mint: USDC_MINT,
            token_vault: tvault_pda(&vault, &USDC_MINT),
            vault_token: self.vault_ata(),
            token_program: spl_token::ID,
        }
        .to_account_metas(None);
        metas.extend(payees.iter().map(|k| anchor_lang::prelude::AccountMeta::new(*k, false)));
        Instruction::new_with_bytes(pid(), &heirloom::instruction::TokenSweepUnclaimed {}.data(), metas)
    }

    fn close_token_ix(&self, caller: &Pubkey) -> Instruction {
        let vault = self.vault_key();
        let owner = self.owner.pubkey();
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::CloseTokenVault {}.data(),
            heirloom::accounts::CloseTokenVault {
                caller: *caller,
                vault,
                owner,
                mint: USDC_MINT,
                token_vault: tvault_pda(&vault, &USDC_MINT),
                vault_token: self.vault_ata(),
                owner_token: ata(&owner, &USDC_MINT),
                token_program: spl_token::ID,
                associated_token_program: associated_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn sol_claim_ix(&self, heir: &Pubkey) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Claim {}.data(),
            heirloom::accounts::Claim { heir: *heir, recipient: *heir, vault: self.vault_key() }.to_account_metas(None),
        )
    }

    fn sol_sweep_ix(&self, claimed: &[Pubkey]) -> Instruction {
        let mut metas = heirloom::accounts::SweepUnclaimed { vault: self.vault_key() }.to_account_metas(None);
        metas.extend(claimed.iter().map(|k| anchor_lang::prelude::AccountMeta::new(*k, false)));
        Instruction::new_with_bytes(pid(), &heirloom::instruction::SweepUnclaimed {}.data(), metas)
    }

    fn cancel_ix(&self) -> Instruction {
        let vault = self.vault_key();
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Cancel {}.data(),
            heirloom::accounts::Cancel {
                owner: self.owner.pubkey(),
                vault,
                token_vault: tvault_pda(&vault, &USDC_MINT),
                vault_token: self.vault_ata(),
            }
                .to_account_metas(None),
        )
    }

    fn close_settled_ix(&self) -> Instruction {
        let vault = self.vault_key();
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::CloseSettled {}.data(),
            heirloom::accounts::CloseSettled {
                vault,
                owner: self.owner.pubkey(),
                token_vault: tvault_pda(&vault, &USDC_MINT),
                vault_token: self.vault_ata(),
            }
            .to_account_metas(None),
        )
    }

    fn owner_ix(&self, data: Vec<u8>) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &data,
            heirloom::accounts::OwnerAction { owner: self.owner.pubkey(), vault: self.vault_key() }.to_account_metas(None),
        )
    }

    /// SOL vault with 1 SOL, 101 USDC deposited from the owner's ATA (which keeps 9 USDC).
    fn with_tokens() -> Env {
        let mut env = Env::new();
        env.init_vault(SOL);
        let o = env.owner.pubkey();
        let from = env.fund_usdc(&o, 110 * USDC);
        let owner = env.owner.insecure_clone();
        env.send(env.token_deposit_ix(&o, &USDC_MINT, &from, 101 * USDC), &owner).unwrap();
        env
    }

    fn unlock(&mut self) {
        let v = self.vault();
        self.set_time(v.last_heartbeat + INTERVAL + GRACE);
    }

    fn heir_atas(&mut self) -> (Pubkey, Pubkey) {
        let (a, b) = (self.heir_a.pubkey(), self.heir_b.pubkey());
        (self.fund_usdc(&a, 0), self.fund_usdc(&b, 0))
    }
}

fn err_has(r: Result<(), String>, what: &str) {
    let e = r.expect_err("expected failure");
    assert!(e.contains(what), "expected {what}, got: {e}");
}

#[test]
fn deposit_creates_the_token_vault_and_counts_as_a_check_in() {
    let mut env = Env::new();
    env.init_vault(SOL);
    env.advance(50);
    let o = env.owner.pubkey();
    let from = env.fund_usdc(&o, 10 * USDC);
    let owner = env.owner.insecure_clone();
    env.send(env.token_deposit_ix(&o, &USDC_MINT, &from, 4 * USDC), &owner).unwrap();
    env.send(env.token_deposit_ix(&o, &USDC_MINT, &from, USDC), &owner).unwrap();
    let tv = env.tvault().unwrap();
    assert_eq!((tv.vault, tv.mint, tv.status, tv.claimed_bitmap), (env.vault_key(), USDC_MINT, VaultStatus::Active, 0));
    assert_eq!(env.token_balance(&env.vault_ata()), 5 * USDC);
    assert_eq!(env.token_balance(&from), 5 * USDC);
    assert_eq!(env.vault().last_heartbeat, env.now());
    // The vault's ATA belongs to the vault PDA.
    let raw = env.svm.get_account(&env.vault_ata()).unwrap();
    assert_eq!(SplAccount::unpack(&raw.data).unwrap().owner, env.vault_key());
    err_has(env.send(env.token_deposit_ix(&o, &USDC_MINT, &from, 0), &owner), "ZeroAmount");
}

#[test]
fn only_the_allowlisted_mint_and_classic_token_program() {
    let mut env = Env::new();
    env.init_vault(SOL);
    let other = Pubkey::new_unique();
    env.write_mint(&other);
    let o = env.owner.pubkey();
    let from = ata(&o, &other);
    env.write_token(from, &other, &o, 10 * USDC, false);
    let owner = env.owner.insecure_clone();
    err_has(env.send(env.token_deposit_ix(&o, &other, &from, USDC), &owner), "MintNotAllowed");

    let from = env.fund_usdc(&o, 10 * USDC);
    let mut ix = env.token_deposit_ix(&o, &USDC_MINT, &from, USDC);
    // Swap the token program for Token-2022: refused.
    for m in ix.accounts.iter_mut() {
        if m.pubkey == spl_token::ID {
            m.pubkey = anchor_spl::token_2022::ID;
        }
    }
    assert!(env.send(ix, &owner).is_err());
}

#[test]
fn strangers_cannot_deposit_into_or_withdraw_from_the_owners_token_vault() {
    let mut env = Env::with_tokens();
    let s = env.stranger.pubkey();
    let stranger = env.stranger.insecure_clone();
    let s_ata = env.fund_usdc(&s, 5 * USDC);
    // A stranger signing as owner of someone else's vault: seeds/has_one refuse.
    let mut ix = env.token_withdraw_ix(&s, &s_ata, USDC);
    ix.accounts[1].pubkey = env.vault_key();
    assert!(env.send(ix, &stranger).is_err());
    let o = env.owner.pubkey();
    let owner = env.owner.insecure_clone();
    // Owner withdrawing to a token account the owner does not own: refused.
    err_has(env.send(env.token_withdraw_ix(&o, &s_ata, USDC), &owner), "ConstraintTokenOwner");
    err_has(env.send(env.token_withdraw_ix(&o, &ata(&o, &USDC_MINT), 102 * USDC), &owner), "InsufficientFunds");
    env.advance(40);
    env.send(env.token_withdraw_ix(&o, &ata(&o, &USDC_MINT), 2 * USDC), &owner).unwrap();
    assert_eq!(env.token_balance(&env.vault_ata()), 99 * USDC);
    assert_eq!(env.vault().last_heartbeat, env.now(), "withdraw is a check-in");
}

#[test]
fn no_token_claim_before_the_unlock() {
    let mut env = Env::with_tokens();
    let (a_ata, _) = env.heir_atas();
    let a = env.heir_a.insecure_clone();
    let v = env.vault();
    env.set_time(v.last_heartbeat + INTERVAL + GRACE - 1);
    err_has(env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a), "StillLocked");
    env.advance(1);
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
}

#[test]
fn a_token_first_claim_freezes_sol_exactly_like_a_sol_first_claim() {
    // Reference: SOL claimed first.
    let mut r = Env::with_tokens();
    r.unlock();
    let ra = r.heir_a.insecure_clone();
    let ra0 = r.lamports(&ra.pubkey());
    r.send(r.sol_claim_ix(&ra.pubkey()), &ra).unwrap();
    let ref_a = r.lamports(&ra.pubkey()) + 5000 - ra0;

    // Tokens claimed first by heir B, then SOL by A and B.
    let mut env = Env::with_tokens();
    let (_, b_ata) = env.heir_atas();
    env.unlock();
    let sol_before = env.sol_withdrawable();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    env.send(env.token_claim_ix(&b.pubkey(), &b_ata), &b).unwrap();
    let v = env.vault();
    assert_eq!(v.status, VaultStatus::Claiming, "a token claim ends the owner's control of SOL too");
    assert_eq!(v.claim_snapshot, sol_before, "SOL snapshot taken at the token-first claim");
    assert_eq!(v.paused_until, env.now(), "first-claim time recorded");
    assert_eq!(v.claimed_bitmap, 0, "no SOL claimed yet");

    let a0 = env.lamports(&a.pubkey());
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    assert_eq!(env.lamports(&a.pubkey()) + 5000 - a0, ref_a);
    assert_eq!(ref_a, 600_000_000);
    let b0 = env.lamports(&b.pubkey());
    env.send(env.sol_claim_ix(&b.pubkey()), &b).unwrap();
    assert_eq!(env.lamports(&b.pubkey()) + 5000 - b0, 400_000_000);
    assert_eq!(env.vault().status, VaultStatus::Settled);
    // SOL settled, tokens not: the token vault still pays heir A.
    let a_ata = env.fund_usdc(&a.pubkey(), 0);
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    assert_eq!(env.tvault().unwrap().status, VaultStatus::Settled);
}

#[test]
fn after_a_token_claim_every_owner_and_guardian_power_is_gone() {
    let mut env = Env::with_tokens();
    let (a_ata, _) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    let o = env.owner.pubkey();
    let owner = env.owner.insecure_clone();
    let from = ata(&o, &USDC_MINT);
    err_has(env.send(env.token_deposit_ix(&o, &USDC_MINT, &from, USDC), &owner), "VaultNotActive");
    err_has(env.send(env.token_withdraw_ix(&o, &from, USDC), &owner), "VaultNotActive");
    err_has(env.send(env.close_token_ix(&o), &owner), "TokenVaultNotSettled");
    err_has(env.send(env.owner_ix(heirloom::instruction::Withdraw { amount: 1 }.data()), &owner), "VaultNotActive");
    err_has(env.send(env.cancel_ix(), &owner), "VaultNotActive");
    let hb = Instruction::new_with_bytes(
        pid(),
        &heirloom::instruction::Heartbeat {}.data(),
        heirloom::accounts::CheckIn { signer: o, vault: env.vault_key() }.to_account_metas(None),
    );
    err_has(env.send(hb, &owner), "VaultNotActive");
    let g = env.guardian.insecure_clone();
    let pause = Instruction::new_with_bytes(
        pid(),
        &heirloom::instruction::GuardianPause { pause_secs: 60 }.data(),
        heirloom::accounts::GuardianPause { guardian: g.pubkey(), vault: env.vault_key() }.to_account_metas(None),
    );
    err_has(env.send(pause, &g), "VaultNotActive");
}

#[test]
fn token_shares_split_60_40_and_the_last_heir_gets_dust_and_late_tokens() {
    let mut env = Env::with_tokens(); // 101 USDC: 60.6 / 40.4
    let (a_ata, b_ata) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    // An odd amount: 101_000_001 base units.
    let va = env.vault_ata();
    env.write_token(va, &USDC_MINT, &env.vault_key(), 101 * USDC + 1, false);
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    assert_eq!(env.token_balance(&a_ata), (101 * USDC + 1) * 6000 / 10_000);
    err_has(env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a), "AlreadyClaimed");
    // Tokens sent after the snapshot go to the last heir.
    let left = env.token_balance(&va);
    env.write_token(va, &USDC_MINT, &env.vault_key(), left + 7 * USDC, false);
    env.send(env.token_claim_ix(&b.pubkey(), &b_ata), &b).unwrap();
    assert_eq!(env.token_balance(&b_ata), left + 7 * USDC);
    assert_eq!(env.token_balance(&va), 0);
    let tv = env.tvault().unwrap();
    assert_eq!((tv.status, tv.claimed_bitmap, tv.claim_snapshot), (VaultStatus::Settled, 0b11, 101 * USDC + 1));
    assert_eq!(tv.claimed_total, 108 * USDC + 1);
    err_has(env.send(env.token_claim_ix(&b.pubkey(), &b_ata), &b), "VaultSettled");
}

#[test]
fn token_claim_recipient_rules() {
    let mut env = Env::with_tokens();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let s = env.stranger.insecure_clone();
    let s_ata = env.fund_usdc(&s.pubkey(), 0);
    err_has(env.send(env.token_claim_ix(&s.pubkey(), &s_ata), &s), "NotHeir");
    // Anchor already refuses the same writable account twice; the explicit check backs it up.
    err_has(env.send(env.token_claim_ix(&a.pubkey(), &env.vault_ata()), &a), "ConstraintDuplicateMutableAccount");
    // A token account of another mint: refused.
    let other = Pubkey::new_unique();
    env.write_mint(&other);
    let wrong = Pubkey::new_unique();
    env.write_token(wrong, &other, &a.pubkey(), 0, false);
    err_has(env.send(env.token_claim_ix(&a.pubkey(), &wrong), &a), "ConstraintTokenMint");
    // The heir signs for a recipient: the heir's own ATA is frozen, so it names another account.
    let a_ata = ata(&a.pubkey(), &USDC_MINT);
    env.write_token(a_ata, &USDC_MINT, &a.pubkey(), 0, true);
    assert!(env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).is_err(), "frozen recipient");
    assert_eq!(env.vault().status, VaultStatus::Active, "the failed claim changed nothing");
    let other_acc = Pubkey::new_unique();
    env.write_token(other_acc, &USDC_MINT, &s.pubkey(), 0, false);
    env.send(env.token_claim_ix(&a.pubkey(), &other_acc), &a).unwrap();
    assert_eq!(env.token_balance(&other_acc), 101 * USDC * 6 / 10);
    // The heir must sign: someone else (here paying the fees and rent) cannot claim for the heir.
    let mut ix = env.token_claim_ix(&env.heir_b.pubkey(), &s_ata);
    ix.accounts[0].is_signer = false;
    ix.accounts[1].pubkey = s.pubkey();
    err_has(env.send(ix, &s), "AccountNotSigner");
}

#[test]
fn cancel_and_close_settled_refuse_while_the_token_vault_exists() {
    let mut env = Env::with_tokens();
    let owner = env.owner.insecure_clone();
    let o = owner.pubkey();
    err_has(env.send(env.cancel_ix(), &owner), "TokenVaultOpen");
    // A stranger cannot close the owner's active token vault.
    let s = env.stranger.insecure_clone();
    err_has(env.send(env.close_token_ix(&s.pubkey()), &s), "TokenVaultNotSettled");
    // The owner closes it while active: tokens back to the owner, rent back, a check-in.
    env.advance(30);
    let rent_before = env.lamports(&o);
    env.send(env.close_token_ix(&o), &owner).unwrap();
    assert!(env.tvault().is_none());
    assert_eq!(env.lamports(&env.vault_ata()), 0);
    assert_eq!(env.token_balance(&ata(&o, &USDC_MINT)), 110 * USDC);
    assert!(env.lamports(&o) > rent_before, "rent of the token vault and its ATA returned");
    assert_eq!(env.vault().last_heartbeat, env.now());
    env.send(env.cancel_ix(), &owner).unwrap();
}

#[test]
fn a_settled_token_vault_is_closed_by_anyone_then_the_vault_closes() {
    let mut env = Env::with_tokens();
    let (a_ata, b_ata) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    for (h, t) in [(&a, a_ata), (&b, b_ata)] {
        env.send(env.sol_claim_ix(&h.pubkey()), h).unwrap();
        env.send(env.token_claim_ix(&h.pubkey(), &t), h).unwrap();
    }
    assert_eq!(env.vault().status, VaultStatus::Settled);
    let s = env.stranger.insecure_clone();
    err_has(env.send(env.close_settled_ix(), &s), "TokenVaultOpen");
    // Stray tokens after settlement go to the owner; the owner's ATA is created by the caller.
    let va = env.vault_ata();
    env.write_token(va, &USDC_MINT, &env.vault_key(), 3, false);
    let o = env.owner.pubkey();
    let o_ata = ata(&o, &USDC_MINT);
    env.svm.set_account(o_ata, Account::default()).unwrap();
    env.send(env.close_token_ix(&s.pubkey()), &s).unwrap();
    assert_eq!(env.token_balance(&o_ata), 3);
    let before = env.lamports(&o);
    env.send(env.close_settled_ix(), &s).unwrap();
    assert!(env.lamports(&o) > before);
    assert!(env.svm.get_account(&env.vault_key()).map(|a| a.data.is_empty()).unwrap_or(true));
}

#[test]
fn token_sweep_after_the_deadline_pays_the_heirs_who_claimed_tokens() {
    let mut env = Env::with_tokens();
    let (a_ata, _) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    let first = env.vault().paused_until;
    let s = env.stranger.insecure_clone();
    env.set_time(first + WINDOW - 1);
    err_has(env.send(env.token_sweep_ix(&[a_ata]), &s), "ClaimWindowOpen");
    env.set_time(first + WINDOW);
    // Wrong lists: missing, the heir's wallet instead of its ATA, an extra unclaimed heir.
    err_has(env.send(env.token_sweep_ix(&[]), &s), "WrongHeirAccounts");
    err_has(env.send(env.token_sweep_ix(&[a.pubkey()]), &s), "WrongHeirAccounts");
    let b_ata = ata(&env.heir_b.pubkey(), &USDC_MINT);
    err_has(env.send(env.token_sweep_ix(&[a_ata, b_ata]), &s), "WrongHeirAccounts");
    let left = env.token_balance(&env.vault_ata());
    let before = env.token_balance(&a_ata);
    env.send(env.token_sweep_ix(&[a_ata]), &s).unwrap();
    assert_eq!(env.token_balance(&a_ata) - before, left);
    let tv = env.tvault().unwrap();
    assert_eq!((tv.status, tv.claimed_bitmap), (VaultStatus::Settled, 0b11));
    err_has(env.send(env.token_sweep_ix(&[a_ata]), &s), "VaultSettled");
}

#[test]
fn a_fake_token_vault_or_vault_token_account_is_refused() {
    let mut env = Env::with_tokens();
    let (a_ata, _) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    // A token account owned by the vault PDA but not its ATA: refused by the ATA constraint.
    let fake = Pubkey::new_unique();
    env.write_token(fake, &USDC_MINT, &env.vault_key(), 1_000 * USDC, false);
    let mut ix = env.token_claim_ix(&a.pubkey(), &a_ata);
    ix.accounts[5].pubkey = fake;
    assert!(env.send(ix, &a).is_err());
    // A token vault account copied to another address: refused by the seeds.
    let tv = tvault_pda(&env.vault_key(), &USDC_MINT);
    let raw = env.svm.get_account(&tv).unwrap();
    let elsewhere = Pubkey::new_unique();
    env.svm.set_account(elsewhere, raw).unwrap();
    let mut ix = env.token_claim_ix(&a.pubkey(), &a_ata);
    ix.accounts[4].pubkey = elsewhere;
    err_has(env.send(ix, &a), "ConstraintSeeds");
    // cancel/close_settled with some other empty account in place of the token vault PDA.
    let owner = env.owner.insecure_clone();
    let mut ix = env.cancel_ix();
    ix.accounts[2].pubkey = Pubkey::new_unique();
    err_has(env.send(ix, &owner), "ConstraintSeeds");
    // ... or an empty account in place of the vault's ATA, which would hide its balance.
    let mut bare = Env::new();
    bare.init_vault(SOL);
    let va = bare.vault_ata();
    bare.write_token(va, &USDC_MINT, &bare.vault_key(), 1, false);
    let bare_owner = bare.owner.insecure_clone();
    let mut ix = bare.cancel_ix();
    ix.accounts[3].pubkey = Pubkey::new_unique();
    err_has(bare.send(ix, &bare_owner), "ConstraintAddress");
    // close_token_vault with a token vault record forged by another program at the PDA address.
    let o = owner.pubkey();
    let mut raw = env.svm.get_account(&tv).unwrap();
    raw.owner = Pubkey::new_unique();
    env.svm.set_account(tv, raw).unwrap();
    err_has(env.send(env.close_token_ix(&o), &owner), "AccountOwnedByWrongProgram");
}

// ---------- audit regressions: F1 to F4, the SOL twin of F1 (F6), and third-party dust ----------

/// F1: nobody claims tokens. After the deadline the sweep is refused and nothing reaches the
/// owner; the tokens stay claimable by the heirs.
#[test]
fn audit_f1_nobody_claims_tokens_the_sweep_is_refused_and_heirs_can_still_claim() {
    let mut env = Env::with_tokens();
    let (a_ata, _) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    env.set_time(env.vault().paused_until + WINDOW);
    let s = env.stranger.insecure_clone();
    err_has(env.send(env.token_sweep_ix(&[]), &s), "NoClaimsYet");
    err_has(env.send(env.close_token_ix(&s.pubkey()), &s), "TokenVaultNotSettled");
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    assert_eq!(env.token_balance(&a_ata), 101 * USDC * 6 / 10);
    assert_eq!(env.token_balance(&ata(&env.owner.pubkey(), &USDC_MINT)), 9 * USDC, "the owner got nothing");
}

/// F6 (SOL twin of F1, reachable only through a token-first claim): heirs claim only tokens.
/// After the deadline the SOL sweep with no SOL claim is refused; the SOL stays claimable.
#[test]
fn audit_f6_token_only_claims_then_the_sol_sweep_is_refused_and_sol_stays_claimable() {
    let mut env = Env::with_tokens();
    let (a_ata, b_ata) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    env.send(env.token_claim_ix(&b.pubkey(), &b_ata), &b).unwrap();
    env.set_time(env.vault().paused_until + WINDOW);
    let s = env.stranger.insecure_clone();
    err_has(env.send(env.sol_sweep_ix(&[]), &s), "NoClaimsYet");
    assert_ne!(env.vault().status, VaultStatus::Settled);
    let snapshot = env.vault().claim_snapshot;
    let before = env.lamports(&a.pubkey());
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    assert_eq!(env.lamports(&a.pubkey()) + 5000 - before, snapshot * 6000 / 10_000);
}

/// F2: USDC sent straight to the vault's ATA, with no token vault record, is claimable by the
/// heirs: the first token claim creates the record (the heir pays its rent).
#[test]
fn audit_f2_usdc_sent_straight_to_the_vault_ata_is_claimable_by_heirs() {
    let mut env = Env::new();
    env.init_vault(SOL);
    let va = env.vault_ata();
    env.write_token(va, &USDC_MINT, &env.vault_key(), 50 * USDC, false);
    assert!(env.tvault().is_none());
    let (a_ata, b_ata) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    assert_eq!(env.token_balance(&a_ata), 30 * USDC);
    assert_eq!(env.tvault().unwrap().status, VaultStatus::Claiming);
    env.send(env.token_claim_ix(&b.pubkey(), &b_ata), &b).unwrap();
    assert_eq!(env.token_balance(&b_ata), 20 * USDC);
    assert_eq!(env.tvault().unwrap().status, VaultStatus::Settled);
}

/// F2: `cancel` and `close_settled` refuse while the vault's ATA holds USDC, record or not.
#[test]
fn audit_f2_cancel_and_close_settled_refuse_while_the_vault_ata_holds_usdc() {
    let mut env = Env::new();
    env.init_vault(SOL);
    let va = env.vault_ata();
    env.write_token(va, &USDC_MINT, &env.vault_key(), 5 * USDC, false);
    let owner = env.owner.insecure_clone();
    err_has(env.send(env.cancel_ix(), &owner), "TokenBalanceInVault");

    let mut env = Env::new();
    env.init_vault(SOL);
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    env.send(env.sol_claim_ix(&b.pubkey()), &b).unwrap();
    assert_eq!(env.vault().status, VaultStatus::Settled);
    let va = env.vault_ata();
    env.write_token(va, &USDC_MINT, &env.vault_key(), 5 * USDC, false);
    let s = env.stranger.insecure_clone();
    err_has(env.send(env.close_settled_ix(), &s), "TokenBalanceInVault");
    // The heirs still reach it, then everything closes.
    let (a_ata, b_ata) = env.heir_atas();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    env.send(env.token_claim_ix(&b.pubkey(), &b_ata), &b).unwrap();
    assert_eq!(env.token_balance(&a_ata) + env.token_balance(&b_ata), 5 * USDC);
    env.send(env.close_token_ix(&s.pubkey()), &s).unwrap();
    env.send(env.close_settled_ix(), &s).unwrap();
}

/// Dust cannot block `cancel`: the owner drains whatever sits in the ATA and cancels in one
/// transaction, with or without a token vault record.
#[test]
fn audit_dust_cannot_block_cancel_the_owner_drains_and_cancels_in_one_transaction() {
    for with_record in [false, true] {
        let mut env = if with_record { Env::with_tokens() } else {
            let mut e = Env::new();
            e.init_vault(SOL);
            e
        };
        let va = env.vault_ata();
        let held = env.token_balance(&va);
        env.write_token(va, &USDC_MINT, &env.vault_key(), held + 1, false);
        let owner = env.owner.insecure_clone();
        let o = owner.pubkey();
        let o_before = env.token_balance(&ata(&o, &USDC_MINT));
        env.send_many(&[env.close_token_ix(&o), env.cancel_ix()], &[&owner]).unwrap();
        assert!(env.svm.get_account(&env.vault_key()).map(|a| a.data.is_empty()).unwrap_or(true));
        assert_eq!(env.token_balance(&ata(&o, &USDC_MINT)) - o_before, held + 1);
    }
}

/// F3: a claimed payee the sweep cannot pay (frozen ATA) keeps the amount. The token vault does
/// not settle, nobody can close it, and the heir pulls the amount to another account. Tokens
/// that arrived meanwhile go to that last payout, so the ATA is empty when it settles.
#[test]
fn audit_f3_a_frozen_payee_keeps_the_amount_and_pulls_it_later() {
    let mut env = Env::with_tokens();
    let (a_ata, _) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    let paid = env.token_balance(&a_ata);
    env.write_token(a_ata, &USDC_MINT, &a.pubkey(), paid, true);
    env.set_time(env.vault().paused_until + WINDOW);
    let s = env.stranger.insecure_clone();
    let left = env.token_balance(&env.vault_ata());
    env.send(env.token_sweep_ix(&[a_ata]), &s).unwrap();
    assert_eq!(env.token_balance(&env.vault_ata()), left);
    assert_ne!(env.tvault().unwrap().status, VaultStatus::Settled, "a pending payee keeps it open");
    err_has(env.send(env.close_token_ix(&s.pubkey()), &s), "TokenVaultNotSettled");
    err_has(env.send(env.token_sweep_ix(&[a_ata]), &s), "AlreadySwept");
    let va = env.vault_ata();
    env.write_token(va, &USDC_MINT, &env.vault_key(), left + 2, false);
    let other = Pubkey::new_unique();
    env.write_token(other, &USDC_MINT, &a.pubkey(), 0, false);
    env.send(env.token_claim_ix(&a.pubkey(), &other), &a).unwrap();
    assert_eq!(env.token_balance(&other), left + 2);
    assert_eq!(env.token_balance(&env.vault_ata()), 0);
    assert_eq!(env.tvault().unwrap().status, VaultStatus::Settled);
    err_has(env.send(env.token_claim_ix(&a.pubkey(), &other), &a), "VaultSettled");
}

/// F3: a claimed payee with no ATA at all is not skipped into the owner's pocket either.
#[test]
fn audit_f3_a_payee_without_an_ata_keeps_the_amount() {
    let mut env = Env::with_tokens();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let bank = Pubkey::new_unique();
    env.write_token(bank, &USDC_MINT, &a.pubkey(), 0, false);
    env.send(env.token_claim_ix(&a.pubkey(), &bank), &a).unwrap();
    let a_ata = ata(&a.pubkey(), &USDC_MINT);
    assert!(env.svm.get_account(&a_ata).is_none());
    env.set_time(env.vault().paused_until + WINDOW);
    let s = env.stranger.insecure_clone();
    let left = env.token_balance(&env.vault_ata());
    env.send(env.token_sweep_ix(&[a_ata]), &s).unwrap();
    err_has(env.send(env.close_token_ix(&s.pubkey()), &s), "TokenVaultNotSettled");
    let before = env.token_balance(&bank);
    env.send(env.token_claim_ix(&a.pubkey(), &bank), &a).unwrap();
    assert_eq!(env.token_balance(&bank) - before, left);
    assert_eq!(env.token_balance(&ata(&env.owner.pubkey(), &USDC_MINT)), 9 * USDC);
}

/// F4: an empty token vault the owner never closed does not block `close_settled`: anyone closes
/// it once the vault is no longer active. While the vault is active only the owner can.
#[test]
fn audit_f4_anyone_closes_an_empty_token_vault_once_claims_have_started() {
    let mut env = Env::with_tokens();
    let owner = env.owner.insecure_clone();
    let o = owner.pubkey();
    env.send(env.token_withdraw_ix(&o, &ata(&o, &USDC_MINT), 101 * USDC), &owner).unwrap();
    let s = env.stranger.insecure_clone();
    err_has(env.send(env.close_token_ix(&s.pubkey()), &s), "TokenVaultNotSettled");
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    env.send(env.sol_claim_ix(&b.pubkey()), &b).unwrap();
    err_has(env.send(env.close_settled_ix(), &s), "TokenVaultOpen");
    env.send(env.close_token_ix(&s.pubkey()), &s).unwrap();
    env.send(env.close_settled_ix(), &s).unwrap();
}

/// The record cannot be reset while heirs are owed: a partly claimed token vault holds a
/// balance, so nobody can close it and an heir cannot claim twice.
#[test]
fn audit_a_partly_claimed_token_vault_cannot_be_closed_and_reopened() {
    let mut env = Env::with_tokens();
    let (a_ata, _) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    let s = env.stranger.insecure_clone();
    err_has(env.send(env.close_token_ix(&s.pubkey()), &s), "TokenVaultNotSettled");
    err_has(env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a), "AlreadyClaimed");
}

/// The token sweep opens one claim window after the first token claim on the record, not the
/// vault's: tokens that arrive after the vault's deadline give every heir a full window.
#[test]
fn a_late_token_record_gets_its_own_claim_window() {
    let mut env = Env::new();
    env.init_vault(SOL);
    env.unlock();
    let a = env.heir_a.insecure_clone();
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    let vault_deadline = env.vault().paused_until + WINDOW;
    env.set_time(vault_deadline + 10);
    let va = env.vault_ata();
    env.write_token(va, &USDC_MINT, &env.vault_key(), 10 * USDC, false);
    let (a_ata, _) = env.heir_atas();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    let first = env.tvault().unwrap().first_claim_at;
    assert_eq!(first, env.now());
    let s = env.stranger.insecure_clone();
    err_has(env.send(env.token_sweep_ix(&[a_ata]), &s), "ClaimWindowOpen");
    env.set_time(first + WINDOW);
    env.send(env.token_sweep_ix(&[a_ata]), &s).unwrap();
    assert_eq!(env.token_balance(&a_ata), 10 * USDC);
}

/// Pending bookkeeping: the sweep records exactly what it could not pay, per heir.
#[test]
fn the_sweep_records_pending_amounts_per_heir() {
    let mut env = Env::with_tokens();
    let (a_ata, b_ata) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    // Both claim the 60/40 split of 101 USDC, then 50 more arrive and B's ATA gets frozen.
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    let va = env.vault_ata();
    let left = env.token_balance(&va);
    env.write_token(va, &USDC_MINT, &env.vault_key(), left, false);
    let tv = env.tvault().unwrap();
    assert_eq!((tv.swept, tv.pending), (false, [0; 5]));
    env.set_time(tv.first_claim_at + WINDOW);
    let b_has = env.token_balance(&b_ata);
    env.write_token(b_ata, &USDC_MINT, &b.pubkey(), b_has, true);
    let s = env.stranger.insecure_clone();
    // B never claimed: only A is a payee, B forfeits. A is payable, so it settles at once.
    env.send(env.token_sweep_ix(&[a_ata]), &s).unwrap();
    let tv = env.tvault().unwrap();
    assert_eq!((tv.swept, tv.pending, tv.status), (true, [0; 5], VaultStatus::Settled));
    assert_eq!(env.token_balance(&va), 0);
}

#[test]
fn compute_units_for_token_instructions_stay_bounded() {
    let mut env = Env::new();
    env.init_vault(SOL);
    let o = env.owner.pubkey();
    let from = env.fund_usdc(&o, 10 * USDC);
    let owner = env.owner.insecure_clone();
    let cu = |env: &mut Env, name: &str, ix: Instruction, signer: &Keypair| {
        env.svm.expire_blockhash();
        let bh = env.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(&[ix], Some(&signer.pubkey()), &bh);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[signer]).unwrap();
        let meta = env.svm.send_transaction(tx).unwrap();
        println!("{name}: {} CU", meta.compute_units_consumed);
        assert!(meta.compute_units_consumed < 80_000, "{name}");
    };
    let ix = env.token_deposit_ix(&o, &USDC_MINT, &from, 5 * USDC);
    cu(&mut env, "token_deposit (creates token vault and ATA)", ix, &owner);
    let ix = env.token_deposit_ix(&o, &USDC_MINT, &from, USDC);
    cu(&mut env, "token_deposit", ix, &owner);
    let ix = env.token_withdraw_ix(&o, &from, USDC);
    cu(&mut env, "token_withdraw", ix, &owner);
    let (a_ata, _) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let ix = env.token_claim_ix(&a.pubkey(), &a_ata);
    cu(&mut env, "token_claim (first claim)", ix, &a);
    env.set_time(env.vault().paused_until + WINDOW);
    let s = env.stranger.insecure_clone();
    let ix = env.token_sweep_ix(&[a_ata]);
    cu(&mut env, "token_sweep_unclaimed (one payee)", ix, &s);
    let ix = env.close_token_ix(&s.pubkey());
    cu(&mut env, "close_token_vault", ix, &s);
}

#[test]
fn account_layout_sizes() {
    use anchor_lang::Space;
    // Vault: unchanged from the deployed program. TokenVault: new on this branch.
    assert_eq!(8 + Vault::INIT_SPACE, 371);
    assert_eq!(8 + TokenVault::INIT_SPACE, 140);
}

/// F8 (SOL twin of F7): heirs claim only tokens, the vault's deadline passes, then the first
/// SOL claimer tries to sweep at once and take the co-heir's SOL. The SOL window now counts
/// from the first SOL claim, so the co-heir still gets a full window.
#[test]
fn audit_f8_the_sol_window_counts_from_the_first_sol_claim() {
    let mut env = Env::with_tokens();
    let (a_ata, b_ata) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    let b = env.heir_b.insecure_clone();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    env.send(env.token_claim_ix(&b.pubkey(), &b_ata), &b).unwrap();
    let snapshot = env.vault().claim_snapshot;
    env.set_time(env.vault().paused_until + WINDOW + 10);
    let t1 = env.now();
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    let s = env.stranger.insecure_clone();
    err_has(env.send(env.sol_sweep_ix(&[a.pubkey()]), &s), "ClaimWindowOpen");
    env.set_time(t1 + WINDOW - 1);
    err_has(env.send(env.sol_sweep_ix(&[a.pubkey()]), &s), "ClaimWindowOpen");
    // B still gets exactly its 40% of the snapshot, a year and more after the token claims.
    let before = env.lamports(&b.pubkey());
    env.send(env.sol_claim_ix(&b.pubkey()), &b).unwrap();
    assert_eq!(env.lamports(&b.pubkey()) + 5000 - before, snapshot * 4 / 10);
}

/// F8, the other heir never shows up: the sweep opens exactly one window after the first SOL
/// claim, and the token window is not moved by that SOL claim.
#[test]
fn audit_f8_the_sweep_opens_one_window_after_the_first_sol_claim_and_tokens_keep_their_own() {
    let mut env = Env::with_tokens();
    let (a_ata, _) = env.heir_atas();
    env.unlock();
    let a = env.heir_a.insecure_clone();
    env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a).unwrap();
    let t0 = env.now();
    env.set_time(t0 + WINDOW - 100);
    let t1 = env.now();
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    assert_eq!(env.vault().paused_until, t1, "the first SOL claim restarts the SOL window");
    let s = env.stranger.insecure_clone();
    // Tokens: one window after the first token claim, not moved by the later SOL claim.
    env.set_time(t0 + WINDOW);
    env.send(env.token_sweep_ix(&[a_ata]), &s).unwrap();
    err_has(env.send(env.sol_sweep_ix(&[a.pubkey()]), &s), "ClaimWindowOpen");
    env.set_time(t1 + WINDOW);
    env.send(env.sol_sweep_ix(&[a.pubkey()]), &s).unwrap();
    assert_eq!(env.vault().status, VaultStatus::Settled);
}

// ======================= auditor A, round 2 =======================

impl Env {
    fn claim_paid_ix(&self, heir: &Pubkey, payer: &Pubkey, recipient: &Pubkey) -> Instruction {
        let mut ix = self.token_claim_ix(heir, recipient);
        ix.accounts[1] = anchor_lang::prelude::AccountMeta::new(*payer, true);
        ix
    }
    fn k(&self, which: u8) -> Keypair {
        match which {
            0 => self.owner.insecure_clone(),
            1 => self.heir_a.insecure_clone(),
            2 => self.heir_b.insecure_clone(),
            _ => self.stranger.insecure_clone(),
        }
    }
}

fn short(r: &Result<(), String>) -> String {
    match r {
        Ok(()) => "ok".into(),
        Err(e) => {
            let code = e.split_whitespace().next().unwrap_or("").to_string();
            let named = e.lines().find(|l| l.contains("Error Code:")).map(|l| l.split("Error Code: ").nth(1).unwrap_or("").split('.').next().unwrap_or("").to_string());
            named.unwrap_or(code)
        }
    }
}

/// M-1: USDC sent straight to the vault ATA (no record). Heirs claim it (stranger pays the
/// record rent), close_settled waits for the record, then everything closes.
#[test]
fn r2_m1_direct_transfer_is_claimable_by_heirs() {
    let mut env = Env::new();
    env.init_vault(SOL);
    let (vault, va) = (env.vault_key(), env.vault_ata());
    env.write_token(va, &USDC_MINT, &vault, 50 * USDC, false);
    env.unlock();
    let (ra, rb) = env.heir_atas();
    let (a, b, s) = (env.k(1), env.k(2), env.k(3));
    let r1 = env.send_many(&[env.claim_paid_ix(&a.pubkey(), &s.pubkey(), &ra)], &[&s, &a]);
    let r2 = env.send(env.token_claim_ix(&b.pubkey(), &rb), &b);
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    env.send(env.sol_claim_ix(&b.pubkey()), &b).unwrap();
    let cs1 = env.send(env.close_settled_ix(), &s);
    let ct = env.send(env.close_token_ix(&s.pubkey()), &s);
    let cs2 = env.send(env.close_settled_ix(), &s);
    println!("R2-M1 claimA(stranger pays) {} claimB {} | A {} B {} | close_settled before close_token {} | close_token {} | close_settled {}",
        short(&r1), short(&r2), env.token_balance(&ra), env.token_balance(&rb), short(&cs1), short(&ct), short(&cs2));
    assert_eq!(env.token_balance(&ra) + env.token_balance(&rb), 50 * USDC);
    assert!(cs2.is_ok());
}

/// M-1 / dust on cancel: a stranger's 1 micro-USDC blocks a bare cancel, but close_token_vault
/// + cancel in one transaction works (record never existed).
#[test]
fn r2_m1_dust_cannot_block_cancel() {
    let mut env = Env::new();
    env.init_vault(SOL);
    let (vault, va) = (env.vault_key(), env.vault_ata());
    env.write_token(va, &USDC_MINT, &vault, 1, false);
    let o = env.k(0);
    let bare = env.send(env.cancel_ix(), &o);
    let both = env.send_many(&[env.close_token_ix(&o.pubkey()), env.cancel_ix()], &[&o]);
    println!("R2-M1b bare cancel {} | close_token+cancel one tx {} | vault gone {}", short(&bare), short(&both), env.lamports(&vault) == 0);
    assert!(bare.is_err() && both.is_ok());
}

/// M-2: a sweep share that cannot be paid stays pending for the heir; nobody can divert it.
#[test]
fn r2_m2_unpaid_sweep_share_stays_pending_for_the_heir() {
    let mut env = Env::with_tokens();
    env.unlock();
    let (a, s) = (env.k(1), env.k(3));
    let other = Pubkey::new_unique();
    env.write_token(other, &USDC_MINT, &a.pubkey(), 0, false);
    env.send(env.token_claim_ix(&a.pubkey(), &other), &a).unwrap();
    env.advance(WINDOW);
    let a_ata = ata(&a.pubkey(), &USDC_MINT);
    let sw = env.send(env.token_sweep_ix(&[a_ata]), &s);
    let pend = env.tvault().unwrap().pending[0];
    let sw2 = env.send(env.token_sweep_ix(&[a_ata]), &s);
    let ct = env.send(env.close_token_ix(&s.pubkey()), &s);
    env.advance(10 * WINDOW);
    let ct10 = env.send(env.close_token_ix(&s.pubkey()), &s);
    env.fund_usdc(&a.pubkey(), 0);
    let c = env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a);
    let again = env.send(env.token_claim_ix(&a.pubkey(), &a_ata), &a);
    let st = env.tvault().unwrap().status;
    println!("R2-M2 sweep {} pending[A]={} | 2nd sweep {} | stranger close {} | close after 10y {} | A claims pending {} -> A ATA {} | again {} | status {:?}",
        short(&sw), pend, short(&sw2), short(&ct), short(&ct10), short(&c), env.token_balance(&a_ata), short(&again), st);
    assert_eq!(env.token_balance(&a_ata), pend);
    assert_eq!(st, VaultStatus::Settled);
}

/// Other auditor: sweeps with no claim of that asset are refused (nothing goes to the owner).
#[test]
fn r2_no_claim_sweeps_are_refused() {
    let mut env = Env::with_tokens();
    env.unlock();
    let (a, s) = (env.k(1), env.k(3));
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    env.advance(3 * WINDOW);
    let ts = env.send(env.token_sweep_ix(&[]), &s);
    let ct = env.send(env.close_token_ix(&s.pubkey()), &s);
    let mut e2 = Env::with_tokens();
    e2.unlock();
    let (ra, _) = e2.heir_atas();
    let a2 = e2.k(1);
    e2.send(e2.token_claim_ix(&a2.pubkey(), &ra), &a2).unwrap();
    e2.advance(3 * WINDOW);
    let ss = e2.send(e2.sol_sweep_ix(&[]), &e2.k(3));
    println!("R2-NC token sweep with no token claim {} | close_token then {} | SOL sweep with no SOL claim {}", short(&ts), short(&ct), short(&ss));
    assert!(ts.is_err() && ct.is_err() && ss.is_err());
}

/// Other auditor: an empty token vault no longer holds up close_settled.
#[test]
fn r2_empty_token_vault_closable_once_not_active() {
    let mut env = Env::with_tokens();
    let o = env.k(0);
    let oata = ata(&o.pubkey(), &USDC_MINT);
    env.send(env.token_withdraw_ix(&o.pubkey(), &oata, 101 * USDC), &o).unwrap();
    env.unlock();
    let (a, b, s) = (env.k(1), env.k(2), env.k(3));
    let early = env.send(env.close_token_ix(&s.pubkey()), &s);
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    env.send(env.sol_claim_ix(&b.pubkey()), &b).unwrap();
    let cs1 = env.send(env.close_settled_ix(), &s);
    let ct = env.send(env.close_token_ix(&s.pubkey()), &s);
    let cs2 = env.send(env.close_settled_ix(), &s);
    println!("R2-EV stranger close while Active {} | close_settled {} | stranger close_token {} | close_settled {}", short(&early), short(&cs1), short(&ct), short(&cs2));
    assert!(early.is_err() && cs2.is_ok());
}

/// F8: tokens claimed at t0, first SOL claim years later; SOL sweep waits a full window from it.
#[test]
fn r2_f8_sol_window_from_first_sol_claim() {
    let mut env = Env::with_tokens();
    env.unlock();
    let (ra, rb) = env.heir_atas();
    let (a, b, s) = (env.k(1), env.k(2), env.k(3));
    env.send(env.token_claim_ix(&a.pubkey(), &ra), &a).unwrap();
    env.send(env.token_claim_ix(&b.pubkey(), &rb), &b).unwrap();
    env.advance(2 * WINDOW);
    env.send(env.sol_claim_ix(&a.pubkey()), &a).unwrap();
    let t1 = env.vault().paused_until;
    let now_sweep = env.send(env.sol_sweep_ix(&[a.pubkey()]), &s);
    env.advance(WINDOW - 1);
    let early = env.send(env.sol_sweep_ix(&[a.pubkey()]), &s);
    let b_sol = env.send(env.sol_claim_ix(&b.pubkey()), &b);
    let t1b = env.vault().paused_until;
    println!("R2-F8 sweep right after first SOL claim {} | at t1+window-1 {} | B still claims SOL {} | window clock moved by 2nd claim {}", short(&now_sweep), short(&early), short(&b_sol), t1 != t1b);
    assert!(now_sweep.is_err() && early.is_err() && b_sol.is_ok() && t1 == t1b);
}

/// Dust after settlement holds up close_settled until heirs re-claim (accepted trade-off); a
/// recreated record also lets heirs claim again, but only the new tokens.
#[test]
fn r2_dust_after_settle_holds_close_settled() {
    let mut env = Env::with_tokens();
    env.unlock();
    let (ra, rb) = env.heir_atas();
    let (a, b, s) = (env.k(1), env.k(2), env.k(3));
    for k in [&a, &b] {
        let r = if k.pubkey() == a.pubkey() { ra } else { rb };
        env.send(env.token_claim_ix(&k.pubkey(), &r), k).unwrap();
        env.send(env.sol_claim_ix(&k.pubkey()), k).unwrap();
    }
    env.send(env.close_token_ix(&s.pubkey()), &s).unwrap();
    let (vault, va) = (env.vault_key(), env.vault_ata());
    env.write_token(va, &USDC_MINT, &vault, 1, false); // stranger recreates ATA + sends 1 micro
    let cs = env.send(env.close_settled_ix(), &s);
    let ct = env.send(env.close_token_ix(&s.pubkey()), &s);
    let (ba, bb) = (env.token_balance(&ra), env.token_balance(&rb));
    let c1 = env.send(env.token_claim_ix(&a.pubkey(), &ra), &a);
    let c2 = env.send(env.token_claim_ix(&b.pubkey(), &rb), &b);
    let ct2 = env.send(env.close_token_ix(&s.pubkey()), &s);
    let cs2 = env.send(env.close_settled_ix(), &s);
    println!("R2-DUST close_settled {} | stranger close_token {} | reclaim A {} (+{}) B {} (+{}) | close_token {} | close_settled {}",
        short(&cs), short(&ct), short(&c1), env.token_balance(&ra) - ba, short(&c2), env.token_balance(&rb) - bb, short(&ct2), short(&cs2));
    assert!(cs.is_err() && ct.is_err() && cs2.is_ok());
}

/// Substitution: another vault's record, a stranger posing as heir with a payer.
#[test]
fn r2_substitution_refused() {
    let mut env = Env::with_tokens();
    env.unlock();
    let (ra, _) = env.heir_atas();
    let s = env.k(3);
    let not_heir = env.send(env.token_claim_ix(&s.pubkey(), &ra), &s);
    // close_token_vault with a token_vault slot that is not this vault's PDA
    let mut ix = env.close_token_ix(&s.pubkey());
    ix.accounts[4] = anchor_lang::prelude::AccountMeta::new(tvault_pda(&Pubkey::new_unique(), &USDC_MINT), false);
    let wrong_tv = env.send(ix, &s);
    // token_claim against a vault_token that is not the vault ATA
    let fake = Pubkey::new_unique();
    let v = env.vault_key();
    env.write_token(fake, &USDC_MINT, &v, 5 * USDC, false);
    let a = env.k(1);
    let mut ix = env.token_claim_ix(&a.pubkey(), &ra);
    ix.accounts[5] = anchor_lang::prelude::AccountMeta::new(fake, false);
    let wrong_ata = env.send(ix, &a);
    println!("R2-SUB stranger as heir {} | foreign token_vault in close {} | non-ATA vault_token in claim {}", short(&not_heir), short(&wrong_tv), short(&wrong_ata));
    assert!(not_heir.is_err() && wrong_tv.is_err() && wrong_ata.is_err());
}
