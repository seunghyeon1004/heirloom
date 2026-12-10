use anchor_lang::prelude::*;

use crate::{constants::*, error::HeirloomError, state::*};

/// Permissionless. Once every share is settled, closes the vault and returns
/// its rent (plus anything sent to it after settlement) to the owner who paid
/// that rent. Frees the PDA so the owner could start a new vault.
#[derive(Accounts)]
pub struct CloseSettled<'info> {
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref()],
        bump = vault.bump,
        has_one = owner,
        constraint = vault.status == VaultStatus::Settled @ HeirloomError::VaultNotSettled,
        close = owner,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: bound to `vault.owner` by `has_one`; only receives lamports.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
}

pub fn handle_close_settled(ctx: Context<CloseSettled>) -> Result<()> {
    emit!(VaultClosed {
        vault: ctx.accounts.vault.key(),
        returned: ctx.accounts.vault.to_account_info().lamports(),
    });
    Ok(())
}
