use anchor_lang::prelude::*;

use crate::{constants::*, error::HeirloomError, state::*};

/// Permissionless crank. After the claim deadline, splits everything left in
/// the vault among the heirs who already claimed, pro rata to their shares,
/// and settles the vault. Heirs who never claimed forfeit their shares.
/// A portion that cannot be delivered stays in the vault for `close_settled`.
///
/// Remaining accounts: exactly the heirs whose claimed bit is set, in heir
/// order, writable. Payouts go to those heir keys only, never to the caller.
#[derive(Accounts)]
pub struct SweepUnclaimed<'info> {
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref()],
        bump = vault.bump,
        constraint = vault.status == VaultStatus::Claiming @ HeirloomError::NotClaiming,
    )]
    pub vault: Account<'info, Vault>,
}

pub fn handle_sweep_unclaimed<'info>(ctx: Context<'info, SweepUnclaimed<'info>>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let rent = Rent::get()?;
    let available = withdrawable(&ctx.accounts.vault.to_account_info())?;
    let vault = &mut ctx.accounts.vault;
    require!(now >= claim_deadline(vault)?, HeirloomError::ClaimWindowOpen);
    // With no SOL claim at all (heirs claimed only tokens) there is nobody to sweep to, and
    // settling would hand the SOL to the owner on close. It stays claimable instead.
    require!(vault.claimed_bitmap != 0, HeirloomError::NoClaimsYet);

    // Claimed heirs, in order, must match the remaining accounts one for one.
    let claimed: Vec<usize> = (0..vault.heirs.len())
        .filter(|i| vault.claimed_bitmap & (1u8 << i) != 0)
        .collect();
    let accounts = ctx.remaining_accounts;
    require!(
        accounts.len() == claimed.len()
            && claimed
                .iter()
                .zip(accounts.iter())
                .all(|(&i, a)| a.key() == vault.heirs[i].key && a.is_writable),
        HeirloomError::WrongHeirAccounts
    );

    // Split pro rata over ALL claimed heirs; the last one gets the rounding
    // remainder. Amounts never depend on anyone's wallet balance, so a co-heir
    // gains nothing by choosing when to sweep. A portion the payee's wallet
    // cannot take (empty wallet, amount below its rent minimum) is not paid
    // and stays in the vault; `close_settled` returns it to the owner with the
    // rent. The sweep itself never fails for rent reasons.
    let weight: u128 = claimed.iter().map(|&i| vault.heirs[i].share_bps as u128).sum();
    let mut payouts: Vec<(usize, u64)> = Vec::with_capacity(claimed.len());
    let mut given: u64 = 0;
    let mut paid: u64 = 0;
    for (j, &i) in claimed.iter().enumerate() {
        let amount = if j + 1 == claimed.len() {
            available - given
        } else {
            let a = (available as u128)
                .checked_mul(vault.heirs[i].share_bps as u128)
                .ok_or(HeirloomError::Overflow)?
                / weight;
            u64::try_from(a).map_err(|_| HeirloomError::Overflow)?
        };
        given = given.checked_add(amount).ok_or(HeirloomError::Overflow)?;
        if amount > 0 && can_receive(&accounts[j], amount, &rent) {
            paid = paid.checked_add(amount).ok_or(HeirloomError::Overflow)?;
            payouts.push((j, amount));
        }
    }

    let forfeited_bitmap = !vault.claimed_bitmap & full_bitmap(vault.heirs.len());
    vault.claimed_bitmap |= forfeited_bitmap;
    vault.claimed_total = vault
        .claimed_total
        .checked_add(paid)
        .ok_or(HeirloomError::Overflow)?;
    vault.status = VaultStatus::Settled;

    for (j, amount) in payouts {
        ctx.accounts.vault.sub_lamports(amount)?;
        accounts[j].add_lamports(amount)?;
    }
    emit!(UnclaimedSwept {
        vault: ctx.accounts.vault.key(),
        amount: paid,
        undelivered: available - paid,
        forfeited_bitmap,
    });
    Ok(())
}
