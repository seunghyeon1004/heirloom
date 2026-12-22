# Heirloom security review

Status: internal review (AI-assisted, Solana auditor checklist), not a paid audit. Devnet only.
Date: 2026-12-10, updated 2026-12-11 after an independent audit (9/10, no Critical, High or Medium). Program `2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv`, Anchor 1.2.1.
Scope of the review and of that independent audit: the SOL-only program as it was on `main` before 2026-12-21. The independent audit covered the code as of 2026-12-11 (deployed source `f8b3ca7`, which includes the fixes for its findings). It did **not** see anything that came in from branch `grant-scope` (merged 2026-12-21): no token code (`tokens.rs`), not the token accounts added to `cancel` and `close_settled`, and not the change to `sweep_unclaimed`. Also in scope: the dependency tree and the Kit client helpers in `app/src/lib/heirloom.ts`.

2026-12-21: the USDC token vault is reviewed in [its own section](#usdc-token-vault-deployed-to-devnet-2026-12-21). It was deployed to devnet on 2026-12-21; its review is internal and AI-assisted only (see that section). The deployment facts below describe the program on devnet today, which has SOL and USDC.

## Deployment facts

| Item | Value |
|---|---|
| Cluster | devnet |
| Program id | `2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv` |
| ProgramData | `7qAsVQ8AaTTa3og6Qm6da8tFFqSrGxwaLmGNRMSGQzcq` |
| Upgrade authority (public key) | `FsAJNXKPoaxFsFXqBMzSDK4bfYK3F1jAmVzBdebWF3AK` (throwaway devnet deployer) |
| Source commit | `e9bdee6` (public repo, merge of `grant-scope` into `main`) |
| Deployed binary | verified build, sBPF v3, 366,544 bytes, deployed 2026-12-21 in slot 535326218, tx `547fnQBty1BYbLVbKkrojSFVuhQ3eZkZW6CkCgJFEdH8vXdcLrdzZLbhrWsmk3CaFoV4fnTvRfnCzzJ4QnFzpdCJ` |
| Verified build hash (`solana-verify build`) | `e63e1a35f7cd559b8748a4b16d1e6ff4dde881c93b53b00d26f997dcb2678f34` |
| On-chain hash (`solana-verify get-program-hash -u devnet`) | `e63e1a35f7cd559b8748a4b16d1e6ff4dde881c93b53b00d26f997dcb2678f34` (equal) |
| Rebuild from a fresh clone of the public repo at that commit | not repeated for this upgrade (the build was made from the working tree at `e9bdee6`); it was done for the 12/11 binary |
| IDL | upgraded on-chain with `anchor idl upgrade`; `anchor idl fetch` returns exactly `target/idl/heirloom.json` |
| Previous binary | SOL only, commit `f8b3ca7`, slot 531756658, hash `c63f163e47b6c51ebae0c929c4d4d5d40fad41e3a51098ff0e40210a8870e61c`, 225,144 bytes, tx `3YxHvPPeSbmir5RzaCmXv8JDnBo1HGfX1oZ9byg88eftznwRpUtwFsSbjEFPN1mLkukF649h76wpAgZ2vzJxRfKH`; program data extended by 150,000 bytes for the upgrade. Before that: slot 519520050, hash `b8c00fd6...fbb`, 198,944 bytes |

The binary on devnet is the one tested: on 2026-12-21 the LiteSVM tests (vault 40, token 35), the default fuzz run, the 32 Surfpool tests and `compat:deployed` were re-run against this exact file (hash above) before the upgrade. A 20,000-case release fuzz run on the same file passed the same day, in both phases (all instructions: 600,729 steps, 1,427 s; token endgame: 598,948 steps, 1,345 s); it finished after the upgrade transaction. After the upgrade, `app/scripts/devnet-scenario.mts` (SOL) and `app/scripts/devnet-usdc-scenario.mts` (USDC, with test USDC from the Circle faucet) both passed on devnet. The two audits and the re-audit of 12/18 ran against the `anchor build` output of the same source (sha256 `3875afff...`), not against this file. A mainnet deployment would still need the upgrade authority moved to a multisig or made immutable.

### Live check on devnet (2026-12-11, `app/scripts/devnet-scenario.mts`)

A throwaway owner created a vault with heirs at 99.99% and 0.01% (both empty wallets), deposited 0.01 SOL, waited out the 60-second demo interval, then: a claim before unlock was rejected with `StillLocked` (simulated); the 0.01% heir's claim to its own empty wallet was rejected with `RecipientNotRentExempt` (simulated) and succeeded to a funded recipient; the last heir's claim settled the vault; `close_settled` returned the rent and the vault account was gone. Transactions: initialize and deposit `5XNWWBYbbh11pV7U5ZcF7YHHVH8ViMf5uoXUAyYAA96FZrfYCmUSa1dGte9wtJF6oq6crHCS61xSSqPYN5HyQpNL`, claim with recipient `3CRFAJ22mBSdMg4yy3hEgs28z3tvgrkBdRpkd6oyBqt3Bha84UpCMwuP5LK2ume6Bovt6VjUPSx1foPKo96sbLfo`, last claim `5NqXVCpeYFo7UFphrh7AgANBsyPYAxffLe4Csdh94XY59C1rrgJu65DquAGRBgb77j4bcqmvftob28VXwkQbjjZB`, close `319GNEQqb47CzDnfD9x3JfgeVSVcD366iw3Bw8Cosbdr4HCbhZz3RB3UdHR9UKfEh9GC9Zoc95jSPTwzjVUvQWAY`. The live app (https://heirloom-nine-gray.vercel.app) was redeployed from the same commit.

## Verifiable build recipe

`anchor build` is not reproducible across machines, so the devnet binary is built and deployed through `solana-verify` (Docker; colima on the review machine). `[workspace.metadata.cli] solana = "4.1.2"` in `Cargo.toml` selects the build image. `--arch v3` is required: the default v0 output is rejected by devnet ("sbpf_version ... not enabled").

```bash
# 1. Deterministic build from the workspace root
solana-verify build --library-name heirloom --arch v3
solana-verify get-executable-hash target/deploy/heirloom.so      # e63e1a35...8f34

# 2. Deploy exactly that file (do not run anchor build in between; it would overwrite it)
solana program extend 2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv <bytes> --url devnet --keypair <upgrade-authority>
solana program deploy target/deploy/heirloom.so --program-id 2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv \
  --upgrade-authority <upgrade-authority> --url devnet --keypair <upgrade-authority>

# 3. Anyone can check that the chain runs the public source
solana-verify get-program-hash -u devnet 2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv
git clone https://github.com/seunghyeon1004/heirloom && cd heirloom && git checkout e9bdee6
solana-verify build --library-name heirloom --arch v3 && solana-verify get-executable-hash target/deploy/heirloom.so
```

Last repeated on 2026-12-22 from a fresh clone of `main` at `04751e3` (the program sources are unchanged since `e9bdee6`): the rebuilt file and the devnet program both hash to `e63e1a35f7cd559b8748a4b16d1e6ff4dde881c93b53b00d26f997dcb2678f34`.

`solana-verify verify-from-repo` does the same in one step, but on this machine it failed before building: it clones into `/tmp`, which colima does not share with the build container ("chdir to cwd ... no such file or directory"). The manual clone-and-build above (in a folder under the home directory) is the equivalent check and matched. Remote (OtterSec API) verification is mainnet-only.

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
| A-L1 | Low | (independent audit, 41520e1) Sweep redistributed an undeliverable sliver to co-heirs, so a co-heir could time a sweep to gain it; with no payable heir the sweep failed | Fixed |
| A-I5 | Info | (independent audit) Heir keys off the ed25519 curve (PDAs) can never sign a claim | Fixed |
| A-I4 | Info | (independent audit) After `close_settled` the same PDA can hold a new vault | Documented, client guidance below |
| A-I3 | Info | (independent audit) Legacy Claiming vaults count the deadline from unlock | Documented below |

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
- Amounts are fixed pro rata over all claimed heirs and never depend on anyone's wallet balance, so nobody gains by choosing when to sweep (see A-L1). A portion the payee account cannot take (an empty wallet when the portion is below the payee account's rent minimum, or an executable account, see "Program id as heir") is not paid and stays in the vault; `close_settled` returns it to the owner with the rent. The sweep never fails for rent reasons.

Tests: `lost_heir_key_vault_settles_after_claim_deadline` (t-1 refused, t allowed, cranker earns nothing), `slow_heir_can_still_claim_until_someone_sweeps`, `sweep_cannot_be_used_early_or_with_wrong_accounts`, `sweep_payouts_do_not_depend_on_a_co_heirs_wallet_balance`, `sweep_never_fails_when_no_claimed_heir_can_receive`; Surfpool e2e `a lost heir key ...`.

### L-1 Settled vaults kept their rent

Fix (`instructions/close_settled.rs`): permissionless `close_settled`, only when Settled, closes the vault with `close = owner` (bound by `has_one = owner`). The owner paid the rent, so it goes back to the owner, together with anything sent to the vault after settlement. The PDA is then free for a new vault. Tests: `close_settled_returns_rent_to_owner_only_when_settled`, Surfpool e2e.

### A-L1 Sweep timing (independent audit)

The first version of `sweep_unclaimed` paid the claimed heir keys and, when one of those wallets was empty and its portion below rent, skipped that heir and gave its portion to the other claimed heirs. Two problems followed: a co-heir could run the sweep while another heir's wallet was empty and collect that heir's sliver, and if no claimed heir could receive, the sweep failed and the vault stayed in Claiming. The audit suggested rolling the dust into the last payable heir; that still pays a co-heir, so the timing incentive would remain.

Fix: amounts are computed once, pro rata over all claimed heirs, with no dependence on balances. Each deliverable amount is paid; an undeliverable one stays in the vault, the vault settles regardless, and `close_settled` returns it to the owner with the rent. `claimed_total` counts only what was paid and the `UnclaimedSwept` event reports `undelivered`. For a wallet heir, the most it can lose this way is one portion below the payee account's rent minimum, and only if the wallet is empty at sweep time; keeping any balance in the wallet avoids it.

Tests (both failed before the fix): `sweep_payouts_do_not_depend_on_a_co_heirs_wallet_balance` (the same sweep with the co-heir's wallet funded and empty pays the other heir exactly the same, 499,900,000 lamports before the fix vs 499,800,039 after), `sweep_never_fails_when_no_claimed_heir_can_receive` (failed with `RecipientNotRentExempt`). Fuzz invariant 12 now checks every sweep payout against a balance-independent model.

### A-I5 Heir keys that can never sign

`validate_heirs` now requires `is_on_curve()` for every heir key (on-chain this is the `sol_curve_validate_point` syscall), so a PDA or other off-curve address cannot be named in `initialize` or `update_config`. Test: `heir_keys_that_can_never_sign_are_rejected` (failed before the fix). This also covers L-2.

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
| Owner | Lists the vault PDA, an off-curve key or itself as heir | `validate_heirs` (`is_on_curve`, not owner, not vault) | `initialize_rejects_bad_heirs_and_timing`, `vault_pda_cannot_be_an_heir`, `heir_keys_that_can_never_sign_are_rejected` |
| Co-heir | Times a sweep to collect another heir's undeliverable sliver | Sweep amounts never depend on balances; undeliverable slivers stay for the owner | `sweep_payouts_do_not_depend_on_a_co_heirs_wallet_balance`, fuzz 12 |
| Fee sponsor | Pays the fee for an heir | Cannot redirect the share: the heir signs the recipient | `tiny_share_to_brand_new_heir_wallet_can_still_be_claimed` |
| Validator | Skews the clock | Windows are hours to a year, except the 60 s demo floor (mainnet blocker) | documented |
| Upgrade authority | Replaces the program | Devnet throwaway key today; mainnet needs a multisig or immutability and a verified build | documented below |
| Web app or AI layer | Tricks a user into signing | Simulate before signing, Claude has no keys, server re-reads chain facts | outside this program; see README |
| Any caller | Exhausts compute | Every instruction is bounded (at most 5 heirs); measured max about 10.0k CU | `compute_units_per_instruction_stay_within_budget` |

## Compute units

Measured by `compute_units_per_instruction_stay_within_budget` (LiteSVM, worst-case shapes: five heirs, four claims before a sweep). The test fails above 15,000 CU.

| Instruction | CU |
|---|---|
| initialize (5 heirs) | 9,563 |
| deposit | 7,424 |
| heartbeat (relay) | 5,565 |
| withdraw | 6,178 |
| update_config (all fields) | 7,251 |
| set_guide_hash | 5,620 |
| guardian_pause | 5,553 |
| claim (first, snapshot) | 7,385 |
| claim (middle) | 7,401 |
| claim (last, settles) | 6,580 |
| sweep_unclaimed (4 claimed heirs) | 10,017 |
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
- **Program id as heir.** A program id is an ed25519 point, so it passes the `is_on_curve` check. If an owner names one as heir, that heir can still claim by signing with the program's keypair and naming a funded `recipient` (the program account itself is executable and cannot be credited). Its `sweep_unclaimed` portion, however, can never be delivered to the executable account, so that whole portion stays in the vault and goes to the owner at `close_settled`. Owners should name wallets, not program ids.
- **Vault identity after close (A-I4).** `close_settled` frees the PDA, and the owner can create a new vault at the same address. Clients and indexers must key a vault by address plus `created_at` (or the `VaultCreated` event), not by address alone, so history from a closed vault is never shown as the new one.
- **Legacy Claiming vaults (A-I3).** A devnet vault that entered Claiming before this upgrade has `paused_until` from before the first claim, so its deadline counts from its unlock time instead. That only affects test vaults on devnet.
- **Reentrancy and CPI.** The only CPI is the system transfer in `deposit`. Claims, sweeps and withdrawals move lamports directly after all state changes.

## Invariants

Checked by `fuzz.rs` after every step of every random sequence. "Model" means the test computes the expected value itself instead of trusting the program.

1. A non-last claim pays exactly `floor(snapshot * bps / 10000)` to the recipient (model); the last claim pays everything above rent. The snapshot is the withdrawable balance at the first claim. Since each claim is checked against the same formula, the total is the same in any order.
2. At Settled, total paid = snapshot + stray lamports that arrived between the first claim and settlement; `claimed_total` always equals what was actually paid (model).
3. Liveness, on a fork of the chain after every step: (a) every unclaimed heir can claim (directly, or through a funded recipient if the own wallet is empty) and the vault ends Settled with exactly the rent minimum; (b) if only one heir ever claims, the vault still settles through `sweep_unclaimed` once the deadline passes, even when every claimed heir's wallet is empty.
4. Status only moves forward: Active, then Claiming, then Settled.
5. `pauses_used <= 3`; while Active, `paused_until <= time of the latest pause + 30 days`; a pause never changes `last_heartbeat` or the balance.
6. No claim succeeds before `max(last_heartbeat + interval + grace, paused_until)` (model).
7. The vault never drops below its rent-exempt minimum.
8. Guardian and relay calls never change the vault balance; stranger, guardian and relay balances never grow.
9. `update_config` and `set_guide_hash` never change the balance, snapshot, `claimed_total`, bitmap or status.
10. Every owner instruction (deposit, withdraw, heartbeat, update, guide, cancel) fails once the first claim has happened; after it, heirs, timing, guardian, relay, guide hash, snapshot and first-claim time never change.
11. No double claim; no payout to a non-heir signer; a sweep pays nothing to heirs who never claimed (the caller earning nothing is a unit test).
12. A sweep before the model's deadline (first-claim time + 365 days) fails; after it, a sweep always succeeds and settles. Each claimed heir receives exactly the model's pro-rata amount over all claimed heirs (computed without looking at any balance) if its wallet can take it, otherwise nothing; the vault keeps exactly rent + the undelivered amounts. At Settled, paid + (vault balance above rent) = snapshot + every stray.
13. `close_settled` succeeds only when Settled and pays the whole balance to the owner.
14. Every success or failure matches the model's expectation (for example withdraw succeeds iff `0 < amount <= withdrawable` and the vault is Active).

### Fuzz runs

Two independent release runs on the final binary (`target/deploy/heirloom.so`, sha1 `325a1d76...`), each with its own random seed, both green:

| Run | Cases | Steps | Wall time | Result |
|---|---|---|---|---|
| 1 | 170,000 | 5,097,463 | 3,603.9 s (11:20 to 12:20 KST, 2026-12-10) | pass |
| 2 | 170,000 | 5,098,317 | 3,596.1 s (11:23 to 12:23 KST, 2026-12-10) | pass |
| Total | 340,000 | 10,195,780 | about 2 h of fuzzing | no invariant break |

After the audit fixes (A-L1, A-I5), on the final source, 2026-12-11:

| Run | Cases | Steps | Wall time | Result |
|---|---|---|---|---|
| 3 | 47,000 | 1,403,737 | 950.1 s (11:18 to 11:34 KST) | pass |
| 4 | 47,000 | 1,408,294 | 949.3 s (11:18 to 11:34 KST) | pass |
| 5, on the deployed verified binary | 10,000 | 300,275 | 193.7 s | pass |

The two-hour runs above predate the sweep change; runs 3 to 5 cover the current sweep rule and invariant 12.

State-changing steps in run 1 (run 2 within 1%): deposit 221,218; withdraw 99,461; heartbeat 54,954; guardian_pause 188,582; claim 113,312; update_config 93,813; set_guide_hash 98,417; clock advance 919,943; stray transfer 298,957; cancel 24,757; sweep_unclaimed 13,716; close_settled 9,794. Each step also runs the two liveness forks, so the number of claims and sweeps executed is several times higher. The default `cargo test` run uses 256 cases.

Mutation check (2,000 cases each, the injected bug reverted after each run):

| Injected bug | Caught by |
|---|---|
| First claim does not record its time (deadline counts from unlock) | invariant 12, "sweep before the deadline succeeded" |
| Guardian allowed a 4th pause | invariant 14 / 5 (after biasing the generator towards the guardian; the first generator missed it, which is why it was changed) |
| Sweep does not skip wallets that cannot take a payout | sweep failed with the runtime's rent error |
| Sweep rolls an undeliverable sliver into the next payee (the audit's suggested design, A-L1) | invariant 12, "sweep payout depends on something besides shares" (3,000 cases) |
| Non-last share computed on the live balance instead of the snapshot | invariant 1 |
| `set_guide_hash` writes `claimed_total` | invariant 9 |

## USDC token vault (deployed to devnet 2026-12-21)

**Review status: internal, AI-assisted only.** This section is not covered by the independent audit above (which never saw token code), and there is no paid human audit. Devnet only.

Design and go decision: `docs/USDC_DECISION.md`. Code: `programs/heirloom/src/instructions/tokens.rs`. Tests: `programs/heirloom/tests/token.rs` (35 LiteSVM tests) and the token operations in `fuzz.rs`.

### Internal audit of the token vault (2026-12-18)

Two internal AI-assisted reviews of the token diff, read only. No Critical or High. Regression tests were committed red first (F8: both `audit_f8_` tests fail at `5d00826` on the program before the fix and pass at `5769815`; repro as below with `audit_f8`). At `c75b70b`, 8 of the 9 `audit_` tests fail on the old program (all except `audit_a_partly_claimed_token_vault_cannot_be_closed_and_reopened`, a guard that already held), and all pass at `c5fc01a`. Repro: `git checkout c75b70b && anchor build && cargo test --release --test token audit_`. F7 was found while fixing and its test was written with the fix; its red evidence is mutation M7 below. I1 is documentation only.

| ID | Severity | Finding | Fix | Test |
|---|---|---|---|---|
| F1 | Medium | Nobody claims tokens: after the deadline a stranger runs `token_sweep_unclaimed` with no payees, it settles, and `close_token_vault` sends all USDC to the dead owner's ATA | The token sweep refuses while nobody has claimed tokens (`NoClaimsYet`); the tokens stay claimable by the heirs | `audit_f1_nobody_claims_tokens_the_sweep_is_refused_and_heirs_can_still_claim` |
| F6 | Medium | (found while fixing F1) Same hole on the SOL side, opened by token-first claims: heirs claim only tokens, the SOL sweep settles with nobody paid, `close_settled` sends the SOL to the owner. **This touches `sweep_unclaimed.rs`, SOL code the independent audit had reviewed.** | `sweep_unclaimed` refuses while nobody has claimed SOL (`NoClaimsYet`). Unreachable on `main`, where the first claim is always a SOL claim | `audit_f6_token_only_claims_then_the_sol_sweep_is_refused_and_sol_stays_claimable` |
| F2 | Medium | USDC sent straight to the vault PDA's ATA with no `TokenVault` record cannot be claimed, and `close_settled` closes the vault over it | `token_claim` creates the record if missing (a `payer` signer pays its rent). `cancel` and `close_settled` take the vault's ATA (address checked) and refuse while it holds tokens (`TokenBalanceInVault`). `close_token_vault` reads the record by hand (owner and discriminator checked), so the owner can drain and cancel with or without a record | `audit_f2_usdc_sent_straight_to_the_vault_ata_is_claimable_by_heirs`, `audit_f2_cancel_and_close_settled_refuse_while_the_vault_ata_holds_usdc` |
| F3 | Medium/Low | The sweep skips a claimed payee whose ATA is missing or frozen, settles, and the skipped amount goes to the owner on close | The amount is kept in `TokenVault.pending[i]`; the heir pulls it with `token_claim` to any account; no settle while anything is pending; the last pull also takes later arrivals, so the ATA is empty at settlement; the sweep runs once (`AlreadySwept`) | `audit_f3_a_frozen_payee_keeps_the_amount_and_pulls_it_later`, `audit_f3_a_payee_without_an_ata_keeps_the_amount` |
| F4 | Low | A zero-balance token vault the owner never closed blocks `close_settled` until every heir makes a zero claim or a year passes | Anyone may close the token vault once the parent is not Active and its ATA is empty | `audit_f4_anyone_closes_an_empty_token_vault_once_claims_have_started` |
| F7 | Low | (found while fixing F2) A record created after the vault's deadline (tokens arriving late) could be swept right after its first claim, so the first claimer took the other heirs' shares | The token sweep opens one claim window after the record's first token claim (`TokenVault.first_claim_at`). (Before F8 it also waited for the vault's deadline; that is now implied, see F8) | `a_late_token_record_gets_its_own_claim_window` |
| F8 | Medium | (found while fixing F7) SOL twin of F7, reachable only through token-first claims: heirs claim only tokens, the vault's deadline (a year after that first claim) passes, then the first heir to claim SOL could run `sweep_unclaimed` at once and be paid the co-heirs' SOL shares, who never had a window after it. Probe: heir A took the whole 1 SOL instead of its 60% | The first SOL claim (`claimed_bitmap == 0`) sets `paused_until` to now, so the SOL window counts from it. No new field: `Vault` stays 371 bytes. When SOL is claimed first, as on every vault without tokens and every vault on `main`, `begin_claiming` already set the same value, so nothing changes there; a deployed vault already Claiming has a SOL claim, so later claims do not move its window (test). The token sweep now counts only from the record's first token claim, which needed the unlock and so is never earlier than the vault's first claim of any asset: F7 still holds, and a late SOL claim cannot delay the token sweep. F6 is unchanged (no SOL claim, no SOL sweep) | `audit_f8_the_sol_window_counts_from_the_first_sol_claim`, `audit_f8_the_sweep_opens_one_window_after_the_first_sol_claim_and_tokens_keep_their_own` (both red at `5d00826`, green at `5769815`), `a_deployed_vault_left_mid_claiming_keeps_its_sol_window` (`vault.rs`, a main-layout vault mid-Claiming: guard, green before and after) |
| I1 | Info | Tokens sent between claims go to the last claimer, as with SOL | Documented | `token_shares_split_60_40_and_the_last_heir_gets_dust_and_late_tokens` |

The auditors' own proof tests were lost before they could be ported (deleted by mistake with a shared scratch folder); the regressions above were written from the finding descriptions.

**Third-party dust (design constraint).** A stranger can send USDC to the vault's ATA at any moment, creating the ATA if needed. (a) It cannot permanently block `cancel`: the owner runs `close_token_vault` and `cancel` in one transaction, with or without a record (test `audit_dust_cannot_block_cancel_the_owner_drains_and_cancels_in_one_transaction`, and fuzz liveness check 0 on every step). (b) It cannot move anything owed to heirs elsewhere: dust before the snapshot is shared out, dust between claims goes to the last claimer or the last pending payout, and only dust that arrives after the token vault settled can reach the owner (fuzz invariant 23). The trade-off we chose: (b) over (a) for `close_settled`. Tokens that nobody claimed, dust included, keep the parent open until an heir claims them, or until the token sweep a year after the first token claim. That costs only the parent's rent (about 0.0035 SOL). Letting anyone settle them would send heirs' tokens to the owner, which is F1. Plainly: any vault, even one that never held USDC, can have `close_settled` blocked by one micro-USDC sent to its ATA after claims start. Unblocking it needs an heir to `token_claim`, which pays the record's rent, and that rent later goes to the owner, so in practice it may stay blocked. Only the owner's rent is at stake.

The app's Cancel button (`ixsCancel` in `app/src/lib/heirloom.ts`) checks for the token vault record and the vault's USDC account and, if either exists, sends `close_token_vault` before `cancel` in the same transaction. Surfnet test `the Cancel button still works when a stranger sent USDC dust to the vault`: `cancel` alone is refused with `TokenBalanceInVault` (the old button), the two-instruction transaction closes the vault, and the dust lands in the owner's USDC account. Caveat for the rollout order: on the program deployed today `close_token_vault` does not exist, so between an app deploy and the program upgrade a stranger's dust would make this button fail there too (no funds move; `cancel` alone still works on the old program). Deploy the app and upgrade the program close together.

Review points and how each is enforced:

- One mint only: `address = USDC_MINT` on every token instruction (devnet USDC, `4zMMC9...DncDU`, checked against Circle's list and on-chain on 12/18: classic SPL Token, 6 decimals, freeze authority set). `Program<Token>` and `Account<TokenAccount>` pin the classic program; passing Token-2022 is refused (test).
- The vault's tokens sit in the ATA of the vault PDA (`associated_token::authority = vault`), checked on every instruction. A token account owned by the vault PDA but not its ATA is refused (test). The program never sets a delegate or close authority, and never changes the owner.
- The first claim of any asset runs `begin_claiming`, the same code the SOL claim uses: it checks the unlock, freezes the SOL snapshot and records the first-claim time. Test `a_token_first_claim_freezes_sol_exactly_like_a_sol_first_claim`, and fuzz invariant 16 checks it on every token-first claim.
- Owner powers end for every asset at once: token deposit, withdraw and the owner's close require the parent to be Active (test, and fuzz invariant 14).
- Recipient of a token claim: any token account of the mint except the vault's ATA. Anchor already refuses the duplicate writable account, and an explicit check backs it up. The heir signs. This is a deliberate change from the plan's "heir ATA only", to match the SOL `recipient` fix (H-1): a heir with a frozen ATA can still claim.
- The sweep pays only the ATAs of the heirs who claimed tokens, derived on-chain and checked one for one. A missing, frozen or foreign account is not paid; its amount is kept for that heir in `pending` (F3).
- `cancel` and `close_settled` take the token vault PDA (seeds checked) and the vault's ATA (address checked), and refuse while the PDA holds data or the ATA holds tokens (tests, and fuzz invariant 19). `close_token_vault`: the owner while Active, anyone once the token vault is Settled, anyone once the parent is not Active and the ATA is empty. Leftover tokens go to the owner's ATA, created if needed and paid by the caller. Rent goes back to the owner.
- Freeze authority: Circle can freeze the vault's ATA (then no token moves, and `cancel` and `close_settled` stay blocked because the ATA holds tokens) and also the owner's ATA (then `close_token_vault` cannot send the leftover, so the owner cannot cancel or close until it is unfrozen; the owner can still `token_withdraw` to another of their token accounts while Active). An heir with a frozen ATA claims to another account.

Additional invariants, checked after every fuzz step:

15. Token conservation: the sum over every token account in the world (owner, payer, bank, the vault's ATA, every heir ATA) never changes.
16. A token claim always leaves the parent in Claiming or Settled. If the parent was Active, the SOL snapshot equals the SOL withdrawable at that moment and the first-claim time is now.
17. A non-last token claim pays exactly `floor(token_snapshot * bps / 10000)` (model). The last one pays the whole remaining balance, which includes tokens sent after the snapshot. After the token vault leaves Active, the vault ATA balance equals the model's figure exactly (snapshot minus payouts plus strays).
18. A token claim needs the parent unlocked, the token vault not Settled and the heir's bit clear. Non-heirs never succeed. A recipient that is missing, frozen (with a non-zero share) or the vault's ATA fails, and the failure changes nothing.
19. `cancel` succeeds only while Active, with no token vault and no tokens in the vault's ATA. `close_settled` succeeds only when Settled, with no token vault and no tokens in the ATA. `close_token_vault` succeeds only for the owner while Active, for anyone once the token vault is Settled, or for anyone once the parent is not Active and the ATA is empty; it moves the whole ATA balance to the owner.
20. Token status only moves forward. `claimed_total` equals what was paid. The vault ATA keeps the vault PDA as owner and USDC as mint. A token vault never exists without its parent vault.
21. Liveness, on forks after every step. (0) While Active, the owner can always drain the token side and cancel in one transaction. (1) If every heir shows up, each takes every SOL and token share and any pending amount (to the heir's ATA, or to another account if that ATA is missing or frozen); both sides settle with nothing left owed, and everything closes. (2) If only heir 0 shows up, after the deadlines heir 0 gets everything owed to it; anything still pending belongs to heirs who never came back, and nothing went to the owner.
22. The token sweep succeeds exactly when the parent is not Active, the token vault is neither Settled nor swept, at least one heir claimed tokens, and one window has passed since the record's first token claim (a later first SOL claim does not move it). Each claimed heir gets its pro rata amount or has it recorded in `pending` (model and chain agree); the token vault settles iff nothing is pending.
23. Once the parent is not Active, `close_token_vault` sends the owner exactly the tokens that arrived after the token vault settled (0 if it closes an empty record). Nothing owed to an heir reaches the owner.
24. When a token vault settles, its ATA is empty. While settled, the ATA holds exactly the later arrivals.
25. Pending amounts match the model, never exceed the ATA balance, and exist only on a swept, open token vault. The record's first token claim time matches the model.
26. SOL window (F8): the first SOL claim sets `paused_until` to its own time, even after a token-first claim, and later claims never move it. A SOL sweep succeeds only one full window after the first SOL claim (model-tracked independently of the chain), so no heir receives more SOL than its share of the snapshot (or the remainder as last claimer) plus forfeits that became sweepable under that rule. The token sweep's timing ignores the SOL window.

Mutation check, first round (400 release cases each, each injected bug reverted after its run):

| Injected bug | Unit tests | Fuzz |
|---|---|---|
| A token claim moves the parent to Claiming without the SOL snapshot and first-claim time | 5 fail | liveness: the vault can never be closed |
| A non-last token share computed on the live balance instead of the snapshot | pass (missed) | invariant 17 |
| `close_settled` ignores the token vault | 1 fails | invariant 19 |
| `token_withdraw` allowed after the first claim | 1 fails | invariant 14/19 |
| Token sweep gives the last payee the whole balance instead of the remainder | pass (missed) | liveness: the sweep fails with "insufficient funds" |

Mutation check of the audit fixes (300 release cases per fuzz phase; M1 to M7 on `c5fc01a`, M7b to M10 on `5769815`; each fix undone in turn, the program rebuilt, then restored; `git status` clean afterwards):

| Fix undone | Unit tests | Fuzz |
|---|---|---|
| M1 token sweep allowed with no token claim (F1) | 1 fails | caught: "token sweep not due succeeded" (invariant 22) |
| M2 SOL sweep allowed with no SOL claim (F6) | 1 fails | caught: "sweep ... with no SOL claim succeeded" |
| M3 sweep drops an unpayable amount instead of keeping it pending (F3) | 2 fail | caught (an equality assertion) |
| M4 `close_settled` ignores the ATA balance (F2) | 1 fails | caught (an equality assertion; the log does not name which) |
| M5 anyone closes a non-empty record once claims start (F4 too wide) | 3 fail | caught (an equality assertion) |
| M6 the last pending pull leaves later arrivals behind (F3) | 1 fails | caught (an equality assertion) |
| M7 token sweep uses the vault's deadline only (F7) | 1 fails | caught: "token sweep not due succeeded" (invariant 22) |
| M7b (after F8) token sweep uses the vault's SOL deadline instead of its own (F7) | 2 fail | caught: "due token sweep failed" |
| M8 the first SOL claim does not restart the SOL window (F8) | 2 fail | caught (an equality assertion: the first SOL claim's `paused_until`) |
| M9 every SOL claim restarts the SOL window (F8 too wide) | 1 fails (the deployed mid-Claiming vault) | caught (an equality assertion) |
| M10 the token sweep also waits for the SOL window (F8 leaking into tokens) | 1 fails | caught: "due token sweep failed" |

Compute units (LiteSVM, release build, after the audit fixes and F8, binary `3875afff...`): `token_deposit` 38,381 when it creates the token vault and ATA, 18,999 after that; `token_withdraw` 14,261; `token_claim` 19,120 (first claim); `token_sweep_unclaimed` 20,958 with one payee; `close_token_vault` 17,296. SOL side: `claim` 7,398 (first), `cancel` 7,933, `close_settled` 11,045, `sweep_unclaimed` 10,026 (4 heirs), all under the 15,000 CU test limit. (Figures move by a few thousand CU between builds; the tests assert the bounds, not exact values.)

Account sizes (test `account_layout_sizes`): `Vault` 371 bytes, unchanged from the deployed program. `TokenVault` 140 bytes (8 discriminator + 132), new on this branch: vault, mint, status, claimed bitmap, snapshot, claimed total, bump, first token claim time, swept flag, five pending amounts.

Program size: the `.so` grows from 220,864 bytes (`main`) to 360,696 bytes (anchor-spl, the token CPIs and the audit fixes including F8; sha256 `3875afff...`). The verified build that went to devnet is 366,544 bytes; the program account was extended by 150,000 bytes for it.

Client compatibility: `cancel` and `close_settled` gained two last accounts, the token vault PDA and the vault's USDC ATA. `npm run compat:deployed` (in `app/`) checks this for real: it downloads the binary deployed on devnet today (read only, programdata `7qAsVQ8AaTTa3og6Qm6da8tFFqSrGxwaLmGNRMSGQzcq`, last deployed at slot 531756658) and runs both clients against it and against the branch binary on a Surfpool surfnet with throwaway keys. Result on 2026-12-18:

| Binary | Client | `cancel` | `close_settled` |
|---|---|---|---|
| deployed today | main (2 accounts) | OK | OK |
| deployed today | branch (4 accounts) | OK | OK |
| branch | main (2 accounts) | fails: `AnchorError caused by account: token_vault. Error Code: AccountNotEnoughKeys. Error Number: 3005` | same failure |
| branch | branch (4 accounts) | OK | OK |

(Rerun after the audit fixes, with the regenerated client committed as `af9091f`; the script labels it with the HEAD it ran on, `c5fc01a`.)

So the regenerated app can be deployed before the program upgrade. The old app must not stay live after it: its cancel and close buttons would fail with error 3005, and no funds move.

Fuzz runs with the token ops (release build, `PROPTEST_CASES=N cargo test --release --test fuzz random -- --nocapture`):

| Cases | Steps | Time | Result |
|---|---|---|---|
| 256 (default) | | | pass |
| 1,000 | 30,087 | 54.2 s | pass |
| 20,000 | 604,628 | 1,036.5 s | pass |

State-changing steps in the 20,000-case run: deposit 21,597, withdraw 9,469, heartbeat 5,032, pause 18,549, claim 10,505, update 9,081, guide 9,607, advance 78,437, stray 26,012, cancel 935, sweep 1,041, close 234, t_deposit 4,826, t_withdraw 2,717, t_claim 3,672, t_sweep 696, t_close 3,266, t_stray 7,910.

After the audit fixes (binary sha256 `e4ab58ad...`), the fuzz test runs two phases in turn: every instruction, then a token endgame phase biased toward the audit paths (awkward recipients, third-party dust, year-long jumps, sweeps and closes). `PROPTEST_CASES=20000 cargo test --release --test fuzz random -- --nocapture`, 2026-12-18:

| Phase | Cases | Steps | Time | Result |
|---|---|---|---|---|
| all instructions | 20,000 | 602,593 | 1,422.1 s | pass |
| token endgame | 20,000 | 601,502 | 1,336.2 s | pass |

Audit paths reached as successful steps (all instructions / endgame): a claim that created the token vault record 615 / 3,774; a sweep that left an amount pending 157 / 1,128; a pull of a pending amount 7 / 295; anyone closing an empty token vault after claims started 0 / 148; dust into a vault ATA with no record 4,549 / 24,910. The liveness forks after every step also exercise the pulls and closes.

Rerun after F8 (binary sha256 `3875afff...`, model with the SOL window from the first SOL claim and invariant 26), same command, 2026-12-18:

| Phase | Cases | Steps | Time | Result |
|---|---|---|---|---|
| all instructions | 20,000 | 597,930 | 1,407.8 s | pass |
| token endgame | 20,000 | 597,947 | 1,350.2 s | pass |

Audit paths (all instructions / endgame): first SOL claim after a token-first start 1,024 / 2,434; record created by a claim 600 / 3,755; sweep left an amount pending 182 / 1,079; pending pulled 14 / 281; empty record closed by anyone 0 / 153; dust into an ATA with no record 4,513 / 24,750.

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
- No paid human audit. Mainnet would need one, plus a multisig or immutable upgrade authority (the verifiable build is already in place).
- Deployed program: native SOL and the USDC token vault (one allowlisted mint, devnet USDC), on devnet since 2026-12-21. The token code had internal AI-assisted review only. Accepted risk: Circle's freeze authority over USDC can freeze the vault's token account (then no token can move, and the parent vault can never be closed, so about 0.0035 SOL of rent stays locked) and the owner's token account (then the owner cannot drain the token side to cancel until it is unfrozen).
- A claim of either asset ends the owner's control and freezes the SOL snapshot; the token snapshot is frozen at the first token claim. The SOL claim window counts from the first SOL claim, the token window from the first token claim (F8, F7). An asset nobody has claimed cannot be swept: it stays claimable by the heirs, and the parent's rent stays locked until they do. The app's USDC screens are on the branch and stay off until the program upgrade.
- If no heir ever claims, funds stay in the vault.
- One vault per owner.
