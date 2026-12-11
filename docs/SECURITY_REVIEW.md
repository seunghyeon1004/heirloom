# Heirloom security review

Status: internal review (AI-assisted, Solana auditor checklist), not a paid audit. Devnet only.
Date: 2026-12-10. Program `2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv`, Anchor 1.2.1.
Scope: every instruction in `programs/heirloom/src`, the dependency tree, and the Kit client helpers in `app/src/lib/heirloom.ts`.

## Deployment facts

| Item | Value |
|---|---|
| Cluster | devnet |
| Program id | `2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv` |
| ProgramData | `7qAsVQ8AaTTa3og6Qm6da8tFFqSrGxwaLmGNRMSGQzcq` |
| Upgrade authority (public key) | `FsAJNXKPoaxFsFXqBMzSDK4bfYK3F1jAmVzBdebWF3AK` (throwaway devnet deployer) |
| Deployed binary | slot 519520050, 198,944 bytes allocated |
| Binary in this repo | 221,624 bytes, sha256 prefix `325a1d76` (shasum of `target/deploy/heirloom.so`) |

The upgrade from this repo needs `solana program extend` (about 23 KB more) before `solana program deploy`, because the new binary is larger than the allocated program data. The devnet upgrade has **not** been done yet; it waits for an independent re-review. A mainnet deployment would need the upgrade authority moved to a multisig or made immutable, and a verifiable build (`solana-verify`).

## Verifiable build recipe

The devnet binary was built with `anchor build`, which is not reproducible across machines, so it is not a verified build yet. Before the next devnet upgrade (and always before mainnet), build and deploy through `solana-verify` so anyone can rebuild the same bytes from a public commit. Needs Docker (not installed on the review machine, so these steps were not run here).

```bash
# 1. Deterministic build in the solana-verify Docker image, from the workspace root
solana-verify build --library-name heirloom
solana-verify get-executable-hash target/deploy/heirloom.so      # record this hash

# 2. Deploy exactly that file (do not run anchor build in between; it would overwrite it)
solana program extend 2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv 30000 --url devnet --keypair <upgrade-authority>
solana program deploy target/deploy/heirloom.so --program-id 2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv --url devnet --keypair <upgrade-authority>

# 3. Anyone can check that the chain runs the public source
solana-verify get-program-hash -u devnet 2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv
solana-verify verify-from-repo -u devnet --program-id 2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv \
  https://github.com/seunghyeon1004/heirloom --commit-hash <commit> --library-name heirloom --mount-path .
```

The hash from step 1 must equal the hash from step 3. The toolchain is pinned in `rust-toolchain.toml` and `Cargo.lock` is committed, which the deterministic build relies on. Remote (OtterSec API) verification only works on mainnet; on devnet the local comparison in step 3 is the check.

Hashes today (`solana-verify` 0.6.1 installed, no Docker): the deployed devnet program hashes to `b8c00fd660d3d1530af9f9742a9d83de8d2142703b5e077ee7ad26d8ea638fbb` (`get-program-hash`, the pre-fix binary); the `anchor build` output in this repo hashes to `61f96b6e90612ebb5f840c75b650930defb236f498c1d6976ca872205d1aaf24` (`get-executable-hash`). They differ because the program changed; after the verified upgrade both must match the step 1 hash.

## Method

1. Line-by-line review of each handler and its account constraints (signer, owner, PDA seeds, `has_one`, writability, arithmetic, rent, ordering of effects and lamport moves).
2. Failing test first for each finding, then the fix (LiteSVM, `programs/heirloom/tests/vault.rs`).
3. Stateful property-based fuzzing over the compiled SBF program (`programs/heirloom/tests/fuzz.rs`, `proptest` on LiteSVM), with a reference model and the invariants below checked after every step.
4. Mutation check of the fuzzer: five bugs injected into the program one at a time; the fuzzer must fail on each.
5. Surfpool end-to-end through the generated Kit client (`app/tests/flow.surfpool.test.mts`).
6. `cargo audit` and `cargo deny check`.

Trident was not tried: its Anchor 1.2 support was unclear and the `proptest` harness already drives every entry point against the real binary. The plan allowed skipping it in that case.

## Findings

| ID | Severity | Title | Status |
|---|---|---|---|
| H-1 | High | Tiny share to a brand-new heir wallet can never be claimed; as the last claimer it freezes the vault | Fixed |
| M-1 | Medium | A lost heir key leaves the vault in Claiming forever | Fixed |
| L-1 | Low | Settled vault keeps its rent forever; the owner's PDA can never be reused; later transfers are stuck | Fixed |
| L-2 | Low | An heir key equal to the vault PDA can never sign, so that share could never be claimed | Fixed |
| I-1 | Info | Anchor IDL copies a field's doc comment onto a same-named event field | Fixed |
| I-2 | Info | Advisories and yanked versions in the dependency tree | Fixed or allowlisted with reasons |

### H-1 Tiny share to a brand-new heir wallet

`claim` credited the heir's own account. If that account held zero lamports (a fresh wallet whose fee is paid by someone else) and the share was below the rent-exempt minimum of an empty account (890,880 lamports), the runtime rejected the transaction with `InsufficientFundsForRent`. The failure is deterministic, so every retry fails the same way. If that heir was the last claimer, the vault could never reach Settled. Example: a 1 bps heir on a 1 SOL vault is owed 100,000 lamports.

Fix (`instructions/claim.rs`): `claim` takes a `recipient` account. The heir must still sign, so only the heir decides where the share goes. Before moving lamports the program checks that the recipient is not executable, not the vault, and would end up rent-exempt; otherwise it returns `RecipientNotRentExempt`, and the heir can resend naming any funded account (for example the wallet paying the fee). The `Claimed` event now records the recipient.

Why this design: the alternative of a minimum payout would change the money math (someone else's share would have to fund the top-up) and does not help when the pot itself is tiny. Naming a recipient changes no amounts, needs no new state, and keeps the heir's signature as the only authorization.

Tests: `tiny_share_to_brand_new_heir_wallet_can_still_be_claimed` (failed before the fix with `InsufficientFundsForRent`), `tiny_share_as_last_heir_does_not_freeze_the_vault`, `claim_recipient_rules`.

### M-1 Lost heir key

A vault moves to Settled only when every heir has claimed. One heir who lost their key kept the vault in Claiming forever, with that share and all later dust locked.

Fix (`instructions/sweep_unclaimed.rs`): a claim deadline of `CLAIM_WINDOW_SECS` (365 days) counted from the first claim. After it, anyone may call `sweep_unclaimed` with the heirs who claimed as remaining accounts. Everything above rent is split among them pro rata to their shares (last one gets the rounding remainder), unclaimed heirs are marked forfeited, and the vault is Settled. Until someone sweeps, a late heir can still claim normally.

Abuse analysis:
- The window cannot be shortened. It starts at the first claim, which itself is only possible after `last_heartbeat + interval + grace` and any guardian pause. A vault that sat unlocked for years still gives every heir a full year after the first on-chain `Claimed` event, rather than a deadline that might already be past.
- The first-claim time is stored in `paused_until` (see Layout). From Claiming on, no instruction can write that field again (owner and guardian instructions require Active), and the fuzzer checks it never changes.
- The caller earns nothing and cannot add payees: the remaining accounts must be exactly the claimed heirs, in heir order, writable. Missing, reordered, extra, unclaimed or read-only accounts fail with `WrongHeirAccounts`.
- A claimed heir whose wallet cannot take its portion (empty wallet and portion below rent) is skipped and its portion goes to the other claimed heirs. Skipping only raises the others' portions, so the loop ends in at most five rounds. If nobody can receive, the sweep fails with `RecipientNotRentExempt`; anyone can send a little SOL to one of those heirs and retry.

Tests: `lost_heir_key_vault_settles_after_claim_deadline` (t-1 refused, t allowed, cranker earns nothing), `slow_heir_can_still_claim_until_someone_sweeps`, `sweep_cannot_be_used_early_or_with_wrong_accounts`, `sweep_skips_a_claimed_heir_whose_wallet_cannot_take_the_payout`; Surfpool e2e `a lost heir key ...`.

### L-1 Settled vaults kept their rent

Fix (`instructions/close_settled.rs`): permissionless `close_settled`, only when Settled, closes the vault with `close = owner` (bound by `has_one = owner`). The owner paid the rent, so it goes back to the owner, together with anything sent to the vault after settlement. The PDA is then free for a new vault. Tests: `close_settled_returns_rent_to_owner_only_when_settled`, Surfpool e2e.

### L-2 Heir equal to the vault PDA

A PDA cannot sign, so such a share was unclaimable, and before M-1 this froze the vault. `validate_heirs` now rejects the vault's own address (in `initialize` and `update_config`); test `vault_pda_cannot_be_an_heir`. With M-1 in place this is defence in depth.

### I-1 IDL doc leak

Anchor's IDL builder copied the doc comment of `Vault.paused_until` onto `GuardianPaused.paused_until`, so the generated TypeScript documented the event field wrongly. The field note is now a plain comment.

### I-2 Dependencies

See "Dependency audit" below.

## Threat model

Tests are in `programs/heirloom/tests/vault.rs` unless marked `fuzz` (`fuzz.rs`, invariant number) or `e2e` (`app/tests/flow.surfpool.test.mts`).

| Actor | Capability | Mitigation | Tests |
|---|---|---|---|
| Stranger | Calls any owner instruction on someone else's vault | Owner instructions derive the PDA from the signer (`seeds = ["vault", owner]`) plus `has_one = owner` | `non_owners_cannot_withdraw`, `every_signed_instruction_rejects_the_wrong_signer`, fuzz 14 |
| Stranger | Passes a forged vault: other owner program, non-PDA address, wrong discriminator, read-only | `Account<Vault>` owner and discriminator checks, `seeds` + `bump` on every vault account, `mut` | `every_instruction_rejects_a_vault_owned_by_another_program`, `..._at_a_non_pda_address`, `..._with_a_wrong_discriminator`, `..._a_read_only_vault`, `fake_vault_owned_by_another_program_is_rejected` |
| Stranger | Lists the authority's key without its signature | `Signer` on owner, guardian, heartbeat signer and heir | `every_signed_instruction_rejects_a_missing_signature` |
| Stranger | Substitutes the system program, sends unknown or truncated instruction data | `Program<System>` id check, Anchor discriminator and Borsh decoding | `system_program_slot_rejects_another_program`, `unknown_instruction_and_short_data_are_rejected` |
| Stranger | Claims a share | Heir must sign and be in `heirs` | `heirs_split_by_shares_once_each`, `claim_recipient_rules`, fuzz 11 |
| Stranger or cranker | Runs `sweep_unclaimed` to redirect money or sweep early | Deadline from first claim; remaining accounts must be exactly the claimed heirs; payouts only to heir keys | `sweep_cannot_be_used_early_or_with_wrong_accounts`, `lost_heir_key_vault_settles_after_claim_deadline`, fuzz 11, 12 |
| Stranger or cranker | Runs `close_settled` to take the rent | Only when Settled; `has_one = owner`, `close = owner` | `close_settled_returns_rent_to_owner_only_when_settled`, fuzz 13 |
| Stranger | Sends lamports straight to the vault (griefing the math) | Shares use the snapshot; strays go to the last heir, or to the owner after settlement | `deposit_after_snapshot_is_impossible_and_stray_lamports_go_to_last_heir`, fuzz 2 |
| Heir | Claims early | `now >= max(last_heartbeat + interval + grace, paused_until)` | `claim_respects_exact_unlock_boundary`, `guardian_pause_delays_unlock_bounded`, fuzz 6 |
| Heir | Claims twice, or more than the share | Claimed bitmap set before lamports move; share = floor(snapshot × bps / 10000) | `heirs_split_by_shares_once_each`, `five_heirs_claim_in_any_order`, fuzz 1, 11 |
| Heir | Takes a lost or slow heir's share early | One-year window from the first claim; a late heir can claim until someone sweeps | `slow_heir_can_still_claim_until_someone_sweeps`, `sweep_cannot_be_used_early_or_with_wrong_accounts`, fuzz 12 |
| Heir (tiny share, empty wallet) | Cannot receive and is locked out | Names a funded `recipient`; clear `RecipientNotRentExempt` | `tiny_share_to_brand_new_heir_wallet_can_still_be_claimed`, `tiny_share_as_last_heir_does_not_freeze_the_vault`, fuzz 3a |
| Heir (lost key) | Freezes everyone else | `sweep_unclaimed` after the deadline | `lost_heir_key_vault_settles_after_claim_deadline`, e2e, fuzz 3b |
| Guardian | Delays forever, moves money, resets the timer | Max 3 pauses of 30 days per owner check-in; only `paused_until` and `pauses_used` change; no pause after the first claim | `guardian_pause_delays_unlock_bounded`, `owner_heartbeat_clears_pause_and_resets_pause_budget`, fuzz 5, 8 |
| Relay (`heartbeat_authority`) | Moves money or changes config | May only call `heartbeat` | `relay_key_cannot_move_funds_or_change_config`, fuzz 8 |
| Relay | Keeps the vault alive forever | Accepted: the owner chooses and can rotate the relay | documented |
| Owner | Changes the deal after heirs start claiming | Every owner instruction requires Active | `owner_and_guardian_lose_powers_once_claiming_starts`, fuzz 10 |
| Owner | Drains the vault below rent or overdraws | `withdrawable()` excludes the rent minimum | `owner_can_withdraw_but_not_below_rent`, fuzz 7 |
| Owner | Lists the vault PDA or itself as heir | `validate_heirs` | `initialize_rejects_bad_heirs_and_timing`, `vault_pda_cannot_be_an_heir` |
| Fee sponsor | Pays the fee for an heir | Cannot redirect the share: the heir signs the recipient | `tiny_share_to_brand_new_heir_wallet_can_still_be_claimed` |
| Validator | Skews the clock | Windows are hours to a year, except the 60 s demo floor (mainnet blocker) | documented |
| Upgrade authority | Replaces the program | Devnet throwaway key today; mainnet needs a multisig or immutability and a verified build | documented below |
| Web app or AI layer | Tricks a user into signing | Simulate before signing, Claude has no keys, server re-reads chain facts | outside this program; see README |
| Any caller | Exhausts compute | Every instruction is bounded (at most 5 heirs); measured max about 10.3k CU | `compute_units_per_instruction_stay_within_budget` |

## Compute units

Measured by `compute_units_per_instruction_stay_within_budget` (LiteSVM, worst-case shapes: five heirs, four claims before a sweep). The test fails above 15,000 CU.

| Instruction | CU |
|---|---|
| initialize (5 heirs) | 8,736 |
| deposit | 7,424 |
| heartbeat (relay) | 5,565 |
| withdraw | 6,178 |
| update_config (all fields) | 6,424 |
| set_guide_hash | 5,620 |
| guardian_pause | 5,553 |
| claim (first, snapshot) | 7,385 |
| claim (middle) | 7,401 |
| claim (last, settles) | 6,580 |
| sweep_unclaimed (4 claimed heirs) | 10,286 |
| close_settled | 4,307 |
| cancel | 4,153 |

## Reviewed and accepted (by design)

- **First claim can front-run the owner.** After the unlock, any heir's claim ends the owner's powers, even if the owner was about to check in. That is the point of the switch; the grace period and the guardian pause are there to make false unlocks unlikely.
- **Guardian delay.** At most 3 pauses of at most 30 days between owner check-ins, so about 90 days in total. Pauses never move money and never reset the timer.
- **Heartbeat relay.** `heartbeat_authority` can only keep the vault alive; it cannot move money or change config. A relay that keeps signing defeats the switch, so it must be a key the owner controls.
- **Recipient choice.** An heir may route their share to any writable non-program account. That is the heir's own decision, authorized by the heir's signature; the event records it.
- **Post-settlement transfers** go to the owner via `close_settled`, not to the heirs.
- **No heir ever claims.** Then the vault stays Active and nobody can sweep it. The funds are stuck, not stolen.
- **Clock.** Unlock and deadline use `Clock::unix_timestamp`, which can drift by seconds to minutes. Only the 60-second demo interval is short enough for that to matter.
- **Legacy Claiming vaults.** A devnet vault that entered Claiming before this upgrade has `paused_until` from before the first claim, so its deadline counts from its unlock time instead. That only affects test vaults on devnet.
- **Reentrancy and CPI.** The only CPI is the system transfer in `deposit`. Claims, sweeps and withdrawals move lamports directly after all state changes.

## Invariants

Checked by `fuzz.rs` after every step of every random sequence. "Model" means the test computes the expected value itself instead of trusting the program.

1. A non-last claim pays exactly `floor(snapshot * bps / 10000)` to the recipient (model); the last claim pays everything above rent. The snapshot is the withdrawable balance at the first claim. Since each claim is checked against the same formula, the total is the same in any order.
2. At Settled, total paid = snapshot + stray lamports that arrived between the first claim and settlement; `claimed_total` always equals what was actually paid (model).
3. Liveness, on a fork of the chain after every step: (a) every unclaimed heir can claim (directly, or through a funded recipient if the own wallet is empty) and the vault ends Settled with exactly the rent minimum; (b) if only one heir ever claims, the vault still settles through `sweep_unclaimed` once the deadline passes.
4. Status only moves forward: Active, then Claiming, then Settled.
5. `pauses_used <= 3`; while Active, `paused_until <= time of the latest pause + 30 days`; a pause never changes `last_heartbeat` or the balance.
6. No claim succeeds before `max(last_heartbeat + interval + grace, paused_until)` (model).
7. The vault never drops below its rent-exempt minimum.
8. Guardian and relay calls never change the vault balance; stranger, guardian and relay balances never grow.
9. `update_config` and `set_guide_hash` never change the balance, snapshot, `claimed_total`, bitmap or status.
10. Every owner instruction (deposit, withdraw, heartbeat, update, guide, cancel) fails once the first claim has happened; after it, heirs, timing, guardian, relay, guide hash, snapshot and first-claim time never change.
11. No double claim; no payout to a non-heir signer; a sweep pays nothing to heirs who never claimed (the caller earning nothing is a unit test).
12. A sweep before the model's deadline (first-claim time + 365 days) fails; after it, a sweep either settles with exactly the rent minimum left or fails only with `RecipientNotRentExempt`.
13. `close_settled` succeeds only when Settled and pays the whole balance to the owner.
14. Every success or failure matches the model's expectation (for example withdraw succeeds iff `0 < amount <= withdrawable` and the vault is Active).

### Fuzz runs

Two independent release runs on the final binary (`target/deploy/heirloom.so`, sha1 `325a1d76...`), each with its own random seed, both green:

| Run | Cases | Steps | Wall time | Result |
|---|---|---|---|---|
| 1 | 170,000 | 5,097,463 | 3,603.9 s (11:20 to 12:20 KST, 2026-12-10) | pass |
| 2 | 170,000 | 5,098,317 | 3,596.1 s (11:23 to 12:23 KST, 2026-12-10) | pass |
| Total | 340,000 | 10,195,780 | about 2 h of fuzzing | no invariant break |

State-changing steps in run 1 (run 2 within 1%): deposit 221,218; withdraw 99,461; heartbeat 54,954; guardian_pause 188,582; claim 113,312; update_config 93,813; set_guide_hash 98,417; clock advance 919,943; stray transfer 298,957; cancel 24,757; sweep_unclaimed 13,716; close_settled 9,794. Each step also runs the two liveness forks, so the number of claims and sweeps executed is several times higher. The default `cargo test` run uses 256 cases.

Mutation check (2,000 cases each, the injected bug reverted after each run):

| Injected bug | Caught by |
|---|---|
| First claim does not record its time (deadline counts from unlock) | invariant 12, "sweep before the deadline succeeded" |
| Guardian allowed a 4th pause | invariant 14 / 5 (after biasing the generator towards the guardian; the first generator missed it, which is why it was changed) |
| Sweep does not skip wallets that cannot take a payout | sweep failed with the runtime's rent error |
| Non-last share computed on the live balance instead of the snapshot | invariant 1 |
| `set_guide_hash` writes `claimed_total` | invariant 9 |

## Layout compatibility

The `Vault` struct is unchanged: same fields, same order, 371 bytes. New state was avoided: the first-claim time reuses `paused_until`, which is meaningless after the first claim (no pause can happen once Claiming, and `unlock_at()` stays at or before the first claim). New error codes were appended, so existing codes keep their numbers. `vaults_written_by_the_deployed_program_still_work` builds a vault byte by byte in the deployed layout (five heirs, the tightest case), loads it with the new program and runs heartbeat, claims, sweep and close on it.

Client compatibility: `claim` gained the `recipient` account, so the old client's `claim` will fail against the upgraded program. The app in this repo is regenerated; the live Vercel app must be redeployed together with the program upgrade.

## Dependency audit

`cargo audit` (cargo-audit 0.23.0, 414 crates) and `cargo deny check` (cargo-deny 0.22.3): both exit 0.

- Fixed by lockfile update: serde_json 1.0.154 to 1.0.157 (RUSTSEC-2026-0649, -0650, -0659; host-only, IDL build), yanked serde 1.0.229 to 1.0.230.
- Allowlisted with reasons (`deny.toml`, `.cargo/audit.toml`):
  - RUSTSEC-2026-0620 curve25519-dalek 4.1.3, AVX-512 backend bug. Only a host dependency of solana-address (not compiled for `target_os = "solana"`), so it never reaches the on-chain program. The fix is in 5.x, which the Solana 3.x crates do not accept yet.
  - Unmaintained, no known vulnerability: ansi_term (RUSTSEC-2021-0139), bincode 1.x (RUSTSEC-2025-0141), derivative (RUSTSEC-2024-0388), libsecp256k1 (RUSTSEC-2025-0161, dev-only via LiteSVM), paste (RUSTSEC-2024-0436).
- Licenses: all MIT, Apache-2.0 (with or without LLVM exception), BSD, Unicode-3.0, Unlicense or Zlib. No unknown registries or git sources.
- Remaining warning: duplicate crate versions inherited from the Solana tree (not actionable here).

## Known limitations and mainnet blockers

- `MIN_INTERVAL_SECS = 60` and a zero grace period exist for live demos. **Mainnet blocker**: raise the floor to days.
- No paid human audit. Mainnet would need one, plus a multisig or immutable upgrade authority and a verifiable build.
- Native SOL only. USDC is planned with its own per-mint PDA; the USDC mint's freeze authority is a risk to write down then, not relevant now.
- If no heir ever claims, funds stay in the vault.
- One vault per owner.
