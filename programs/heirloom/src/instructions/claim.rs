use anchor_lang::prelude::*;

use crate::{constants::*, error::HeirloomError, state::*};

#[derive(Accounts)]
pub struct Claim<'info> {
    /// The heir claiming their share. Must sign; does not need any lamports.
    pub heir: Signer<'info>,
    /// Where the heir wants the share paid. Usually the heir's own wallet; a
    /// brand-new heir wallet whose share is below the rent-exempt minimum can
    /// name any funded account instead (for example the fee payer), so a tiny
    /// share can always be claimed. The heir's signature authorizes the choice.
    /// CHECK: any writable account except the vault; only lamports are credited.
    #[account(mut, constraint = recipient.key() != vault.key() @ HeirloomError::InvalidRecipient)]
    pub recipient: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, Vault>,
}

pub fn handle_claim(ctx: Context<Claim>) -> Result<()> {
    let heir_key = ctx.accounts.heir.key();
    let vault_info = ctx.accounts.vault.to_account_info();
    let available = withdrawable(&vault_info)?;
    let now = Clock::get()?.unix_timestamp;

    let vault = &mut ctx.accounts.vault;
    require!(vault.status != VaultStatus::Settled, HeirloomError::VaultSettled);
    let idx = vault.heir_index(&heir_key).ok_or(HeirloomError::NotHeir)?;
    let bit = 1u8 << idx;
    require!(vault.claimed_bitmap & bit == 0, HeirloomError::AlreadyClaimed);
    begin_claiming(vault, available, now)?;
    if vault.claimed_bitmap == 0 {
        // First SOL claim: the SOL claim window counts from now, so co-heirs always get a full
        // window after it, even if a token claim started the claiming long before (F8). When SOL
        // is claimed first (always, on vaults without tokens) begin_claiming already set it to now.
        vault.paused_until = now;
    }

    // Effects before interactions: mark claimed first.
    vault.claimed_bitmap |= bit;
    let settled = vault.all_claimed();
    let amount = if settled {
        // Last heir sweeps everything above rent (rounding dust and any stray transfers).
        available
    } else {
        let share = (vault.claim_snapshot as u128)
            .checked_mul(vault.heirs[idx].share_bps as u128)
            .ok_or(HeirloomError::Overflow)?
            / TOTAL_BPS as u128;
        u64::try_from(share).map_err(|_| HeirloomError::Overflow)?.min(available)
    };
    vault.claimed_total = vault
        .claimed_total
        .checked_add(amount)
        .ok_or(HeirloomError::Overflow)?;
    if settled {
        vault.status = VaultStatus::Settled;
    }

    let recipient = ctx.accounts.recipient.to_account_info();
    require!(!recipient.executable, HeirloomError::InvalidRecipient);
    // Fail with a clear, retryable error instead of the runtime's opaque
    // InsufficientFundsForRent: the heir can resend naming a funded recipient.
    require!(
        can_receive(&recipient, amount, &Rent::get()?),
        HeirloomError::RecipientNotRentExempt
    );
    if amount > 0 {
        ctx.accounts.vault.sub_lamports(amount)?;
        recipient.add_lamports(amount)?;
    }
    emit!(Claimed {
        vault: ctx.accounts.vault.key(),
        heir: heir_key,
        amount,
        settled,
        recipient: ctx.accounts.recipient.key(),
    });
    Ok(())
}

/// Checks the unlock and, on the first claim of ANY asset (SOL or a token), moves the vault
/// to Claiming: the SOL pot is frozen so every SOL share is computed on the same base, and the
/// first-claim time is recorded (the claim deadline counts from it). From here on, owner and
/// guardian powers are gone for every asset at once.
pub fn begin_claiming(vault: &mut Vault, sol_available: u64, now: i64) -> Result<()> {
    require!(now >= vault.unlock_at()?, HeirloomError::StillLocked);
    if vault.status == VaultStatus::Active {
        vault.status = VaultStatus::Claiming;
        vault.claim_snapshot = sol_available;
        // `now >= unlock_at()` was checked above, so unlock_at() becomes `now`.
        vault.paused_until = now;
    }
    Ok(())
}
