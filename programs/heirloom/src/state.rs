use anchor_lang::prelude::*;

use crate::{constants::*, error::HeirloomError};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub struct Heir {
    pub key: Pubkey,
    pub share_bps: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum VaultStatus {
    /// Owner is in control. Funds can be deposited and withdrawn.
    Active,
    /// At least one heir has claimed. Owner and guardian powers are gone.
    Claiming,
    /// Every heir has claimed.
    Settled,
}

/// One inheritance vault per owner. Holds native SOL as lamports above its
/// rent-exempt minimum. PDA seeds: ["vault", owner].
#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub owner: Pubkey,
    /// Key allowed to call `heartbeat` only (defaults to the owner).
    pub heartbeat_authority: Pubkey,
    /// Optional key that may delay the unlock (bounded), never move funds.
    pub guardian: Option<Pubkey>,
    #[max_len(5)]
    pub heirs: Vec<Heir>,
    pub checkin_interval_secs: i64,
    pub grace_period_secs: i64,
    pub last_heartbeat: i64,
    pub created_at: i64,
    // While Active: end of the guardian pause (0 = none).
    // From the first claim on: the time of that first claim, which is the
    // moment the vault actually unlocked. If a token claim came first, the
    // first SOL claim moves it to its own time: the SOL claim window counts
    // from it (F8). Reusing the field keeps the
    // 371-byte layout of vaults already on devnet; `unlock_at` is unaffected
    // because the first claim can only happen at or after it.
    // (Plain comments: Anchor's IDL would copy doc comments onto the
    // same-named field of the GuardianPaused event.)
    pub paused_until: i64,
    pub pauses_used: u8,
    pub status: VaultStatus,
    /// Bit i set = heirs[i] has claimed.
    pub claimed_bitmap: u8,
    /// Withdrawable balance frozen at the first claim; shares are computed on it.
    pub claim_snapshot: u64,
    pub claimed_total: u64,
    /// SHA-256 of the off-chain handoff guide (all zero = none).
    pub guide_hash: [u8; 32],
    pub bump: u8,
}

/// USDC held for a vault. PDA seeds: ["tvault", vault, mint]. The tokens sit in the
/// associated token account of the vault PDA; this account only keeps the claim accounting,
/// so `Vault` (and the 371-byte vaults already on devnet) stays unchanged.
#[account]
#[derive(InitSpace)]
pub struct TokenVault {
    pub vault: Pubkey,
    pub mint: Pubkey,
    /// Active until the first token claim, Claiming after it, Settled when every share is done.
    pub status: VaultStatus,
    /// Bit i set = vault.heirs[i] has claimed (or forfeited) their token share.
    pub claimed_bitmap: u8,
    /// Token balance frozen at the first token claim; shares are computed on it.
    pub claim_snapshot: u64,
    pub claimed_total: u64,
    pub bump: u8,
    /// Time of the first token claim on this record; the token sweep opens one claim window
    /// after it (never earlier than the vault's own deadline, since claims need the unlock).
    pub first_claim_at: i64,
    /// Set by `token_sweep_unclaimed`; it runs once.
    pub swept: bool,
    /// Amount the sweep owed heir i but could not deliver (ATA missing, frozen or not theirs).
    /// The heir takes it with `token_claim`. The token vault settles when all are zero.
    pub pending: [u64; MAX_HEIRS as usize],
}

impl Vault {
    /// Earliest unix time at which heirs may claim.
    pub fn unlock_at(&self) -> Result<i64> {
        let by_timer = self
            .last_heartbeat
            .checked_add(self.checkin_interval_secs)
            .and_then(|t| t.checked_add(self.grace_period_secs))
            .ok_or(HeirloomError::Overflow)?;
        Ok(by_timer.max(self.paused_until))
    }

    pub fn heir_index(&self, key: &Pubkey) -> Option<usize> {
        self.heirs.iter().position(|h| h.key == *key)
    }

    pub fn all_claimed(&self) -> bool {
        let full = full_bitmap(self.heirs.len());
        self.claimed_bitmap & full == full
    }
}

/// Bitmap with one bit set per heir.
pub fn full_bitmap(n: usize) -> u8 {
    if n >= 8 {
        u8::MAX
    } else {
        (1u8 << n) - 1
    }
}

/// End of the SOL claim window: after this, unclaimed SOL shares can be swept to
/// the heirs who claimed SOL. Only meaningful once a SOL claim exists, when
/// `unlock_at()` is frozen at the first SOL claim time (see `paused_until`).
pub fn claim_deadline(vault: &Vault) -> Result<i64> {
    vault
        .unlock_at()?
        .checked_add(CLAIM_WINDOW_SECS)
        .ok_or_else(|| HeirloomError::Overflow.into())
}

/// Whether crediting `amount` lamports leaves `info` in a state the runtime
/// accepts (rent-exempt), so a payout cannot abort the whole transaction.
pub fn can_receive(info: &AccountInfo, amount: u64, rent: &Rent) -> bool {
    if info.executable {
        return false;
    }
    if amount == 0 {
        return true;
    }
    match info.lamports().checked_add(amount) {
        Some(after) => after >= rent.minimum_balance(info.data_len()),
        None => false,
    }
}

pub fn validate_heirs(heirs: &[Heir], owner: &Pubkey, vault: &Pubkey) -> Result<()> {
    require!(
        !heirs.is_empty() && heirs.len() <= MAX_HEIRS as usize,
        HeirloomError::InvalidHeirCount
    );
    let mut sum: u32 = 0;
    for (i, h) in heirs.iter().enumerate() {
        require!(h.share_bps > 0, HeirloomError::ZeroShare);
        require!(
            h.key != Pubkey::default() && h.key != *owner && h.key != *vault,
            HeirloomError::InvalidHeir
        );
        // A key off the ed25519 curve (any PDA) has no private key and could
        // never sign a claim.
        require!(
            h.key.is_on_curve(),
            HeirloomError::InvalidHeir
        );
        require!(
            !heirs[..i].iter().any(|o| o.key == h.key),
            HeirloomError::DuplicateHeir
        );
        sum = sum.checked_add(h.share_bps as u32).ok_or(HeirloomError::Overflow)?;
    }
    require!(sum == TOTAL_BPS as u32, HeirloomError::SharesNotFull);
    Ok(())
}

pub fn validate_timing(interval: i64, grace: i64) -> Result<()> {
    require!(
        (MIN_INTERVAL_SECS..=MAX_INTERVAL_SECS).contains(&interval),
        HeirloomError::InvalidInterval
    );
    require!((0..=MAX_GRACE_SECS).contains(&grace), HeirloomError::InvalidGrace);
    Ok(())
}

/// Lamports above the rent-exempt minimum.
pub fn withdrawable(info: &AccountInfo) -> Result<u64> {
    let min = Rent::get()?.minimum_balance(info.data_len());
    Ok(info.lamports().saturating_sub(min))
}

#[event]
pub struct VaultCreated {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub heirs: u8,
    pub checkin_interval_secs: i64,
    pub grace_period_secs: i64,
}

#[event]
pub struct Deposited {
    pub vault: Pubkey,
    pub amount: u64,
}

#[event]
pub struct Withdrawn {
    pub vault: Pubkey,
    pub amount: u64,
}

#[event]
pub struct Heartbeat {
    pub vault: Pubkey,
    pub signer: Pubkey,
    pub at: i64,
}

#[event]
pub struct ConfigUpdated {
    pub vault: Pubkey,
}

#[event]
pub struct GuideHashSet {
    pub vault: Pubkey,
    pub guide_hash: [u8; 32],
}

#[event]
pub struct GuardianPaused {
    pub vault: Pubkey,
    // While Active: end of the guardian pause (0 = none).
    // From the first claim on: the time of that first claim, which is the
    // moment the vault actually unlocked. Reusing the field keeps the
    // 371-byte layout of vaults already on devnet; `unlock_at` is unaffected
    // because the first claim can only happen at or after it.
    // (Plain comments: Anchor's IDL would copy doc comments onto the
    // same-named field of the GuardianPaused event.)
    pub paused_until: i64,
    pub pauses_used: u8,
}

#[event]
pub struct Claimed {
    pub vault: Pubkey,
    pub heir: Pubkey,
    pub amount: u64,
    pub settled: bool,
    /// Account that received the share (the heir's wallet unless it named another).
    pub recipient: Pubkey,
}

#[event]
pub struct VaultCancelled {
    pub vault: Pubkey,
    pub returned: u64,
}

#[event]
pub struct UnclaimedSwept {
    pub vault: Pubkey,
    /// Lamports paid out to claimed heirs.
    pub amount: u64,
    /// Lamports left in the vault because a payee's wallet could not take them.
    pub undelivered: u64,
    /// Heirs (bit i = heirs[i]) whose shares were forfeited at the deadline.
    pub forfeited_bitmap: u8,
}

#[event]
pub struct VaultClosed {
    pub vault: Pubkey,
    pub returned: u64,
}

#[event]
pub struct TokenDeposited {
    pub vault: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
}

#[event]
pub struct TokenWithdrawn {
    pub vault: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
}

#[event]
pub struct TokenClaimed {
    pub vault: Pubkey,
    pub mint: Pubkey,
    pub heir: Pubkey,
    pub amount: u64,
    pub settled: bool,
    pub recipient: Pubkey,
}

#[event]
pub struct TokenUnclaimedSwept {
    pub vault: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    /// Owed to payees the sweep could not pay; kept for them in `pending`.
    pub undelivered: u64,
    pub forfeited_bitmap: u8,
}

#[event]
pub struct TokenVaultClosed {
    pub vault: Pubkey,
    pub mint: Pubkey,
    /// Tokens sent to the owner's token account on close.
    pub returned: u64,
}
