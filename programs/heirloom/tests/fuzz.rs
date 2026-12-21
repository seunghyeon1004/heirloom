//! Stateful fuzzing: random instruction sequences against the compiled program
//! in LiteSVM, with a small reference model and the invariants from
//! docs/SECURITY_REVIEW.md checked after every single step.
//!
//! Run longer with e.g. `PROPTEST_CASES=20000 cargo test --release --test fuzz`.
//!
//! USDC runs next to SOL: the model also tracks every token account, so token
//! conservation, exact token shares and the parent/token interplay are checked too.
use {
    anchor_lang::{
        prelude::{AccountMeta, Clock, Pubkey},
        solana_program::{instruction::Instruction, program_option::COption, program_pack::Pack, system_instruction, system_program},
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    anchor_spl::{
        associated_token::{self, get_associated_token_address},
        token::spl_token::{
            self,
            state::{Account as SplAccount, AccountState, Mint as SplMint},
        },
    },
    heirloom::{state::Heir, TokenVault, Vault, VaultStatus, USDC_MINT, VAULT_SEED},
    litesvm::LiteSVM,
    proptest::prelude::*,
    solana_account::Account,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    std::sync::atomic::{AtomicU64, Ordering},
};

const SOL: u64 = 1_000_000_000;
const MAX_PAUSE: i64 = heirloom::MAX_PAUSE_SECS;
const T0: i64 = 1_700_000_000;
/// Tokens in the payer's account, the source of stray token transfers.
const PAYER_USDC: u64 = 1_000_000_000_000_000;

fn ata(owner: &Pubkey) -> Pubkey {
    get_associated_token_address(owner, &USDC_MINT)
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

fn rank(s: VaultStatus) -> u8 {
    match s {
        VaultStatus::Active => 0,
        VaultStatus::Claiming => 1,
        VaultStatus::Settled => 2,
    }
}

/// Turn a seed into `n` positive basis-point shares that add up to 10 000,
/// biased towards lopsided splits (a 1 bps heir is the interesting case).
fn shares_from(seed: u64, n: usize) -> Vec<u16> {
    let mut x = seed | 1;
    let mut next = || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    let mut left = 10_000u32 - n as u32; // every heir gets at least 1
    let mut out = vec![1u16; n];
    for (i, s) in out.iter_mut().enumerate() {
        let take = if i == n - 1 {
            left
        } else if next() % 3 == 0 {
            0
        } else {
            (next() % (left as u64 + 1)) as u32
        };
        *s += take as u16;
        left -= take;
    }
    out
}

#[derive(Debug, Clone)]
enum Op {
    Deposit(u64),
    Withdraw(u64),
    /// 0 owner, 1 relay, 2 guardian, 3 stranger, 4 first heir
    Heartbeat(u8),
    Pause(u8, i64),
    /// heir index (out of range = stranger), recipient selector
    Claim(u8, u8),
    Update { shares: Option<u64>, interval: Option<i64>, grace: Option<i64> },
    SetGuide(u8),
    Advance(i64),
    Stray(u64),
    Cancel,
    /// permissionless sweep after the claim deadline
    Sweep,
    CloseSettled,
    TDeposit(u64),
    TWithdraw(u64),
    /// heir index (out of range = stranger), recipient: 0 heir ATA, 1 a funded account, 2 the vault's ATA
    TClaim(u8, u8),
    TSweep,
    /// true: the owner closes, false: a stranger
    TClose(bool),
    TStray(u64),
    /// The owner withdraws the whole token balance (leaves an empty token vault behind).
    TWithdrawAll,
}

#[derive(Debug, Clone)]
struct Setup {
    n_heirs: usize,
    share_seed: u64,
    funded_mask: u8,
    deposit: u64,
    interval: i64,
    grace: i64,
    owner_usdc: u64,
    /// heirs with an associated token account
    ata_mask: u8,
    /// heirs whose ATA is frozen
    frozen_mask: u8,
    /// tokens deposited at setup (0 = none, capped at the owner's balance)
    usdc_deposit: u64,
}

fn amount() -> impl Strategy<Value = u64> {
    prop_oneof![
        3 => 1u64..2_000_000,
        3 => 1u64..=5 * SOL,
        1 => Just(0u64),
        1 => Just(u64::MAX),
    ]
}

fn setup_strategy() -> impl Strategy<Value = Setup> {
    (
        (1usize..=5, any::<u64>(), any::<u8>(), amount(), 60i64..=3_600, 0i64..=600),
        (
            prop_oneof![1 => Just(0u64), 3 => 1u64..1_000, 3 => 1u64..=1_000_000_000_000],
            any::<u8>(),
            prop_oneof![3 => Just(0u8), 1 => any::<u8>()],
            prop_oneof![1 => Just(0u64), 3 => 1u64..=1_000_000_000_000],
        ),
    )
        .prop_map(|((n_heirs, share_seed, funded_mask, deposit, interval, grace), (owner_usdc, ata_mask, frozen_mask, usdc_deposit))| Setup {
            n_heirs,
            share_seed,
            funded_mask,
            deposit: deposit.min(50 * SOL),
            interval,
            grace,
            owner_usdc,
            ata_mask,
            frozen_mask: frozen_mask & ata_mask,
            usdc_deposit: usdc_deposit.min(owner_usdc),
        })
}

fn op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        12 => amount().prop_map(Op::Deposit),
        8 => amount().prop_map(Op::Withdraw),
        12 => (0u8..5).prop_map(Op::Heartbeat),
        12 => (
            prop_oneof![3 => Just(2u8), 1 => 0u8..5],
            prop_oneof![1 => Just(0i64), 1 => Just(-5), 6 => 1i64..=MAX_PAUSE + 10, 2 => Just(MAX_PAUSE)]
        )
            .prop_map(|(w, s)| Op::Pause(w, s)),
        32 => ((0u8..7), (0u8..3)).prop_map(|(i, r)| Op::Claim(i, r)),
        8 => (
            proptest::option::of(any::<u64>()),
            proptest::option::of(prop_oneof![30i64..=4_000, Just(i64::MAX)]),
            proptest::option::of(prop_oneof![-5i64..=700, Just(i64::MAX)]),
        )
            .prop_map(|(shares, interval, grace)| Op::Update { shares, interval, grace }),
        4 => any::<u8>().prop_map(Op::SetGuide),
        24 => prop_oneof![0i64..=200, 0i64..=5_000, Just(40 * 24 * 3600), Just(400 * 24 * 3600)]
            .prop_map(Op::Advance),
        8 => prop_oneof![1u64..1_000_000, 1u64..=SOL].prop_map(Op::Stray),
        1 => Just(Op::Cancel),
        8 => Just(Op::Sweep),
        4 => Just(Op::CloseSettled),
        10 => prop_oneof![3 => 1u64..1_000, 3 => 1u64..=1_000_000_000_000, 1 => Just(0u64), 1 => Just(u64::MAX)].prop_map(Op::TDeposit),
        4 => prop_oneof![3 => 1u64..1_000, 2 => 1u64..=1_000_000_000_000, 1 => Just(0u64)].prop_map(Op::TWithdraw),
        24 => ((0u8..7), prop_oneof![4 => Just(0u8), 2 => Just(1u8), 1 => Just(2u8)]).prop_map(|(i, r)| Op::TClaim(i, r)),
        6 => Just(Op::TSweep),
        4 => any::<bool>().prop_map(Op::TClose),
        4 => prop_oneof![1u64..1_000, 1u64..=1_000_000_000].prop_map(Op::TStray),
    ]
}

struct World {
    svm: LiteSVM,
    payer: Keypair,
    /// A funded wallet (not a fee payer) that heirs may name as recipient.
    bank: Pubkey,
    owner: Keypair,
    relay: Keypair,
    guardian: Keypair,
    stranger: Keypair,
    heirs: Vec<Keypair>,
    // reference model
    paid: Vec<u64>,
    stray_after_snapshot: u64,
    last_pause_at: i64,
    /// Time of the first successful claim, tracked by the model itself.
    first_claim_at: Option<i64>,
    /// Time of the first successful SOL claim: the SOL claim window counts from it (F8).
    sol_first: Option<i64>,
    frozen: Option<Vault>,
    outsiders_start: [u64; 3],
    steps: Vec<String>,
    // token model
    /// A funded token account (not an heir's) that heirs may name as recipient.
    bank_token: Pubkey,
    ata_mask: u8,
    frozen_mask: u8,
    t_paid: Vec<u64>,
    /// Exact token balance the vault's ATA must hold once the token vault left Active.
    t_left: Option<u64>,
    t_total: u64,
    /// What the token sweep owed each heir but could not deliver (the model's copy).
    t_pending: Vec<u64>,
    /// Time of the first token claim on the current token vault record.
    t_first: Option<i64>,
    /// Tokens that arrived after the token vault settled: the only tokens the owner may
    /// receive once the vault is no longer Active.
    t_after_settle: u64,
}

impl World {
    fn new(s: &Setup) -> Self {
        let mut svm = LiteSVM::new();
        let bytes = include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/heirloom.so"));
        svm.add_program(pid(), bytes).unwrap();
        let mut w = World {
            svm,
            payer: Keypair::new(),
            bank: Pubkey::new_unique(),
            owner: Keypair::new(),
            relay: Keypair::new(),
            guardian: Keypair::new(),
            stranger: Keypair::new(),
            heirs: (0..s.n_heirs).map(|_| Keypair::new()).collect(),
            paid: vec![0; s.n_heirs],
            stray_after_snapshot: 0,
            last_pause_at: 0,
            first_claim_at: None,
            sol_first: None,
            frozen: None,
            outsiders_start: [0; 3],
            steps: vec![],
            bank_token: Pubkey::new_unique(),
            ata_mask: s.ata_mask,
            frozen_mask: s.frozen_mask,
            t_paid: vec![0; s.n_heirs],
            t_left: None,
            t_total: s.owner_usdc + PAYER_USDC,
            t_pending: vec![0; s.n_heirs],
            t_first: None,
            t_after_settle: 0,
        };
        for k in [w.payer.pubkey(), w.bank, w.owner.pubkey(), w.relay.pubkey(), w.guardian.pubkey(), w.stranger.pubkey()] {
            w.svm.airdrop(&k, 1_000 * SOL).unwrap();
        }
        for (i, h) in w.heirs.iter().enumerate() {
            // Some heirs are brand-new wallets with zero lamports.
            if s.funded_mask & (1 << i) != 0 {
                w.svm.airdrop(&h.pubkey(), SOL).unwrap();
            }
        }
        w.set_time(T0);
        let heirs = w.heir_list(s.share_seed);
        let ix = w.init_ix(heirs, s.interval, s.grace);
        let owner = w.owner.insecure_clone();
        w.send(ix, &[&owner]).expect("valid initialize");
        if s.deposit > 0 {
            let ix = w.deposit_ix(s.deposit);
            w.send(ix, &[&owner]).expect("valid deposit");
        }
        w.outsiders_start = [w.lamports(&w.stranger.pubkey()), w.lamports(&w.guardian.pubkey()), w.lamports(&w.relay.pubkey())];
        // USDC: the allowlisted mint, the owner's tokens, heir ATAs (some missing, some frozen).
        let mut data = vec![0u8; SplMint::LEN];
        SplMint::pack(
            SplMint {
                mint_authority: COption::Some(Pubkey::new_unique()),
                supply: w.t_total,
                decimals: 6,
                is_initialized: true,
                freeze_authority: COption::Some(Pubkey::new_unique()),
            },
            &mut data,
        )
        .unwrap();
        w.put(USDC_MINT, data);
        let o = w.owner.pubkey();
        w.write_token(ata(&o), &o, s.owner_usdc, false);
        let p = w.payer.pubkey();
        w.write_token(ata(&p), &p, PAYER_USDC, false);
        let bank = w.bank;
        w.write_token(w.bank_token, &bank, 0, false);
        for i in 0..s.n_heirs {
            if s.ata_mask & (1 << i) != 0 {
                let h = w.heirs[i].pubkey();
                w.write_token(ata(&h), &h, 0, s.frozen_mask & (1 << i) != 0);
            }
        }
        if s.usdc_deposit > 0 {
            let ix = w.tdeposit_ix(s.usdc_deposit);
            w.send(ix, &[&owner]).expect("valid token deposit");
        }
        w
    }

    fn put(&mut self, at: Pubkey, data: Vec<u8>) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm.set_account(at, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }).unwrap();
    }

    fn write_token(&mut self, at: Pubkey, owner: &Pubkey, amount: u64, frozen: bool) {
        let mut data = vec![0u8; SplAccount::LEN];
        SplAccount::pack(
            SplAccount {
                mint: USDC_MINT,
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
        self.put(at, data);
    }

    fn token_acc(&self, k: &Pubkey) -> Option<SplAccount> {
        let a = self.svm.get_account(k)?;
        if a.owner != spl_token::ID || a.data.len() != SplAccount::LEN {
            return None;
        }
        SplAccount::unpack(&a.data).ok()
    }

    fn tbal(&self, k: &Pubkey) -> u64 {
        self.token_acc(k).map(|a| a.amount).unwrap_or(0)
    }

    fn tvault(&self) -> Option<TokenVault> {
        let acc = self.svm.get_account(&tvault_pda(&self.vault_key()))?;
        if acc.owner != pid() || acc.data.is_empty() {
            return None;
        }
        TokenVault::try_deserialize(&mut acc.data.as_slice()).ok()
    }

    fn vault_ata(&self) -> Pubkey {
        ata(&self.vault_key())
    }

    /// Whether heir i's ATA can receive tokens (exists and is not frozen).
    fn heir_ata_ok(&self, i: usize) -> bool {
        self.token_acc(&ata(&self.heirs[i].pubkey())).map(|a| a.state == AccountState::Initialized).unwrap_or(false)
    }

    fn tdeposit_ix(&self, amount: u64) -> Instruction {
        let o = self.owner.pubkey();
        let vault = self.vault_key();
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::TokenDeposit { amount }.data(),
            heirloom::accounts::TokenDeposit {
                owner: o,
                vault,
                mint: USDC_MINT,
                token_vault: tvault_pda(&vault),
                vault_token: ata(&vault),
                owner_token: ata(&o),
                token_program: spl_token::ID,
                associated_token_program: associated_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn twithdraw_ix(&self, amount: u64) -> Instruction {
        let o = self.owner.pubkey();
        let vault = self.vault_key();
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::TokenWithdraw { amount }.data(),
            heirloom::accounts::TokenWithdraw {
                owner: o,
                vault,
                mint: USDC_MINT,
                token_vault: tvault_pda(&vault),
                vault_token: ata(&vault),
                owner_token: ata(&o),
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        )
    }

    fn tclaim_ix(&self, heir: &Pubkey, to: &Pubkey) -> Instruction {
        let vault = self.vault_key();
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::TokenClaim {}.data(),
            heirloom::accounts::TokenClaim {
                heir: *heir,
                payer: self.payer.pubkey(),
                vault,
                mint: USDC_MINT,
                token_vault: tvault_pda(&vault),
                vault_token: ata(&vault),
                recipient_token: *to,
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn tsweep_ix(&self, v: &Vault, tv: &TokenVault) -> Instruction {
        let vault = self.vault_key();
        let mut metas = heirloom::accounts::TokenSweepUnclaimed {
            vault,
            mint: USDC_MINT,
            token_vault: tvault_pda(&vault),
            vault_token: ata(&vault),
            token_program: spl_token::ID,
        }
        .to_account_metas(None);
        for (i, h) in v.heirs.iter().enumerate() {
            if tv.claimed_bitmap & (1 << i) != 0 {
                metas.push(AccountMeta::new(ata(&h.key), false));
            }
        }
        Instruction::new_with_bytes(pid(), &heirloom::instruction::TokenSweepUnclaimed {}.data(), metas)
    }

    fn tclose_ix(&self, caller: &Pubkey) -> Instruction {
        let vault = self.vault_key();
        let o = self.owner.pubkey();
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::CloseTokenVault {}.data(),
            heirloom::accounts::CloseTokenVault {
                caller: *caller,
                vault,
                owner: o,
                mint: USDC_MINT,
                token_vault: tvault_pda(&vault),
                vault_token: ata(&vault),
                owner_token: ata(&o),
                token_program: spl_token::ID,
                associated_token_program: associated_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn heir_list(&self, seed: u64) -> Vec<Heir> {
        let shares = shares_from(seed, self.heirs.len());
        self.heirs.iter().zip(shares).map(|(k, s)| Heir { key: k.pubkey(), share_bps: s }).collect()
    }

    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    fn set_time(&mut self, t: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp = t;
        self.svm.set_sysvar(&c);
    }

    fn send(&mut self, ix: Instruction, signers: &[&Keypair]) -> Result<(), String> {
        self.svm.expire_blockhash();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(&[ix], Some(&self.payer.pubkey()), &bh);
        let mut all: Vec<&Keypair> = vec![&self.payer];
        all.extend(signers.iter().copied().filter(|k| k.pubkey() != self.payer.pubkey()));
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &all).map_err(|e| e.to_string())?;
        self.svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?} {}", e.err, e.meta.logs.join("\n")))
    }

    fn send_many(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), String> {
        self.svm.expire_blockhash();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(ixs, Some(&self.payer.pubkey()), &bh);
        let mut all: Vec<&Keypair> = vec![&self.payer];
        all.extend(signers.iter().copied().filter(|k| k.pubkey() != self.payer.pubkey()));
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &all).map_err(|e| e.to_string())?;
        self.svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?} {}", e.err, e.meta.logs.join("\n")))
    }

    fn cancel_ix(&self) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Cancel {}.data(),
            heirloom::accounts::Cancel {
                owner: self.owner.pubkey(),
                vault: self.vault_key(),
                token_vault: tvault_pda(&self.vault_key()),
                vault_token: self.vault_ata(),
            }
            .to_account_metas(None),
        )
    }

    /// Reset the token model when the token vault record is closed.
    fn token_record_closed(&mut self) {
        self.t_left = None;
        self.t_first = None;
        self.t_after_settle = 0;
        self.t_paid.iter_mut().for_each(|x| *x = 0);
        self.t_pending.iter_mut().for_each(|x| *x = 0);
    }

    fn vault_key(&self) -> Pubkey {
        vault_pda(&self.owner.pubkey())
    }

    fn vault(&self) -> Option<Vault> {
        let acc = self.svm.get_account(&self.vault_key())?;
        if acc.owner != pid() || acc.data.is_empty() {
            return None;
        }
        Vault::try_deserialize(&mut acc.data.as_slice()).ok()
    }

    fn lamports(&self, k: &Pubkey) -> u64 {
        self.svm.get_account(k).map(|a| a.lamports).unwrap_or(0)
    }

    fn rent_min(&self) -> u64 {
        self.svm.minimum_balance_for_rent_exemption(8 + <Vault as anchor_lang::Space>::INIT_SPACE)
    }

    fn withdrawable(&self) -> u64 {
        self.lamports(&self.vault_key()).saturating_sub(self.rent_min())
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
                vault: self.vault_key(),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn deposit_ix(&self, amount: u64) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Deposit { amount }.data(),
            heirloom::accounts::Deposit {
                owner: self.owner.pubkey(),
                vault: self.vault_key(),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    fn owner_ix(&self, data: Vec<u8>) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &data,
            heirloom::accounts::OwnerAction { owner: self.owner.pubkey(), vault: self.vault_key() }
                .to_account_metas(None),
        )
    }

    fn claim_ix(&self, heir: &Pubkey, recipient: &Pubkey) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::Claim {}.data(),
            heirloom::accounts::Claim { heir: *heir, recipient: *recipient, vault: self.vault_key() }
                .to_account_metas(None),
        )
    }

    fn sweep_ix(&self, v: &Vault) -> Instruction {
        let mut metas = heirloom::accounts::SweepUnclaimed { vault: self.vault_key() }.to_account_metas(None);
        for (i, h) in v.heirs.iter().enumerate() {
            if v.claimed_bitmap & (1 << i) != 0 {
                metas.push(AccountMeta::new(h.key, false));
            }
        }
        Instruction::new_with_bytes(pid(), &heirloom::instruction::SweepUnclaimed {}.data(), metas)
    }

    fn close_ix(&self) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &heirloom::instruction::CloseSettled {}.data(),
            heirloom::accounts::CloseSettled {
                vault: self.vault_key(),
                owner: self.owner.pubkey(),
                token_vault: tvault_pda(&self.vault_key()),
                vault_token: self.vault_ata(),
            }
                .to_account_metas(None),
        )
    }

    /// Where a claim pays out. 0: the heir's own wallet, 1: a funded wallet,
    /// 2: a brand-new empty wallet.
    fn recipient(&self, heir: &Pubkey, sel: u8) -> Pubkey {
        match sel {
            0 => *heir,
            1 => self.bank,
            _ => Pubkey::new_unique(),
        }
    }

    // ---------------- one step: run the op, then check every invariant ----------------

    fn step(&mut self, op: &Op) -> Result<(), TestCaseError> {
        self.steps.push(format!("{op:?}"));
        let all = Op::TWithdraw(self.tbal(&self.vault_ata()));
        let op = if matches!(op, Op::TWithdrawAll) { &all } else { op };
        let pre = self.vault();
        let pre_vault_lamports = self.lamports(&self.vault_key());
        let pre_owner_lamports = self.lamports(&self.owner.pubkey());
        let now = self.now();
        let owner = self.owner.insecure_clone();
        let active = pre.as_ref().map(|v| v.status == VaultStatus::Active).unwrap_or(false);
        let pre_tv = self.tvault();
        let pre_vbal = self.tbal(&self.vault_ata());
        let pre_obal = self.tbal(&ata(&owner.pubkey()));

        match op.clone() {
            Op::Deposit(amount) => {
                let ix = self.deposit_ix(amount);
                let r = self.send(ix, &[&owner]);
                let should = active && amount > 0 && amount <= pre_owner_lamports;
                prop_assert_eq!(r.is_ok(), should, "deposit {:?}", r);
                if should {
                    prop_assert_eq!(self.lamports(&self.vault_key()), pre_vault_lamports + amount);
                    self.check_touched(now)?;
                }
            }
            Op::Withdraw(amount) => {
                let available = self.withdrawable();
                let ix = self.owner_ix(heirloom::instruction::Withdraw { amount }.data());
                let r = self.send(ix, &[&owner]);
                let should = active && amount > 0 && amount <= available;
                prop_assert_eq!(r.is_ok(), should, "withdraw {:?}", r);
                if should {
                    prop_assert_eq!(self.lamports(&self.vault_key()), pre_vault_lamports - amount);
                    prop_assert_eq!(self.lamports(&owner.pubkey()), pre_owner_lamports + amount);
                    self.check_touched(now)?;
                }
            }
            Op::Heartbeat(who) => {
                let k = self.actor(who);
                let ix = Instruction::new_with_bytes(
                    pid(),
                    &heirloom::instruction::Heartbeat {}.data(),
                    heirloom::accounts::CheckIn { signer: k.pubkey(), vault: self.vault_key() }.to_account_metas(None),
                );
                let r = self.send(ix, &[&k]);
                let allowed = k.pubkey() == owner.pubkey() || k.pubkey() == self.relay.pubkey();
                prop_assert_eq!(r.is_ok(), active && allowed, "heartbeat by {} {:?}", who, r);
                // Neither the owner's nor the relay's heartbeat moves money.
                prop_assert_eq!(self.lamports(&self.vault_key()), pre_vault_lamports);
                if r.is_ok() {
                    self.check_touched(now)?;
                }
            }
            Op::Pause(who, secs) => {
                let k = self.actor(who);
                let ix = Instruction::new_with_bytes(
                    pid(),
                    &heirloom::instruction::GuardianPause { pause_secs: secs }.data(),
                    heirloom::accounts::GuardianPause { guardian: k.pubkey(), vault: self.vault_key() }
                        .to_account_metas(None),
                );
                let r = self.send(ix, &[&k]);
                let should = active
                    && k.pubkey() == self.guardian.pubkey()
                    && secs > 0
                    && secs <= MAX_PAUSE
                    && pre.as_ref().unwrap().pauses_used < heirloom::MAX_PAUSES;
                prop_assert_eq!(r.is_ok(), should, "pause {} {} {:?}", who, secs, r);
                prop_assert_eq!(self.lamports(&self.vault_key()), pre_vault_lamports, "guardian moved money");
                if should {
                    self.last_pause_at = now;
                    let v = self.vault().unwrap();
                    let p = pre.as_ref().unwrap();
                    prop_assert_eq!(v.pauses_used, p.pauses_used + 1);
                    prop_assert_eq!(v.paused_until, p.paused_until.max(now + secs));
                    prop_assert_eq!(v.last_heartbeat, p.last_heartbeat, "guardian must not reset the timer");
                }
            }
            Op::Claim(idx, sel) => self.claim_step(idx as usize, sel, pre.as_ref(), now)?,
            Op::Update { shares, interval, grace } => {
                let heirs = shares.map(|s| self.heir_list(s));
                let ix = self.owner_ix(
                    heirloom::instruction::UpdateConfig {
                        heirs,
                        checkin_interval_secs: interval,
                        grace_period_secs: grace,
                        guardian: None,
                        heartbeat_authority: None,
                    }
                    .data(),
                );
                let r = self.send(ix, &[&owner]);
                if let Some(p) = pre.as_ref() {
                    let i = interval.unwrap_or(p.checkin_interval_secs);
                    let g = grace.unwrap_or(p.grace_period_secs);
                    let valid = (heirloom::MIN_INTERVAL_SECS..=heirloom::MAX_INTERVAL_SECS).contains(&i)
                        && (0..=heirloom::MAX_GRACE_SECS).contains(&g);
                    prop_assert_eq!(r.is_ok(), active && valid, "update {:?}", r);
                } else {
                    prop_assert!(r.is_err());
                }
                self.check_money_unchanged(pre.as_ref(), pre_vault_lamports)?;
                if r.is_ok() {
                    self.check_touched(now)?;
                }
            }
            Op::SetGuide(b) => {
                let ix = self.owner_ix(heirloom::instruction::SetGuideHash { guide_hash: [b; 32] }.data());
                let r = self.send(ix, &[&owner]);
                prop_assert_eq!(r.is_ok(), active, "set_guide_hash {:?}", r);
                self.check_money_unchanged(pre.as_ref(), pre_vault_lamports)?;
                if r.is_ok() {
                    prop_assert_eq!(self.vault().unwrap().guide_hash, [b; 32]);
                    self.check_touched(now)?;
                }
            }
            Op::Advance(secs) => self.set_time(now + secs),
            Op::Stray(amount) => {
                let ix = system_instruction::transfer(&self.payer.pubkey(), &self.vault_key(), amount);
                if self.send(ix, &[]).is_ok() && !active && pre.is_some() {
                    self.stray_after_snapshot += amount;
                }
            }
            Op::Cancel => {
                let ix = self.cancel_ix();
                let r = self.send(ix, &[&owner]);
                // Refused while a token vault record exists or the vault's ATA holds tokens.
                prop_assert_eq!(r.is_ok(), active && pre_tv.is_none() && pre_vbal == 0, "cancel {:?}", r);
                if r.is_ok() {
                    prop_assert_eq!(self.lamports(&owner.pubkey()), pre_owner_lamports + pre_vault_lamports);
                    prop_assert!(self.vault().is_none());
                }
            }
            Op::Sweep => self.sweep_step(pre.as_ref(), now, pre_vault_lamports)?,
            Op::CloseSettled => {
                let ix = self.close_ix();
                let r = self.send(ix, &[]);
                let settled = pre.as_ref().map(|v| v.status == VaultStatus::Settled).unwrap_or(false)
                    && pre_tv.is_none()
                    && pre_vbal == 0;
                prop_assert_eq!(r.is_ok(), settled, "close_settled {:?}", r);
                if settled {
                    // Rent and anything that arrived after settlement go back to the owner.
                    prop_assert_eq!(self.lamports(&owner.pubkey()), pre_owner_lamports + pre_vault_lamports);
                    prop_assert!(self.vault().is_none());
                }
            }
            Op::TDeposit(amount) => {
                let ix = self.tdeposit_ix(amount);
                let r = self.send(ix, &[&owner]);
                let should = active && amount > 0 && amount <= pre_obal;
                prop_assert_eq!(r.is_ok(), should, "token_deposit {:?}", r);
                if should {
                    prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal + amount);
                    prop_assert_eq!(self.tvault().unwrap().status, VaultStatus::Active);
                    self.check_touched(now)?;
                } else {
                    prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal);
                }
            }
            Op::TWithdrawAll => unreachable!("mapped to TWithdraw above"),
            Op::TWithdraw(amount) => {
                let ix = self.twithdraw_ix(amount);
                let r = self.send(ix, &[&owner]);
                let should = active && pre_tv.is_some() && amount > 0 && amount <= pre_vbal;
                prop_assert_eq!(r.is_ok(), should, "token_withdraw {:?}", r);
                if should {
                    prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal - amount);
                    prop_assert_eq!(self.tbal(&ata(&owner.pubkey())), pre_obal + amount);
                    self.check_touched(now)?;
                } else {
                    prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal);
                }
            }
            Op::TClaim(idx, sel) => self.tclaim_step(idx as usize, sel, pre.as_ref(), pre_tv.as_ref(), now, pre_vbal)?,
            Op::TSweep => self.tsweep_step(pre.as_ref(), pre_tv.as_ref(), now, pre_vbal)?,
            Op::TClose(by_owner) => {
                let caller = if by_owner { owner.insecure_clone() } else { self.stranger.insecure_clone() };
                let ix = self.tclose_ix(&caller.pubkey());
                let va_exists = self.token_acc(&self.vault_ata()).is_some();
                let r = self.send(ix, &[&caller]);
                let tv_settled = pre_tv.as_ref().map(|t| t.status == VaultStatus::Settled).unwrap_or(false);
                let pending: u64 = pre_tv.as_ref().map(|t| t.pending.iter().sum()).unwrap_or(0);
                let empty_after_claims = pre.is_some() && !active && pre_vbal == 0 && pending == 0;
                let should = pre.is_some() && va_exists && ((active && by_owner) || tv_settled || empty_after_claims);
                prop_assert_eq!(r.is_ok(), should, "close_token_vault owner={} {:?}", by_owner, r);
                if should {
                    prop_assert_eq!(self.tbal(&ata(&owner.pubkey())), pre_obal + pre_vbal, "leftover tokens go to the owner");
                    if !active {
                        // Invariant: once heirs may claim, the owner only ever receives tokens that
                        // arrived after the token vault settled (every share already delivered).
                        let allowed = if tv_settled { self.t_after_settle } else { 0 };
                        prop_assert_eq!(pre_vbal, allowed, "tokens owed to heirs went to the owner");
                    }
                    prop_assert!(self.tvault().is_none());
                    prop_assert_eq!(self.lamports(&self.vault_ata()), 0, "vault ATA closed");
                    if active {
                        self.check_touched(now)?;
                    }
                    if empty_after_claims && !tv_settled && !(active && by_owner) {
                        hit(3);
                    }
                    self.token_record_closed();
                } else {
                    prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal);
                }
            }
            Op::TStray(amount) => {
                // A third party sends tokens to the vault's ATA at any moment, creating the ATA
                // first if it does not exist (anyone can), even with no token vault record.
                let p = self.payer.pubkey();
                let to = self.vault_ata();
                if pre.is_some() && self.token_acc(&to).is_none() {
                    let v = self.vault_key();
                    self.write_token(to, &v, 0, false);
                }
                if self.token_acc(&to).is_some() {
                    let ix = spl_token::instruction::transfer(&spl_token::ID, &ata(&p), &to, &p, &[], amount).unwrap();
                    if self.send(ix, &[]).is_ok() {
                        if self.tvault().is_none() {
                            hit(4);
                        }
                        if let Some(tv) = self.tvault() {
                            if tv.status != VaultStatus::Active {
                                *self.t_left.as_mut().unwrap() += amount;
                            }
                            if tv.status == VaultStatus::Settled {
                                self.t_after_settle += amount;
                            }
                        }
                    }
                }
            }
        }
        self.check_global(pre.as_ref())?;
        self.check_tokens(pre_tv.as_ref())?;
        self.check_liveness()
    }

    fn actor(&self, who: u8) -> Keypair {
        match who {
            0 => self.owner.insecure_clone(),
            1 => self.relay.insecure_clone(),
            2 => self.guardian.insecure_clone(),
            3 => self.stranger.insecure_clone(),
            _ => self.heirs[0].insecure_clone(),
        }
    }

    fn check_touched(&self, now: i64) -> Result<(), TestCaseError> {
        let v = self.vault().unwrap();
        prop_assert_eq!(v.last_heartbeat, now);
        prop_assert_eq!(v.paused_until, 0);
        prop_assert_eq!(v.pauses_used, 0);
        Ok(())
    }

    fn check_money_unchanged(&self, pre: Option<&Vault>, pre_lamports: u64) -> Result<(), TestCaseError> {
        prop_assert_eq!(self.lamports(&self.vault_key()), pre_lamports, "config change moved money");
        if let (Some(p), Some(v)) = (pre, self.vault()) {
            prop_assert_eq!(v.claim_snapshot, p.claim_snapshot);
            prop_assert_eq!(v.claimed_total, p.claimed_total);
            prop_assert_eq!(v.claimed_bitmap, p.claimed_bitmap);
            prop_assert_eq!(v.status, p.status);
        }
        Ok(())
    }

    fn claim_step(&mut self, idx: usize, sel: u8, pre: Option<&Vault>, now: i64) -> Result<(), TestCaseError> {
        let is_heir = idx < self.heirs.len();
        let signer = if is_heir { self.heirs[idx].insecure_clone() } else { self.stranger.insecure_clone() };
        let to = self.recipient(&signer.pubkey(), sel);
        let pre_to = self.lamports(&to);
        let pre_vault = self.lamports(&self.vault_key());
        let available = self.withdrawable();
        let ix = self.claim_ix(&signer.pubkey(), &to);
        let r = self.send(ix, &[&signer]);

        let Some(p) = pre else {
            prop_assert!(r.is_err(), "claim on a missing vault succeeded");
            return Ok(());
        };
        if !is_heir {
            prop_assert!(r.is_err(), "non-heir claim succeeded");
            prop_assert_eq!(self.lamports(&self.vault_key()), pre_vault);
            return Ok(());
        }
        let bit = 1u8 << idx;
        let open = p.status != VaultStatus::Settled && p.claimed_bitmap & bit == 0;
        let unlock = (p.last_heartbeat + p.checkin_interval_secs + p.grace_period_secs).max(p.paused_until);
        let unlocked = now >= unlock;
        let snapshot = if p.status == VaultStatus::Active { available } else { p.claim_snapshot };
        let last = (p.claimed_bitmap | bit).count_ones() as usize == p.heirs.len();
        let owed = if last {
            available
        } else {
            (snapshot as u128 * p.heirs[idx].share_bps as u128 / 10_000) as u64
        };

        if !(open && unlocked) {
            prop_assert!(r.is_err(), "claim succeeded while locked/claimed/settled");
            prop_assert_eq!(self.lamports(&self.vault_key()), pre_vault);
            return Ok(());
        }
        if !self.payable_before(pre_to, owed) {
            // The only legitimate failure: the chosen recipient would be left
            // below the rent-exempt minimum. The heir can retry with another one.
            prop_assert!(r.is_err());
            prop_assert!(r.as_ref().unwrap_err().contains("RecipientNotRentExempt"), "{:?}", r);
            return Ok(());
        }
        prop_assert!(r.is_ok(), "eligible claim failed: {:?}", r);
        prop_assert_eq!(self.lamports(&to), pre_to + owed, "wrong payout");
        prop_assert_eq!(self.lamports(&self.vault_key()), pre_vault - owed);
        if p.status == VaultStatus::Active {
            self.first_claim_at = Some(now);
            self.frozen = self.vault();
            prop_assert_eq!(self.vault().unwrap().claim_snapshot, available);
        }
        if p.claimed_bitmap == 0 {
            // The first SOL claim (re)starts the SOL window, even after a token-first claim (F8).
            prop_assert_eq!(self.vault().unwrap().paused_until, now, "first SOL claim did not restart the SOL window");
            self.sol_first = Some(now);
            if let Some(f) = self.frozen.as_mut() {
                f.paused_until = now;
            }
            if p.status != VaultStatus::Active {
                hit(5);
            }
        }
        self.paid[idx] += owed;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn tclaim_step(
        &mut self,
        idx: usize,
        sel: u8,
        pre: Option<&Vault>,
        pre_tv: Option<&TokenVault>,
        now: i64,
        pre_vbal: u64,
    ) -> Result<(), TestCaseError> {
        let is_heir = idx < self.heirs.len();
        let signer = if is_heir { self.heirs[idx].insecure_clone() } else { self.stranger.insecure_clone() };
        let to = match sel {
            0 => ata(&signer.pubkey()),
            1 => self.bank_token,
            _ => self.vault_ata(),
        };
        let pre_to = self.tbal(&to);
        let va_exists = self.token_acc(&self.vault_ata()).is_some();
        let sol_available = self.withdrawable();
        let ix = self.tclaim_ix(&signer.pubkey(), &to);
        let r = self.send(ix, &[&signer]);
        let Some(p) = pre else {
            prop_assert!(r.is_err(), "token claim without a vault succeeded");
            return Ok(());
        };
        if !is_heir || !va_exists {
            prop_assert!(r.is_err(), "token claim by a non-heir or without the vault's ATA succeeded");
            prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal);
            return Ok(());
        }
        // A missing record behaves like a fresh one: the claim creates it (F2).
        let (status, bitmap, rec_snapshot, swept, pending) = match pre_tv {
            Some(t) => (t.status, t.claimed_bitmap, t.claim_snapshot, t.swept, t.pending),
            None => (VaultStatus::Active, 0, 0, false, [0; 5]),
        };
        let bit = 1u8 << idx;
        let unlock = (p.last_heartbeat + p.checkin_interval_secs + p.grace_period_secs).max(p.paused_until);
        let (eligible, owed, settles, pull) = if status == VaultStatus::Settled {
            (false, 0, false, false)
        } else if bitmap & bit != 0 {
            // Already claimed: only an amount the sweep could not deliver can be pulled (F3).
            let mine = pending[idx];
            let others: u64 = pending.iter().sum::<u64>() - mine;
            let settles = swept && others == 0;
            (mine > 0, if settles { pre_vbal } else { mine.min(pre_vbal) }, settles, true)
        } else {
            let snapshot = if status == VaultStatus::Active { pre_vbal } else { rec_snapshot };
            let last = (bitmap | bit).count_ones() as usize == p.heirs.len();
            let owed = if last {
                pre_vbal
            } else {
                ((snapshot as u128 * p.heirs[idx].share_bps as u128 / 10_000) as u64).min(pre_vbal)
            };
            (true, owed, last, false)
        };
        // A frozen account can still take a zero share (no transfer happens); a missing one never.
        let to_ok = match sel {
            0 => self.heir_ata_ok(idx) || (owed == 0 && self.token_acc(&to).is_some()),
            1 => true,
            _ => false,
        };
        if !(eligible && now >= unlock && to_ok) {
            prop_assert!(r.is_err(), "token claim succeeded while locked/claimed/settled/bad recipient");
            prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal);
            prop_assert_eq!(self.vault().unwrap().status, p.status, "failed token claim changed the vault");
            return Ok(());
        }
        prop_assert!(r.is_ok(), "eligible token claim failed: {:?}", r);
        prop_assert_eq!(self.tbal(&to), pre_to + owed, "wrong token payout");
        prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal - owed);
        let v = self.vault().unwrap();
        prop_assert!(v.status != VaultStatus::Active, "a token claim must end the owner's control");
        if p.status == VaultStatus::Active {
            // The token-first claim did the whole parent transition.
            prop_assert_eq!(v.claim_snapshot, sol_available, "SOL snapshot at a token-first claim");
            prop_assert_eq!(v.paused_until, now);
            self.first_claim_at = Some(now);
            self.frozen = Some(v);
        }
        if status == VaultStatus::Active {
            self.t_left = Some(pre_vbal);
            self.t_first = Some(now);
        }
        if pre_tv.is_none() {
            hit(0);
        }
        *self.t_left.as_mut().unwrap() -= owed;
        self.t_paid[idx] += owed;
        if pull {
            self.t_pending[idx] = 0;
            hit(1);
        }
        let t = self.tvault().unwrap();
        prop_assert_eq!(t.status == VaultStatus::Settled, settles, "token vault settled at the wrong claim");
        if settles {
            prop_assert_eq!(self.tbal(&self.vault_ata()), 0, "token vault settled with tokens left in its ATA");
        }
        Ok(())
    }

    fn tsweep_step(&mut self, pre: Option<&Vault>, pre_tv: Option<&TokenVault>, now: i64, pre_vbal: u64) -> Result<(), TestCaseError> {
        let Some(p) = pre else {
            return Ok(());
        };
        let Some(tv) = pre_tv else {
            // No record: nobody claimed tokens, nothing to sweep.
            let empty = TokenVault {
                vault: self.vault_key(),
                mint: USDC_MINT,
                status: VaultStatus::Active,
                claimed_bitmap: 0,
                claim_snapshot: 0,
                claimed_total: 0,
                bump: 0,
                first_claim_at: 0,
                swept: false,
                pending: [0; 5],
            };
            let ix = self.tsweep_ix(p, &empty);
            prop_assert!(self.send(ix, &[]).is_err(), "token sweep without a record succeeded");
            return Ok(());
        };
        let before: Vec<u64> = self.heirs.iter().map(|h| self.tbal(&ata(&h.pubkey()))).collect();
        let ok_before: Vec<bool> = (0..self.heirs.len()).map(|i| self.heir_ata_ok(i)).collect();
        let ix = self.tsweep_ix(p, tv);
        let r = self.send(ix, &[]);
        let token_deadline = self.t_first.map(|t| t + WINDOW).unwrap_or(i64::MAX);
        let due = p.status != VaultStatus::Active
            && tv.status != VaultStatus::Settled
            && !tv.swept
            && tv.claimed_bitmap != 0
            && now >= token_deadline;
        if !due {
            prop_assert!(r.is_err(), "token sweep not due succeeded (no token claim, swept, settled or early)");
            prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal);
            return Ok(());
        }
        prop_assert!(r.is_ok(), "due token sweep failed: {:?}", r);
        let claimed: Vec<usize> = (0..p.heirs.len()).filter(|i| tv.claimed_bitmap & (1 << i) != 0).collect();
        let weight: u128 = claimed.iter().map(|&i| p.heirs[i].share_bps as u128).sum();
        let mut given = 0u64;
        let mut paid = 0u64;
        for (i, h) in self.heirs.iter().enumerate() {
            let d = self.tbal(&ata(&h.pubkey())) - before[i];
            let Some(pos) = claimed.iter().position(|&c| c == i) else {
                prop_assert_eq!(d, 0, "token sweep paid an heir who never claimed tokens");
                continue;
            };
            let owed = if pos + 1 == claimed.len() {
                pre_vbal - given
            } else {
                (pre_vbal as u128 * p.heirs[i].share_bps as u128 / weight) as u64
            };
            given += owed;
            if owed > 0 && ok_before[i] {
                prop_assert_eq!(d, owed, "token sweep payout");
                paid += owed;
            } else {
                prop_assert_eq!(d, 0);
                // Not delivered: kept for this heir, never for the owner (F3).
                self.t_pending[i] = owed;
            }
            self.t_paid[i] += d;
        }
        prop_assert_eq!(self.tbal(&self.vault_ata()), pre_vbal - paid);
        self.t_left = Some(pre_vbal - paid);
        let t = self.tvault().unwrap();
        prop_assert!(t.swept);
        let none_pending = self.t_pending.iter().all(|&x| x == 0);
        if !none_pending {
            hit(2);
        }
        prop_assert_eq!(t.status == VaultStatus::Settled, none_pending, "token vault settled while a payee is pending");
        if none_pending {
            prop_assert_eq!(self.tbal(&self.vault_ata()), 0, "token vault settled with tokens left in its ATA");
        }
        Ok(())
    }
    /// Token invariants after every step.
    fn check_tokens(&self, pre_tv: Option<&TokenVault>) -> Result<(), TestCaseError> {
        // Conservation over every token account in the world.
        let mut keys: Vec<Pubkey> =
            vec![ata(&self.owner.pubkey()), ata(&self.payer.pubkey()), self.bank_token, self.vault_ata()];
        keys.extend(self.heirs.iter().map(|h| ata(&h.pubkey())));
        let sum: u64 = keys.iter().map(|k| self.tbal(k)).sum();
        prop_assert_eq!(sum, self.t_total, "tokens appeared or vanished");
        let Some(tv) = self.tvault() else {
            return Ok(());
        };
        prop_assert!(self.vault().is_some(), "token vault outlived its vault");
        prop_assert_eq!(tv.vault, self.vault_key());
        prop_assert_eq!(tv.mint, USDC_MINT);
        let va = self.token_acc(&self.vault_ata()).expect("token vault without its ATA");
        prop_assert_eq!(va.owner, self.vault_key(), "vault ATA authority changed");
        prop_assert_eq!(va.mint, USDC_MINT);
        if let Some(p) = pre_tv {
            prop_assert!(rank(tv.status) >= rank(p.status), "token status moved backwards");
        }
        let paid: u64 = self.t_paid.iter().sum();
        prop_assert_eq!(tv.claimed_total, paid, "token claimed_total drifted");
        prop_assert_eq!(&tv.pending[..self.heirs.len()], &self.t_pending[..], "pending amounts differ from the model");
        prop_assert!(tv.pending[self.heirs.len()..].iter().all(|&x| x == 0));
        let pending: u64 = tv.pending.iter().sum();
        prop_assert!(pending <= va.amount, "more pending than the ATA holds");
        if pending > 0 {
            prop_assert!(tv.swept && tv.status == VaultStatus::Claiming, "pending outside a swept, open token vault");
        }
        if tv.status == VaultStatus::Settled {
            // Settled means every share was delivered: only later arrivals are left.
            prop_assert_eq!(va.amount, self.t_after_settle, "a settled token vault holds tokens owed to heirs");
        }
        if tv.status != VaultStatus::Active {
            prop_assert_eq!(Some(tv.first_claim_at), self.t_first, "first token claim time differs from the model");
        }
        if tv.status == VaultStatus::Active {
            prop_assert_eq!(tv.claimed_bitmap, 0);
            prop_assert_eq!(paid, 0);
        } else {
            prop_assert!(self.vault().unwrap().status != VaultStatus::Active, "token vault claiming under an active vault");
            prop_assert_eq!(Some(va.amount), self.t_left, "vault ATA balance differs from the model");
        }
        Ok(())
    }

    fn payable_before(&self, pre_to: u64, amount: u64) -> bool {
        amount == 0 || pre_to > 0 || amount >= self.svm.minimum_balance_for_rent_exemption(0)
    }

    fn sweep_step(&mut self, pre: Option<&Vault>, now: i64, pre_vault: u64) -> Result<(), TestCaseError> {
        let Some(p) = pre else {
            return Ok(());
        };
        let before: Vec<u64> = self.heirs.iter().map(|h| self.lamports(&h.pubkey())).collect();
        let ix = self.sweep_ix(p);
        let r = self.send(ix, &[]);
        // Refused while nobody claimed SOL (a token-only start): the SOL stays claimable (F6).
        let due = p.status == VaultStatus::Claiming && p.claimed_bitmap != 0 && now >= self.deadline();
        if !due {
            prop_assert!(r.is_err(), "sweep before the deadline or with no SOL claim succeeded");
            prop_assert_eq!(self.lamports(&self.vault_key()), pre_vault);
            return Ok(());
        }
        // A due sweep never fails.
        prop_assert!(r.is_ok(), "due sweep failed: {:?}", r);
        // F8 invariant: forfeited SOL only becomes sweepable one full window after the first SOL
        // claim, so no heir gets more than its share of the snapshot (or, as last claimer, the
        // remainder) before every co-heir has had that window.
        let sol_first = self.sol_first.expect("a SOL sweep needs a SOL claim");
        prop_assert!(now >= sol_first + WINDOW, "SOL forfeits swept before one window after the first SOL claim");
        let v = self.vault().unwrap();
        prop_assert_eq!(v.status, VaultStatus::Settled);
        // Model: amounts are pro rata over ALL claimed heirs (last one gets the
        // remainder) and never depend on wallet balances. A portion an empty
        // wallet cannot take stays in the vault.
        let available = pre_vault - self.rent_min();
        let claimed: Vec<usize> = (0..p.heirs.len()).filter(|i| p.claimed_bitmap & (1 << i) != 0).collect();
        let weight: u128 = claimed.iter().map(|&i| p.heirs[i].share_bps as u128).sum();
        let rent0 = self.svm.minimum_balance_for_rent_exemption(0);
        let mut given = 0u64;
        let mut undelivered = 0u64;
        for (i, h) in self.heirs.iter().enumerate() {
            let d = self.lamports(&h.pubkey()) - before[i];
            let Some(pos) = claimed.iter().position(|&c| c == i) else {
                prop_assert_eq!(d, 0, "sweep paid an heir who never claimed");
                continue;
            };
            let owed = if pos + 1 == claimed.len() {
                available - given
            } else {
                (available as u128 * p.heirs[i].share_bps as u128 / weight) as u64
            };
            given += owed;
            let deliverable = owed > 0 && before[i] + owed >= rent0;
            if deliverable {
                prop_assert_eq!(d, owed, "sweep payout depends on something besides shares");
            } else {
                prop_assert_eq!(d, 0);
                undelivered += owed;
            }
            self.paid[i] += d;
        }
        prop_assert_eq!(self.lamports(&self.vault_key()), self.rent_min() + undelivered);
        Ok(())
    }

    fn check_global(&self, pre: Option<&Vault>) -> Result<(), TestCaseError> {
        // Outsiders (stranger, guardian, relay) never gain lamports; fees come from `payer`.
        let now_out = [
            self.lamports(&self.stranger.pubkey()),
            self.lamports(&self.guardian.pubkey()),
            self.lamports(&self.relay.pubkey()),
        ];
        for (a, b) in now_out.iter().zip(self.outsiders_start.iter()) {
            prop_assert!(a <= b, "a non-heir was paid");
        }
        let Some(v) = self.vault() else {
            return Ok(());
        };
        if let Some(p) = pre {
            prop_assert!(rank(v.status) >= rank(p.status), "status moved backwards");
        }
        prop_assert!(v.pauses_used <= heirloom::MAX_PAUSES);
        if v.status == VaultStatus::Active && v.paused_until != 0 {
            prop_assert!(v.paused_until <= self.last_pause_at + MAX_PAUSE, "pause beyond 30 days");
        }
        prop_assert!(self.lamports(&self.vault_key()) >= self.rent_min(), "vault below rent minimum");
        let paid: u64 = self.paid.iter().sum();
        prop_assert_eq!(v.claimed_total, paid, "claimed_total drifted from what was paid");
        if v.status == VaultStatus::Active {
            prop_assert_eq!(v.claimed_bitmap, 0);
            prop_assert_eq!(paid, 0);
        }
        if let Some(f) = &self.frozen {
            // After the first claim nothing but the claim bookkeeping can change.
            prop_assert_eq!(&v.heirs, &f.heirs);
            prop_assert_eq!(v.checkin_interval_secs, f.checkin_interval_secs);
            prop_assert_eq!(v.grace_period_secs, f.grace_period_secs);
            prop_assert_eq!(v.last_heartbeat, f.last_heartbeat);
            prop_assert_eq!(v.paused_until, f.paused_until);
            prop_assert_eq!(v.claim_snapshot, f.claim_snapshot);
            prop_assert_eq!(v.guide_hash, f.guide_hash);
            prop_assert_eq!(v.guardian, f.guardian);
            prop_assert_eq!(v.heartbeat_authority, f.heartbeat_authority);
        }
        if v.status == VaultStatus::Settled {
            // Total paid = snapshot + every stray lamport that arrived before settlement.
            // Everything that ever entered after the snapshot is either paid to
            // heirs or still above rent (undelivered sweep slivers and later
            // strays, both returned to the owner by close_settled).
            let above_rent = self.lamports(&self.vault_key()) - self.rent_min();
            prop_assert_eq!(paid + above_rent, v.claim_snapshot + self.stray_after_snapshot);
        }
        Ok(())
    }

    /// Heir `i` takes their token share or pending amount to an account that can receive it.
    fn heir_takes_tokens(&mut self, i: usize) -> Result<(), String> {
        let h = self.heirs[i].insecure_clone();
        let to = if self.heir_ata_ok(i) { ata(&h.pubkey()) } else { self.bank_token };
        let ix = self.tclaim_ix(&h.pubkey(), &to);
        self.send(ix, &[&h])
    }

    /// Whether the token side still holds something for the heirs: an open record, or tokens
    /// sitting in the vault's ATA with no record at all.
    fn tokens_open(&self) -> bool {
        match self.tvault() {
            Some(t) => t.status != VaultStatus::Settled,
            None => self.tbal(&self.vault_ata()) > 0,
        }
    }

    /// Liveness, checked on copies of the chain. Third-party dust is part of the state, so
    /// these also show it cannot (a) block `cancel` or (b) keep anything from the heirs:
    /// (0) while the vault is Active the owner can always drain the token side and cancel in one
    ///     transaction;
    /// (1) if every heir shows up, each one takes their SOL and token shares (including any
    ///     pending amount), both sides settle with nothing left owed, and everything closes;
    /// (2) if only heir 0 ever shows up, after the deadlines heir 0 gets everything owed to it,
    ///     and whatever is still pending belongs to heirs who never came back (the accepted cost:
    ///     the vault's rent stays locked until they do).
    fn check_liveness(&self) -> Result<(), TestCaseError> {
        let Some(v) = self.vault() else {
            return Ok(());
        };
        let unlock = (v.last_heartbeat + v.checkin_interval_secs + v.grace_period_secs).max(v.paused_until);
        let sol_open = v.status != VaultStatus::Settled;
        let tok_open = self.tokens_open();

        // (0) dust never blocks cancel.
        if v.status == VaultStatus::Active {
            let mut sim = self.fork();
            let owner = sim.owner.insecure_clone();
            let mut ixs = vec![];
            if sim.token_acc(&sim.vault_ata()).is_some() {
                ixs.push(sim.tclose_ix(&owner.pubkey()));
            }
            ixs.push(sim.cancel_ix());
            let r = sim.send_many(&ixs, &[&owner]);
            prop_assert!(r.is_ok(), "the owner cannot drain and cancel: {:?}\nsteps: {:?}", r, self.steps);
            prop_assert!(sim.vault().is_none());
        }

        // (1) everyone claims everything, each picking a payable recipient.
        let mut sim = self.fork();
        sim.set_time(unlock.max(sim.now()));
        if sol_open {
            for i in 0..sim.heirs.len() {
                if v.claimed_bitmap & (1 << i) != 0 {
                    continue;
                }
                let h = sim.heirs[i].insecure_clone();
                let ix = sim.claim_ix(&h.pubkey(), &h.pubkey());
                if sim.send(ix, &[&h]).is_err() {
                    // Retry through a funded recipient, which is always possible.
                    let to = sim.bank;
                    let ix = sim.claim_ix(&h.pubkey(), &to);
                    let r = sim.send(ix, &[&h]);
                    prop_assert!(r.is_ok(), "heir {} can never claim: {:?}\nsteps: {:?}", i, r, self.steps);
                }
            }
            let after = sim.vault().unwrap();
            prop_assert_eq!(after.status, VaultStatus::Settled);
            prop_assert_eq!(sim.lamports(&sim.vault_key()), sim.rent_min());
        }
        if tok_open {
            for i in 0..sim.heirs.len() {
                let (bitmap, pending) = sim.tvault().map(|t| (t.claimed_bitmap, t.pending[i])).unwrap_or((0, 0));
                if bitmap & (1 << i) != 0 && pending == 0 {
                    continue;
                }
                let r = sim.heir_takes_tokens(i);
                prop_assert!(r.is_ok(), "heir {} can never take their tokens: {:?}\nsteps: {:?}", i, r, self.steps);
            }
            prop_assert_eq!(sim.tvault().unwrap().status, VaultStatus::Settled);
            prop_assert_eq!(sim.tbal(&sim.vault_ata()), 0, "tokens left after every heir took everything");
        }
        if sim.tvault().is_some() {
            let p = sim.payer.pubkey();
            let r = sim.send(sim.tclose_ix(&p), &[]);
            prop_assert!(r.is_ok(), "settled token vault cannot close: {:?}\nsteps: {:?}", r, self.steps);
        }
        let r = sim.send(sim.close_ix(), &[]);
        prop_assert!(r.is_ok(), "settled vault cannot close: {:?}\nsteps: {:?}", r, self.steps);
        prop_assert!(sim.vault().is_none());

        // (2) only heir 0 ever shows up; the rest lost their keys.
        if !sol_open && !tok_open {
            return Ok(());
        }
        let mut sim = self.fork();
        sim.set_time(unlock.max(sim.now()));
        if sol_open && v.claimed_bitmap & 1 == 0 {
            let h = sim.heirs[0].insecure_clone();
            let to = sim.bank;
            let ix = sim.claim_ix(&h.pubkey(), &to);
            prop_assert!(sim.send(ix, &[&h]).is_ok(), "heir 0 cannot claim SOL");
            if v.status == VaultStatus::Active {
                sim.first_claim_at = Some(sim.now());
            }
            if v.claimed_bitmap == 0 {
                sim.sol_first = Some(sim.now());
            }
        }
        if tok_open {
            let t = sim.tvault();
            let fresh_share = t.as_ref().map(|t| t.claimed_bitmap & 1 == 0).unwrap_or(true);
            if fresh_share {
                let r = sim.heir_takes_tokens(0);
                prop_assert!(r.is_ok(), "heir 0 cannot claim tokens: {:?}\nsteps: {:?}", r, self.steps);
            }
        }
        let t_first = sim.tvault().map(|t| t.first_claim_at).unwrap_or(0);
        sim.set_time(sim.deadline().max(t_first + WINDOW).max(sim.now()));
        let v2 = sim.vault().unwrap();
        if v2.status == VaultStatus::Claiming {
            let ix = sim.sweep_ix(&v2);
            let r = sim.send(ix, &[]);
            prop_assert!(r.is_ok(), "SOL can never settle after the deadline: {:?}\nsteps: {:?}", r, self.steps);
            prop_assert_eq!(sim.vault().unwrap().status, VaultStatus::Settled);
        }
        if let Some(t2) = sim.tvault() {
            if t2.status != VaultStatus::Settled && !t2.swept {
                let ix = sim.tsweep_ix(&v2, &t2);
                let r = sim.send(ix, &[]);
                prop_assert!(r.is_ok(), "token sweep fails after the deadline: {:?}\nsteps: {:?}", r, self.steps);
            }
            if sim.tvault().unwrap().pending[0] > 0 {
                let r = sim.heir_takes_tokens(0);
                prop_assert!(r.is_ok(), "heir 0 cannot pull its pending tokens: {:?}\nsteps: {:?}", r, self.steps);
            }
            let t3 = sim.tvault().unwrap();
            prop_assert_eq!(t3.pending[0], 0);
            if t3.status != VaultStatus::Settled {
                // Only heirs who never came back are still owed; nothing went to the owner.
                prop_assert!(t3.pending.iter().any(|&x| x > 0), "open token vault with nothing pending after the sweep");
                return Ok(());
            }
            let p = sim.payer.pubkey();
            let r = sim.send(sim.tclose_ix(&p), &[]);
            prop_assert!(r.is_ok(), "token vault cannot close after the sweep: {:?}\nsteps: {:?}", r, self.steps);
        }
        let r = sim.send(sim.close_ix(), &[]);
        prop_assert!(r.is_ok(), "vault cannot close after the sweeps: {:?}\nsteps: {:?}", r, self.steps);
        Ok(())
    }

    fn fork(&self) -> World {
        World {
            svm: self.svm.clone(),
            payer: self.payer.insecure_clone(),
            bank: self.bank,
            owner: self.owner.insecure_clone(),
            relay: self.relay.insecure_clone(),
            guardian: self.guardian.insecure_clone(),
            stranger: self.stranger.insecure_clone(),
            heirs: self.heirs.iter().map(|k| k.insecure_clone()).collect(),
            paid: self.paid.clone(),
            stray_after_snapshot: self.stray_after_snapshot,
            last_pause_at: self.last_pause_at,
            first_claim_at: self.first_claim_at,
            sol_first: self.sol_first,
            frozen: self.frozen.clone(),
            outsiders_start: self.outsiders_start,
            steps: vec![],
            bank_token: self.bank_token,
            ata_mask: self.ata_mask,
            frozen_mask: self.frozen_mask,
            t_paid: self.t_paid.clone(),
            t_left: self.t_left,
            t_total: self.t_total,
            t_pending: self.t_pending.clone(),
            t_first: self.t_first,
            t_after_settle: self.t_after_settle,
        }
    }
}

impl World {
    /// The model's own SOL claim deadline: one window after the first SOL claim (F8). With no
    /// SOL claim yet the SOL sweep is refused anyway (F6).
    fn deadline(&self) -> i64 {
        self.sol_first.map(|t| t + WINDOW).unwrap_or(i64::MAX)
    }
}

const WINDOW: i64 = 365 * 24 * 3600;

/// Successful instructions by kind, to show the fuzzer reaches every path.
static OK: [AtomicU64; 18] = [const { AtomicU64::new(0) }; 18];
static STEPS: AtomicU64 = AtomicU64::new(0);
/// Audit paths reached (successful steps): a claim that created the record (F2), a pull of a
/// pending amount (F3), a sweep that left something pending (F3), a close of an empty record
/// after claims started (F4), dust into a vault ATA that had no record.
static PATHS: [AtomicU64; 6] = [const { AtomicU64::new(0) }; 6];
const PATH_NAMES: [&str; 6] =
    ["claim_new_record", "pull_pending", "sweep_left_pending", "close_empty", "dust_no_record", "sol_first_after_token"];
fn hit(i: usize) {
    PATHS[i].fetch_add(1, Ordering::Relaxed);
}
const NAMES: [&str; 18] = [
    "deposit", "withdraw", "heartbeat", "pause", "claim", "update", "guide", "advance", "stray", "cancel",
    "sweep", "close", "t_deposit", "t_withdraw", "t_claim", "t_sweep", "t_close", "t_stray",
];

fn kind(op: &Op) -> usize {
    match op {
        Op::Deposit(_) => 0,
        Op::Withdraw(_) => 1,
        Op::Heartbeat(_) => 2,
        Op::Pause(..) => 3,
        Op::Claim(..) => 4,
        Op::Update { .. } => 5,
        Op::SetGuide(_) => 6,
        Op::Advance(_) => 7,
        Op::Stray(_) => 8,
        Op::Cancel => 9,
        Op::Sweep => 10,
        Op::CloseSettled => 11,
        Op::TDeposit(_) => 12,
        Op::TWithdraw(_) => 13,
        Op::TClaim(..) => 14,
        Op::TSweep => 15,
        Op::TClose(_) => 16,
        Op::TStray(_) => 17,
        Op::TWithdrawAll => 13,
    }
}

/// The token endgame, biased toward the audit paths: claims to awkward recipients, dust from a
/// third party, year-long jumps, sweeps and closes.
fn endgame_op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        24 => ((0u8..6), prop_oneof![2 => Just(0u8), 2 => Just(1u8), 1 => Just(2u8)]).prop_map(|(i, r)| Op::TClaim(i, r)),
        10 => ((0u8..6), (0u8..3)).prop_map(|(i, r)| Op::Claim(i, r)),
        10 => prop_oneof![1u64..1_000, 1u64..=1_000_000_000].prop_map(Op::TStray),
        8 => prop_oneof![Just(400 * 24 * 3600), 0i64..=5_000].prop_map(Op::Advance),
        10 => Just(Op::TSweep),
        6 => Just(Op::Sweep),
        8 => any::<bool>().prop_map(Op::TClose),
        4 => Just(Op::CloseSettled),
        2 => Just(Op::Cancel),
        4 => prop_oneof![1u64..1_000, 1u64..=1_000_000_000_000].prop_map(Op::TDeposit),
        3 => prop_oneof![1u64..1_000, 1u64..=1_000_000_000_000].prop_map(Op::TWithdraw),
        3 => Just(Op::TWithdrawAll),
    ]
}

fn run_sequences<S: Strategy<Value = Op>>(label: &str, ops: S) {
    for c in OK.iter().chain(PATHS.iter()) {
        c.store(0, Ordering::Relaxed);
    }
    STEPS.store(0, Ordering::Relaxed);
    // PROPTEST_CASES overrides the case count (default 256).
    let config = ProptestConfig { failure_persistence: None, ..ProptestConfig::default() };
    let cases = config.cases;
    let started = std::time::Instant::now();
    let mut runner = proptest::test_runner::TestRunner::new(config);
    let strategy = (setup_strategy(), proptest::collection::vec(ops, 1..60));
    let result = runner.run(&strategy, |(setup, ops)| {
        let mut w = World::new(&setup);
        w.check_liveness()?;
        for op in &ops {
            let snap = |w: &World| {
                [w.vault_key(), tvault_pda(&w.vault_key()), w.vault_ata()]
                    .map(|k| w.svm.get_account(&k).map(|a| (a.lamports, a.data.clone())))
            };
            let before = snap(&w);
            w.step(op)?;
            STEPS.fetch_add(1, Ordering::Relaxed);
            let after = snap(&w);
            if before != after || matches!(op, Op::Advance(_)) {
                OK[kind(op)].fetch_add(1, Ordering::Relaxed);
            }
        }
        Ok(())
    });
    let stats: Vec<String> =
        NAMES.iter().zip(OK.iter()).map(|(n, c)| format!("{n}={}", c.load(Ordering::Relaxed))).collect();
    let paths: Vec<String> =
        PATH_NAMES.iter().zip(PATHS.iter()).map(|(n, c)| format!("{n}={}", c.load(Ordering::Relaxed))).collect();
    eprintln!(
        "fuzz ({label}): {cases} cases, {} steps, {:.1}s; state-changing steps by kind: {}; audit paths: {}",
        STEPS.load(Ordering::Relaxed),
        started.elapsed().as_secs_f64(),
        stats.join(" "),
        paths.join(" ")
    );
    if let Err(e) = result {
        panic!("{e}");
    }
}

#[test]
fn random_instruction_sequences_keep_invariants() {
    // One test, two phases in turn (the counters are shared).
    run_sequences("all instructions", op_strategy());
    run_sequences("token endgame", endgame_op_strategy());
}

#[test]
fn shares_from_always_sums_to_full() {
    for seed in 0..5_000u64 {
        for n in 1..=5 {
            let s = shares_from(seed, n);
            assert_eq!(s.iter().map(|x| *x as u32).sum::<u32>(), 10_000);
            assert!(s.iter().all(|x| *x > 0));
        }
    }
}
