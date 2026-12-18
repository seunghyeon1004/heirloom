//! USDC next to SOL. One allowlisted mint (classic SPL Token), held in the associated token
//! account of the vault PDA, with its own claim accounting in a `TokenVault` PDA. The parent
//! `Vault` decides everything about time and roles: the unlock, the heirs and their shares,
//! the first-claim moment and the claim deadline are the same for SOL and tokens.
use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::{get_associated_token_address, AssociatedToken},
    token::{self, spl_token, CloseAccount, Mint, Token, TokenAccount, TransferChecked},
};

use crate::{
    constants::*,
    error::HeirloomError,
    instructions::{claim::begin_claiming, deposit::touch},
    state::*,
};

fn vault_signer_transfer<'info>(
    token_program: &Program<'info, Token>,
    vault: &Account<'info, Vault>,
    from: &Account<'info, TokenAccount>,
    mint: &Account<'info, Mint>,
    to: AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    let owner = vault.owner;
    let seeds: &[&[u8]] = &[VAULT_SEED, owner.as_ref(), &[vault.bump]];
    token::transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked {
                from: from.to_account_info(),
                mint: mint.to_account_info(),
                to,
                authority: vault.to_account_info(),
            },
            &[seeds],
        ),
        amount,
        mint.decimals,
    )
}

// ---------------------------------------------------------------- deposit

#[derive(Accounts)]
pub struct TokenDeposit<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner,
        constraint = vault.status == VaultStatus::Active @ HeirloomError::VaultNotActive,
    )]
    pub vault: Account<'info, Vault>,
    #[account(address = USDC_MINT @ HeirloomError::MintNotAllowed)]
    pub mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + TokenVault::INIT_SPACE,
        seeds = [TVAULT_SEED, vault.key().as_ref(), mint.key().as_ref()],
        bump,
    )]
    pub token_vault: Account<'info, TokenVault>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = owner)]
    pub owner_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_token_deposit(ctx: Context<TokenDeposit>, amount: u64) -> Result<()> {
    require!(amount > 0, HeirloomError::ZeroAmount);
    let tv = &mut ctx.accounts.token_vault;
    if tv.vault == Pubkey::default() {
        // Freshly created by init_if_needed.
        tv.vault = ctx.accounts.vault.key();
        tv.mint = ctx.accounts.mint.key();
        tv.status = VaultStatus::Active;
        tv.claimed_bitmap = 0;
        tv.claim_snapshot = 0;
        tv.claimed_total = 0;
        tv.bump = ctx.bumps.token_vault;
    }
    // Always true while the parent is Active; checked anyway.
    require!(tv.status == VaultStatus::Active, HeirloomError::VaultNotActive);
    token::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.owner_token.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.vault_token.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        amount,
        ctx.accounts.mint.decimals,
    )?;
    let now = Clock::get()?.unix_timestamp;
    touch(&mut ctx.accounts.vault, now);
    emit!(TokenDeposited { vault: ctx.accounts.vault.key(), mint: ctx.accounts.mint.key(), amount });
    Ok(())
}

// ---------------------------------------------------------------- withdraw

#[derive(Accounts)]
pub struct TokenWithdraw<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, owner.key().as_ref()],
        bump = vault.bump,
        has_one = owner,
        constraint = vault.status == VaultStatus::Active @ HeirloomError::VaultNotActive,
    )]
    pub vault: Account<'info, Vault>,
    #[account(address = USDC_MINT @ HeirloomError::MintNotAllowed)]
    pub mint: Account<'info, Mint>,
    #[account(
        seeds = [TVAULT_SEED, vault.key().as_ref(), mint.key().as_ref()],
        bump = token_vault.bump,
    )]
    pub token_vault: Account<'info, TokenVault>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = owner)]
    pub owner_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_token_withdraw(ctx: Context<TokenWithdraw>, amount: u64) -> Result<()> {
    require!(amount > 0, HeirloomError::ZeroAmount);
    require!(amount <= ctx.accounts.vault_token.amount, HeirloomError::InsufficientFunds);
    let a = &ctx.accounts;
    vault_signer_transfer(&a.token_program, &a.vault, &a.vault_token, &a.mint, a.owner_token.to_account_info(), amount)?;
    let now = Clock::get()?.unix_timestamp;
    touch(&mut ctx.accounts.vault, now);
    emit!(TokenWithdrawn { vault: ctx.accounts.vault.key(), mint: ctx.accounts.mint.key(), amount });
    Ok(())
}

// ---------------------------------------------------------------- claim

#[derive(Accounts)]
pub struct TokenClaim<'info> {
    /// The heir claiming their token share. Must sign.
    pub heir: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, Vault>,
    #[account(address = USDC_MINT @ HeirloomError::MintNotAllowed)]
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [TVAULT_SEED, vault.key().as_ref(), mint.key().as_ref()],
        bump = token_vault.bump,
    )]
    pub token_vault: Account<'info, TokenVault>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_token: Account<'info, TokenAccount>,
    /// Where the heir wants the share: any token account of this mint except the vault's own.
    /// Usually the heir's ATA (created in the same transaction); the heir's signature
    /// authorizes another one, for example if the heir's ATA is frozen.
    #[account(
        mut,
        token::mint = mint,
        constraint = recipient_token.key() != vault_token.key() @ HeirloomError::InvalidRecipient,
    )]
    pub recipient_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_token_claim(ctx: Context<TokenClaim>) -> Result<()> {
    let heir_key = ctx.accounts.heir.key();
    let now = Clock::get()?.unix_timestamp;
    let sol_available = withdrawable(&ctx.accounts.vault.to_account_info())?;
    let balance = ctx.accounts.vault_token.amount;

    let vault = &mut ctx.accounts.vault;
    let idx = vault.heir_index(&heir_key).ok_or(HeirloomError::NotHeir)?;
    let share_bps = vault.heirs[idx].share_bps;
    let full = full_bitmap(vault.heirs.len());
    // The first claim of any asset ends the owner's control of every asset.
    begin_claiming(vault, sol_available, now)?;

    let tv = &mut ctx.accounts.token_vault;
    require!(tv.status != VaultStatus::Settled, HeirloomError::VaultSettled);
    let bit = 1u8 << idx;
    require!(tv.claimed_bitmap & bit == 0, HeirloomError::AlreadyClaimed);
    if tv.status == VaultStatus::Active {
        tv.status = VaultStatus::Claiming;
        tv.claim_snapshot = balance;
    }
    tv.claimed_bitmap |= bit;
    let settled = tv.claimed_bitmap & full == full;
    let amount = if settled {
        // Last heir takes everything left: rounding dust and tokens sent after the snapshot.
        balance
    } else {
        let share = (tv.claim_snapshot as u128)
            .checked_mul(share_bps as u128)
            .ok_or(HeirloomError::Overflow)?
            / TOTAL_BPS as u128;
        u64::try_from(share).map_err(|_| HeirloomError::Overflow)?.min(balance)
    };
    tv.claimed_total = tv.claimed_total.checked_add(amount).ok_or(HeirloomError::Overflow)?;
    if settled {
        tv.status = VaultStatus::Settled;
    }

    if amount > 0 {
        let a = &ctx.accounts;
        vault_signer_transfer(&a.token_program, &a.vault, &a.vault_token, &a.mint, a.recipient_token.to_account_info(), amount)?;
    }
    emit!(TokenClaimed {
        vault: ctx.accounts.vault.key(),
        mint: ctx.accounts.mint.key(),
        heir: heir_key,
        amount,
        settled,
        recipient: ctx.accounts.recipient_token.key(),
    });
    Ok(())
}

// ---------------------------------------------------------------- sweep

/// Permissionless crank, the token twin of `sweep_unclaimed`. After the claim deadline (one
/// year after the first claim of any asset) splits the token balance among the heirs who
/// claimed tokens, pro rata, and settles the token vault. Remaining accounts: the associated
/// token accounts of exactly those heirs, in heir order, writable. A payee whose ATA is
/// missing, frozen or not theirs is skipped; the amount stays for `close_token_vault`.
#[derive(Accounts)]
pub struct TokenSweepUnclaimed<'info> {
    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref()],
        bump = vault.bump,
        constraint = vault.status != VaultStatus::Active @ HeirloomError::NotClaiming,
    )]
    pub vault: Account<'info, Vault>,
    #[account(address = USDC_MINT @ HeirloomError::MintNotAllowed)]
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [TVAULT_SEED, vault.key().as_ref(), mint.key().as_ref()],
        bump = token_vault.bump,
        constraint = token_vault.status != VaultStatus::Settled @ HeirloomError::VaultSettled,
    )]
    pub token_vault: Account<'info, TokenVault>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Whether `info` is an initialized, unfrozen classic token account of `mint` owned by `owner`.
fn token_payable(info: &AccountInfo, mint: &Pubkey, owner: &Pubkey) -> bool {
    use anchor_lang::solana_program::program_pack::Pack;
    if info.owner != &token::ID {
        return false;
    }
    let Ok(data) = info.try_borrow_data() else { return false };
    match spl_token::state::Account::unpack(&data) {
        Ok(acc) => acc.mint == *mint && acc.owner == *owner && acc.state == spl_token::state::AccountState::Initialized,
        Err(_) => false,
    }
}

pub fn handle_token_sweep_unclaimed<'info>(ctx: Context<'info, TokenSweepUnclaimed<'info>>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let vault = &ctx.accounts.vault;
    require!(now >= claim_deadline(vault)?, HeirloomError::ClaimWindowOpen);
    let mint = ctx.accounts.mint.key();
    let available = ctx.accounts.vault_token.amount;
    let tv = &ctx.accounts.token_vault;

    let claimed: Vec<usize> = (0..vault.heirs.len()).filter(|i| tv.claimed_bitmap & (1u8 << i) != 0).collect();
    let accounts = ctx.remaining_accounts;
    require!(
        accounts.len() == claimed.len()
            && claimed.iter().zip(accounts.iter()).all(|(&i, a)| {
                a.key() == get_associated_token_address(&vault.heirs[i].key, &mint) && a.is_writable
            }),
        HeirloomError::WrongHeirAccounts
    );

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
        if amount > 0 && token_payable(&accounts[j], &mint, &vault.heirs[i].key) {
            paid = paid.checked_add(amount).ok_or(HeirloomError::Overflow)?;
            payouts.push((j, amount));
        }
    }

    let forfeited_bitmap = !tv.claimed_bitmap & full_bitmap(vault.heirs.len());
    let tv = &mut ctx.accounts.token_vault;
    tv.claimed_bitmap |= forfeited_bitmap;
    tv.claimed_total = tv.claimed_total.checked_add(paid).ok_or(HeirloomError::Overflow)?;
    tv.status = VaultStatus::Settled;

    for (j, amount) in payouts {
        let a = &ctx.accounts;
        vault_signer_transfer(&a.token_program, &a.vault, &a.vault_token, &a.mint, accounts[j].clone(), amount)?;
    }
    emit!(TokenUnclaimedSwept {
        vault: ctx.accounts.vault.key(),
        mint,
        amount: paid,
        undelivered: available - paid,
        forfeited_bitmap,
    });
    Ok(())
}

// ---------------------------------------------------------------- close

/// Closes the token vault and the vault's token account, returning their rent to the owner.
/// Any token balance left goes to the owner's associated token account (created if needed,
/// paid by the caller). Allowed for the owner while the vault is Active (that also counts as a
/// check-in), and for anyone once the token vault is Settled. `cancel` and `close_settled`
/// require this to have happened first.
#[derive(Accounts)]
pub struct CloseTokenVault<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref()],
        bump = vault.bump,
        has_one = owner,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: bound to `vault.owner` by `has_one`; receives rent and leftover tokens.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    #[account(address = USDC_MINT @ HeirloomError::MintNotAllowed)]
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [TVAULT_SEED, vault.key().as_ref(), mint.key().as_ref()],
        bump = token_vault.bump,
        close = owner,
    )]
    pub token_vault: Account<'info, TokenVault>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = caller,
        associated_token::mint = mint,
        associated_token::authority = owner,
        associated_token::token_program = token_program,
    )]
    pub owner_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_close_token_vault(ctx: Context<CloseTokenVault>) -> Result<()> {
    let by_owner_while_active =
        ctx.accounts.vault.status == VaultStatus::Active && ctx.accounts.caller.key() == ctx.accounts.vault.owner;
    require!(
        by_owner_while_active || ctx.accounts.token_vault.status == VaultStatus::Settled,
        HeirloomError::TokenVaultNotSettled
    );
    let left = ctx.accounts.vault_token.amount;
    {
        let a = &ctx.accounts;
        if left > 0 {
            vault_signer_transfer(&a.token_program, &a.vault, &a.vault_token, &a.mint, a.owner_token.to_account_info(), left)?;
        }
        let owner = a.vault.owner;
        let seeds: &[&[u8]] = &[VAULT_SEED, owner.as_ref(), &[a.vault.bump]];
        token::close_account(CpiContext::new_with_signer(
            a.token_program.key(),
            CloseAccount {
                account: a.vault_token.to_account_info(),
                destination: a.owner.to_account_info(),
                authority: a.vault.to_account_info(),
            },
            &[seeds],
        ))?;
    }
    if by_owner_while_active {
        let now = Clock::get()?.unix_timestamp;
        touch(&mut ctx.accounts.vault, now);
    }
    emit!(TokenVaultClosed { vault: ctx.accounts.vault.key(), mint: ctx.accounts.mint.key(), returned: left });
    Ok(())
}
