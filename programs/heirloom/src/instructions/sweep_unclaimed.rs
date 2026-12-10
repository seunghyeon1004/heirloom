use anchor_lang::prelude::*;

use crate::{constants::*, error::HeirloomError, state::*};

/// Permissionless crank. After the claim deadline, splits everything left in
/// the vault among the heirs who already claimed, pro rata to their shares,
/// and settles the vault. Heirs who never claimed forfeit their shares.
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

    // Split pro rata among claimed heirs whose wallet can take the payout.
    // Dropping a heir only raises the others' payouts, so this settles in at
    // most `claimed.len()` rounds. A dropped heir's portion goes to the rest.
    let mut set: Vec<usize> = (0..claimed.len()).collect();
    let payouts = loop {
        let weight: u128 = set.iter().map(|&j| vault.heirs[claimed[j]].share_bps as u128).sum();
        let mut out = Vec::with_capacity(set.len());
        let mut given: u64 = 0;
        for (n, &j) in set.iter().enumerate() {
            let amount = if n + 1 == set.len() {
                available - given
            } else {
                let a = (available as u128)
                    .checked_mul(vault.heirs[claimed[j]].share_bps as u128)
                    .ok_or(HeirloomError::Overflow)?
                    / weight;
                u64::try_from(a).map_err(|_| HeirloomError::Overflow)?
            };
            given = given.checked_add(amount).ok_or(HeirloomError::Overflow)?;
            out.push((j, amount));
        }
        let keep: Vec<usize> = out
            .iter()
            .filter(|(j, a)| can_receive(&accounts[*j], *a, &rent))
            .map(|(j, _)| *j)
            .collect();
        if keep.len() == set.len() {
            break out;
        }
        require!(!keep.is_empty(), HeirloomError::RecipientNotRentExempt);
        set = keep;
    };

    let forfeited_bitmap = !vault.claimed_bitmap & full_bitmap(vault.heirs.len());
    vault.claimed_bitmap |= forfeited_bitmap;
    vault.claimed_total = vault
        .claimed_total
        .checked_add(available)
        .ok_or(HeirloomError::Overflow)?;
    vault.status = VaultStatus::Settled;

    for (j, amount) in payouts {
        if amount > 0 {
            ctx.accounts.vault.sub_lamports(amount)?;
            accounts[j].add_lamports(amount)?;
        }
    }
    emit!(UnclaimedSwept { vault: ctx.accounts.vault.key(), amount: available, forfeited_bitmap });
    Ok(())
}
