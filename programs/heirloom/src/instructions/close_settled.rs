use anchor_lang::prelude::*;

use anchor_spl::associated_token::get_associated_token_address;

use crate::{constants::*, error::HeirloomError, instructions::tokens::token_balance, state::*};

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
    /// CHECK: the token vault PDA for the allowlisted mint. Must hold no data: never
    /// created, or closed with `close_token_vault`, so no USDC is left behind.
    #[account(
        seeds = [TVAULT_SEED, vault.key().as_ref(), USDC_MINT.as_ref()],
        bump,
        constraint = token_vault.data_is_empty() @ HeirloomError::TokenVaultOpen,
    )]
    pub token_vault: UncheckedAccount<'info>,
    /// CHECK: the vault's associated token account for the allowlisted mint. It may not exist;
    /// if it does it must hold no tokens, so no USDC is left behind unreachable.
    #[account(
        address = get_associated_token_address(&vault.key(), &USDC_MINT),
        constraint = token_balance(&vault_token) == 0 @ HeirloomError::TokenBalanceInVault,
    )]
    pub vault_token: UncheckedAccount<'info>,
}

pub fn handle_close_settled(ctx: Context<CloseSettled>) -> Result<()> {
    emit!(VaultClosed {
        vault: ctx.accounts.vault.key(),
        returned: ctx.accounts.vault.to_account_info().lamports(),
    });
    Ok(())
}
