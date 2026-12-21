# USDC: go/no-go (2026-12-18)

**Decision: go**, for the program, its tests and the fuzz model. The devnet upgrade waits for a
review of the diff (Gate 2). App screens for USDC are not in this step. The app is changed only
where the new account lists require it (`cancel`, `close_settled`).

## Design (per PLAN.md week 2)

- **No change to `Vault`.** Live 371-byte vaults keep deserializing. USDC state lives in a new
  account `TokenVault`, PDA `["tvault", vault, mint]`: `vault`, `mint`, `status`,
  `claimed_bitmap`, `claim_snapshot`, `claimed_total`, `bump`.
- **Tokens sit in the ATA of the vault PDA** (`associated_token::authority = vault`). The parent
  vault PDA signs every token transfer out.
- **Classic SPL Token only** (`Program<Token>`, `Account<TokenAccount>`), no Token-2022.
  **Allowlist of one mint:** devnet USDC `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`. It is
  listed by Circle (developers.circle.com/stablecoins/usdc-contract-addresses), and on-chain it is
  owned by `TokenkegQ...`, has 6 decimals and freeze authority
  `CJtyoKSLrktozQzjERTiK3btQtiTK3nN4QrqGHLidyCT` (checked 12/18).
- New instructions:
  - `token_deposit(amount)`: owner only, parent Active. Creates the token vault and its ATA if
    needed (the owner pays) and counts as a check-in.
  - `token_withdraw(amount)`: owner only, parent Active, back to an owner token account. Counts as
    a check-in.
  - `token_claim`: the heir signs. If the parent is still Active, this first claim of **any**
    asset runs the same transition as a SOL claim: it checks the unlock, sets status to Claiming,
    freezes the SOL snapshot and records the first-claim time. Owner and guardian powers then end
    for SOL and tokens at once. The token snapshot is the ATA balance at the first token claim.
    Every heir except the last gets floor(snapshot × bps / 10000), and the last heir gets
    whatever is left, including tokens that arrived after the snapshot. Like the SOL claim, the
    heir may name any token account of the mint as the recipient. The client creates the heir's
    ATA in the same transaction. If tokens were sent straight to the vault's ATA and no token
    vault record exists, the claim creates it (a `payer` signer, usually the heir, pays its rent).
    An heir the sweep could not pay takes that pending amount with `token_claim` too.
  - `token_sweep_unclaimed`: permissionless, one claim window (a year) after the first token claim,
    (a later first SOL claim does not move it; the SOL window counts from that SOL claim). Refused while nobody has claimed tokens: then the tokens
    stay claimable by the heirs. The remainder goes pro rata to the heirs who claimed tokens, paid
    to their ATAs. A payee whose ATA is missing, frozen or not theirs is not paid: the amount is
    kept for that heir (`pending`), and the token vault settles only when nothing is pending.
    Runs once.
  - `close_token_vault`: the owner while the parent is Active (record or not, so the owner can
    drain and `cancel` in one transaction); anyone once the token vault is Settled; anyone once
    the parent is not Active and the ATA is empty. Sends any balance left to the owner's ATA,
    closes the vault ATA and the token vault, and returns the rent to the owner.
- **`cancel` and `close_settled` refuse while the token vault PDA holds data or the vault's ATA
  holds tokens.** Both take the PDA and the ATA as new accounts, so the generated client and the
  two app call sites change. Old vaults pass the empty PDA and close as before.

### Deviation from the plan, on purpose

PLAN.md says "heir account mint + owner checked; `init_if_needed` paid by the heir". Instead the
heir names the recipient token account: the mint is checked, and so is the rule that it is not the
vault's ATA. This mirrors the SOL `recipient` fix from the week 1 review. A heir whose ATA is
frozen, or who has no SOL for ATA rent, can still claim to an account someone else funded. Their
signature authorizes it. The sweep has no heir signature, so it pays only the heirs' ATAs, which
are derived on-chain.

## Invariants (added to the fuzz model)

1. Token conservation: vault ATA + every heir's accounts + the owner's ATA equal what was minted.
   Tokens never appear or vanish.
2. Every non-last token claimer gets exactly floor(snapshot × bps / 10000), and the total is the
   same in any claim order.
3. The first claim of any asset moves the parent to Claiming with the correct SOL snapshot. A
   SOL heir after a token-first claim gets the same share as if SOL had been claimed first.
4. Token deposit, withdraw and owner close fail once the parent is not Active. No token claim
   before unlock, no double token claim, no payout to a non-heir.
5. The token vault status only moves forward. The vault ATA's mint and authority never change.
   No claim pays more than the ATA holds.
6. `cancel` and `close_settled` fail while the token vault exists.
7. Liveness: every heir can still claim tokens, and the token vault can always settle and close
   (after the deadline at the latest).

## Risks

- **USDC freeze authority.** Circle can freeze the vault's ATA. Then no token claim, sweep or
  close can move tokens, and the parent can never be closed. The parent's rent, about
  0.0035 SOL, stays locked. Accepted and documented; we cannot fix it on-chain.
- **A token-first claim with no SOL claim.** The parent can now be Claiming with no SOL claim at
  all. Until the 12/18 audit fixes, the SOL sweep then settled with nobody paid and
  `close_settled` sent the SOL to the owner's address; unclaimed tokens went the same way. Now
  both sweeps refuse while nobody has claimed that asset, so it stays claimable by the heirs.
  The cost: the parent's rent stays locked until an heir claims. And the SOL window counts from
  the first SOL claim (F8), so a token-first start cannot shorten the co-heirs' time to claim SOL.
- **A bigger program.** The `.so` grows (220,864 bytes today). The devnet program account may
  need `solana program extend` before the upgrade. Measured before Gate 2.
- **New account lists for `cancel` and `close_settled`.** Clients built before this change
  stop working for those two instructions. The app and the Codama client are regenerated in the
  same branch.
- **Dust from a third party.** Anyone can send USDC to the vault ATA at any time, even with no
  token vault record. Before the snapshot it is shared out; after it, the last heir (or the last
  pending payout) gets it; after settlement the owner does. It can never block `cancel` (the
  owner drains and cancels in one transaction) and never moves anything owed to heirs elsewhere.
  It can delay `close_settled`: tokens that nobody claimed keep the parent open until an heir
  claims them, or a year after the first token claim once one has. That trade-off is chosen on
  purpose: it costs only the parent's rent, and the alternative would send heirs' tokens to the
  owner.

## Estimate and stopping point

About 400 lines of program, 27 token LiteSVM tests (happy paths, every attack path and the old-layout
compatibility case), plus token operations and the invariants above in the proptest model. The
stopping point for this job: everything green locally, fuzz run on release, and a diff summary sent
for review. **No devnet upgrade** until Gate 2.
