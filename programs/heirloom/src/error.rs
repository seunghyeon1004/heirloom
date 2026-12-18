use anchor_lang::prelude::*;

#[error_code]
pub enum HeirloomError {
    #[msg("A vault needs between 1 and 5 heirs")]
    InvalidHeirCount,
    #[msg("Every heir needs a share above zero")]
    ZeroShare,
    #[msg("Heir shares must add up to exactly 10000 basis points")]
    SharesNotFull,
    #[msg("The same heir is listed twice")]
    DuplicateHeir,
    #[msg("Heirs must be wallets that can sign: not the owner, the vault, the default key or an off-curve address")]
    InvalidHeir,
    #[msg("Check-in interval is out of range")]
    InvalidInterval,
    #[msg("Grace period is out of range")]
    InvalidGrace,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Not enough withdrawable balance in the vault")]
    InsufficientFunds,
    #[msg("Vault is no longer active: heirs have started claiming")]
    VaultNotActive,
    #[msg("Vault is fully settled")]
    VaultSettled,
    #[msg("Signer is not allowed to check in for this vault")]
    NotHeartbeatAuthority,
    #[msg("Signer is not the guardian of this vault")]
    NotGuardian,
    #[msg("Pause length is out of range")]
    InvalidPause,
    #[msg("Guardian has used all pauses for this check-in period")]
    TooManyPauses,
    #[msg("Signer is not an heir of this vault")]
    NotHeir,
    #[msg("The vault is still locked: the owner checked in recently")]
    StillLocked,
    #[msg("This heir has already claimed")]
    AlreadyClaimed,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("The recipient would be left below its rent-exempt minimum; use a funded recipient")]
    RecipientNotRentExempt,
    #[msg("The recipient cannot be the vault itself or an executable account")]
    InvalidRecipient,
    #[msg("Unclaimed shares can only be swept after the claim deadline")]
    ClaimWindowOpen,
    #[msg("Vault is not in the claiming phase")]
    NotClaiming,
    #[msg("Pass exactly the heirs who have claimed, in heir order, as writable accounts")]
    WrongHeirAccounts,
    #[msg("Vault is not settled yet")]
    VaultNotSettled,
    #[msg("Only the allowlisted USDC mint is accepted")]
    MintNotAllowed,
    #[msg("Close the token vault first: it still exists")]
    TokenVaultOpen,
    #[msg("The token vault can only be closed by the owner while active, by anyone once settled, or by anyone when it is empty and claims have started")]
    TokenVaultNotSettled,
    #[msg("Nobody has claimed this asset yet: it stays claimable by the heirs and cannot be swept")]
    NoClaimsYet,
    #[msg("The vault's USDC account still holds tokens: close the token vault first")]
    TokenBalanceInVault,
    #[msg("The unclaimed tokens were already swept; a payee the sweep could not pay claims their amount with token_claim")]
    AlreadySwept,
}
