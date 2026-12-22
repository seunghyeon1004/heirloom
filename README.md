# Heirloom

A dead-man's switch for crypto inheritance on Solana. You lock SOL in a program-owned vault and name your heirs. Then you check in from time to time. If you stop checking in, the timer runs out, and after a grace period each heir can claim their share. Claude is the check-in companion: it writes the nudge and explains every transaction in plain words before you sign. It can never move funds or reset the timer.

> Prototype on Solana **devnet** with test SOL. Not a legal will, not financial advice.

- Program (devnet): `2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv` ([Explorer](https://explorer.solana.com/address/2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv?cluster=devnet))
- Live demo: https://heirloom-nine-gray.vercel.app
- [MLH x Solana microgrant completion report](docs/GRANT.md)
- Demo video (22 December 2026, 2:34, current design, with USDC and the heir link): https://youtu.be/4Hv6fS21bJA
- Earlier video (16 December 2026, 2:20, previous design): https://youtu.be/Me1POXmxMo0
- First video from the hackathon weekend: https://youtu.be/LiBoJAFgH70
- Pitch deck: [docs/deck.pdf](docs/deck.pdf)
- Deploy tx (devnet, verified build of commit e9bdee6, 2026-12-21, SOL and USDC): [547fnQB…zpdCJ](https://explorer.solana.com/tx/547fnQBty1BYbLVbKkrojSFVuhQ3eZkZW6CkCgJFEdH8vXdcLrdzZLbhrWsmk3CaFoV4fnTvRfnCzzJ4QnFzpdCJ?cluster=devnet), IDL published on-chain. On-chain hash `e63e1a35…8f34` equals `solana-verify build` of the public commit (see `docs/SECURITY_REVIEW.md`). The earlier SOL-only deploy (commit f8b3ca7, 2026-12-11) had hash `c63f163e…e61c`.
- Example demo vault on devnet: [A943…6xxb](https://explorer.solana.com/address/A943ZDs8jAjxLx3NzgZWDVDU5u2LpwhLNCvAbfQp6xxb?cluster=devnet) (created, checked in, guide sealed, guardian pause, two claims)
- Built for the MLH Solana Hackathon (Nov 6 to 8, 2026) by Seunghyeon Baek

## What it does

| Role | Can do | Can never do |
|---|---|---|
| Owner | create the vault, deposit, withdraw, check in, change heirs or timing, seal a handoff-guide hash, close the vault | anything after the first heir claims |
| Heartbeat relay (optional key) | `heartbeat` only | withdraw, change config, close |
| Guardian (optional) | delay the unlock, at most 30 days per pause and 3 pauses per check-in period | move funds, claim, change config |
| Heir | claim their share once, after `last_check_in + interval + grace` (and after any guardian pause) | claim twice, claim early, take another heir's share |

Every owner-signed instruction counts as proof of life and restarts the timer. The first claim freezes the pot, so every share is computed on the same balance. The last heir also gets the rounding dust and any SOL sent straight to the PDA.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Next.js app<br/>@solana/kit + Codama client]
    P[Demo wallets<br/>Owner, Heir A, Heir B, Guardian]
  end
  subgraph Server[Next.js route handlers]
    CI[/api/ai/checkin/]
    EX[/api/ai/explain/]
    GD[/api/ai/guide/]
    F[/api/faucet devnet only/]
  end
  C[(Claude claude-sonnet-5-5)]
  S[(Solana devnet<br/>Heirloom program)]
  UI -- simulate, sign, send --> S
  P -. signs .-> UI
  UI --> CI & EX & GD
  CI & EX & GD -- reads vault facts --> S
  CI & EX & GD --> C
  F --> S
```

- `programs/heirloom`: the Anchor 1.2.1 program in Rust.
- `app/src/generated`: a Kit client that Codama generates from the Anchor IDL (`npm run codegen`).
- `app/src/lib/heirloom.ts`: shared helpers for the PDA, fetch and decode (with an owner check), the vault view and the instruction builders.
- `app/src/lib/tx.ts`: the transaction path: build, then `simulateTransaction`, then the user approves, then sign, send and confirm. It also reads the clock from the Clock sysvar.
- `app/src/app/api/ai/*`: the Claude calls. The server reads the vault from chain itself, so the browser cannot feed the model false numbers about the vault. The explain route is the exception: the amount being signed, the pause length and the simulation result come from the browser, so that explanation describes what the page says it is about to send. The model gets those facts as tagged JSON data.

### Vault PDA

```
seeds = ["vault", owner_pubkey]      program = 2GvF...bKv      size = 371 bytes

Vault {
  owner, heartbeat_authority, guardian: Option<Pubkey>,
  heirs: Vec<{ key, share_bps }> (1..=5, sum = 10_000),
  checkin_interval_secs, grace_period_secs, last_heartbeat, created_at,
  paused_until, pauses_used, status: Active | Claiming | Settled,
  claimed_bitmap: u8, claim_snapshot, claimed_total, guide_hash: [u8; 32], bump
}
lamports = rent-exempt minimum + the protected SOL
```

```mermaid
stateDiagram-v2
  [*] --> Active: initialize
  Active --> Active: heartbeat, deposit, withdraw, update_config, set_guide_hash (timer restarts)
  Active --> Active: guardian_pause (bounded)
  Active --> [*]: cancel (all lamports back to owner)
  Active --> Claiming: first claim after unlock (pot snapshot)
  Claiming --> Claiming: claim
  Claiming --> Settled: last heir claims (sweeps remainder)
  Claiming --> Settled: sweep_unclaimed, 1 year after the first claim
  Settled --> [*]: close_settled (rent back to owner)
```

### Instructions

`initialize(heirs, interval, grace, guardian?, heartbeat_authority?)`, `deposit(amount)`, `heartbeat()`, `withdraw(amount)`, `update_config(...)`, `set_guide_hash(hash)`, `cancel()`, `guardian_pause(secs)`, `claim()` (accounts: heir signer, `recipient`, vault), `sweep_unclaimed()` (permissionless; remaining accounts = heirs who claimed), `close_settled()` (permissionless).

- `claim` pays the heir's share to a `recipient` the heir signs for, usually the heir's own wallet. A brand-new heir wallet whose share is below the rent-exempt minimum of an empty account (about 0.00089 SOL) gets a clear `RecipientNotRentExempt` error and can name any funded account instead, so a tiny share can always be claimed.
- `sweep_unclaimed` exists for a lost heir key. One year after the first claim, anyone may split what is left among the heirs who already claimed, pro rata to their shares, and settle the vault. The amounts never depend on wallet balances, so nobody gains by timing the sweep; a portion the payee account cannot take (an empty wallet when the portion is below the payee account's rent minimum, or a program account) stays in the vault and returns to the owner at `close_settled`. Until someone does, a late heir can still claim normally. The year counts from the first claim, not from the unlock, so a vault that sat unlocked for years still gives the other heirs a full year after the first on-chain `Claimed` event.
- `close_settled` closes a settled vault and returns its rent, plus anything sent to it after settlement, to the owner who paid it.

## Security notes

- Signer and authority checks are Anchor constraints. Owner instructions derive the PDA from the signer's key (`seeds = ["vault", owner]` plus `has_one = owner`), so another wallet cannot point at someone else's vault. `heartbeat` takes the owner or the relay key only. `guardian_pause` requires `vault.guardian == Some(signer)`.
- Account type and owner checks: `Account<Vault>` checks the discriminator and program ownership. A test copies the vault's bytes into a system-owned account and shows the program rejects it.
- Arithmetic uses checked math throughout, and shares are computed in u128. `overflow-checks = true` is set in release builds.
- Double claims are blocked by a claimed bitmap. Each claim sets its bit before any lamports move.
- Rent: withdrawals and claims never go below the rent-exempt minimum. The vault ends with exactly that minimum, and a test asserts it. Payouts check the recipient's rent state first, so a payout cannot abort a claim or sweep with the runtime's opaque rent error.
- The heir share base is frozen at the first claim. After that, deposits and owner actions are rejected.
- The guardian can delay heirs by at most about 90 days in total (3 pauses of up to 30 days each). A pause holds the unlock until the signing time plus the pause; it is not added to the unlock time, so a pause shorter than the time already left changes nothing. The counter resets whenever the timer restarts: an owner action, a deposit, or a heartbeat from the owner or the relay key. The guardian never touches funds.
- The relay key can only call `heartbeat`. If it leaks, the worst case is that an attacker keeps the vault alive and delays inheritance. Funds cannot move. The owner can rotate it with `update_config`.
- The full review, invariants, fuzzing method and dependency audit are in [`docs/SECURITY_REVIEW.md`](docs/SECURITY_REVIEW.md).
- The AI layer has no keys and no signing power. Claude only explains and nudges, and only a wallet signature changes state. The guide endpoint refuses text that looks like a seed phrase or private key. Only the guide's SHA-256 goes on-chain.

## Run and test

Requirements: Rust (the toolchain is pinned in `rust-toolchain.toml`), Solana CLI 4.x, Anchor CLI 1.2.1, Node 20.18+ and Surfpool 1.5.

```bash
# program + 40 LiteSVM tests + 35 USDC tests + the property-based fuzz test (256 random sequences)
NO_DNA=1 anchor test --skip-deploy   # Anchor.toml targets devnet; --skip-deploy keeps tests local

# longer fuzz run (release build is about 8x faster)
PROPTEST_CASES=20000 cargo test --release -p heirloom --test fuzz -- --nocapture

# dependency checks (policy and reasons in deny.toml and .cargo/audit.toml)
cargo audit && cargo deny check

# reproducible build (Docker), then compare with the chain
solana-verify build --library-name heirloom --arch v3
solana-verify get-program-hash -u devnet 2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv

# full scenario on devnet with a funded throwaway key: create, deposit, wait 60 s, claim with recipient, close
cd app && npx tsx scripts/devnet-scenario.mts <payer.json>

# end-to-end test through the generated Kit client on an embedded Surfpool surfnet,
# plus the e-mail check-in relay's abuse tests (docs/RELAY.md) and the app's USDC helpers
# (deposit, withdraw, a two-heir split, a pending amount collected later, close-out with dust)
cd app && npm install && npm run test:surfpool

# the real-wallet path: next dev + Playwright's bundled Chromium + a Wallet Standard test wallet,
# signing every instruction the app exposes (owner, heir and guardian roles, USDC included) and the relayed
# check-in on a surfnet; USDC_SHOTS_DIR=<dir> also saves the USDC sheets (docs/screenshots/usdc-*.png)
npm run test:wallet

# local fallback for the Phantom checklist (docs/WALLET_TEST.md; a preview link comes first):
# the app on http://127.0.0.1:3000 against devnet, relay on, with a throwaway relay fee payer
# in app/.phantom-check/ (only its address is printed)
npm run phantom-check

# cross-version check: the previous client's and this client's cancel and close_settled against
# the binary deployed on devnet (read with getAccountInfo, nothing sent) and the local binary
npm run compat:deployed

# type check including tests and scripts, plus lint on them
npm run typecheck

# regenerate the TypeScript client after changing the program
anchor build && (cd app && npm run codegen)

# local app against a local surfnet
surfpool start --offline --no-tui --no-deploy -a <your-throwaway-pubkey>
solana program deploy target/deploy/heirloom.so --program-id <program-keypair> --url http://127.0.0.1:8899 --keypair <throwaway>
cp app/.env.example app/.env.local   # set ANTHROPIC_API_KEY, FAUCET_SECRET_KEY, NEXT_PUBLIC_RPC_URL
cd app && npm run dev
```

Devnet deploy (throwaway key, explicit flags on every command):

```bash
solana program deploy target/deploy/heirloom.so --program-id .keys/program-keypair.json \
  --url devnet --keypair .keys/deployer.json
```

Test coverage (`programs/heirloom/tests/vault.rs`): config storage; bad shares, zero share, duplicate heir, owner as heir, too many heirs, interval and grace bounds, re-initialisation; withdraw limits and rent floor; non-owner withdraw and deposit; heartbeat by the owner and relay vs. strangers; the relay cannot withdraw, update or cancel; the exact unlock boundary (t-1 fails, t succeeds); the 60/40 split with odd lamports, double claim, non-heir and settled; owner and guardian powers ending after the first claim; owner activity reviving an expired but unclaimed vault; stray lamports going to the last heir; guardian pause bounds, count and inability to move funds; heartbeat clearing pauses; update validation; guide hash owner-only; cancel refund and re-create; a fake vault owned by another program; five heirs claiming in any order with an exact total; a 1 bps heir with an empty wallet claiming through a funded recipient (first and last claimer); recipient rules (not the vault, not a program, heir must sign); the claim deadline (t-1 refused, t allowed, counted from the first claim), sweep account-list checks (missing, reordered, unclaimed, stranger, read-only), the pro-rata sweep, sweep payouts that do not depend on a co-heir's wallet balance, a sweep that settles even when no claimed heir can receive; off-curve (PDA) heir keys rejected; `close_settled` only when settled, rent to the owner only, then re-create; a vault written byte-for-byte in the deployed 371-byte layout running heartbeat, claims, sweep and close on the new program; the vault PDA as heir; for every instruction, a vault owned by another program, at a non-PDA address, with a wrong discriminator or read-only, and a missing or wrong signer; a fake system program, unknown and truncated instruction data; compute units per instruction (all under 15,000 CU, measured in `docs/SECURITY_REVIEW.md`).

USDC tests (`programs/heirloom/tests/token.rs`): the token vault and its ATA created on deposit, which counts as a check-in; only the allowlisted mint and the classic Token program; strangers and foreign token accounts refused; no token claim before the unlock; a token-first claim freezing SOL exactly like a SOL-first claim; every owner and guardian power gone after a token claim; the 60/40 token split with dust and late tokens to the last heir; recipient rules (frozen ATA, wrong mint, the vault's ATA, heir signature); `cancel` and `close_settled` refused while the token vault exists; closing by the owner while active and by anyone once settled; the token sweep (deadline, account list, one run only); the audit regressions (eight of them failed on the program before the fixes): nobody claims tokens, so the sweep is refused and the tokens stay claimable; heirs claim only tokens, so the SOL sweep is refused and the SOL stays claimable; USDC sent straight to the vault's ATA is claimable by heirs, and `cancel` and `close_settled` refuse while the ATA holds tokens; a payee the sweep cannot pay (frozen ATA or no ATA) keeps the amount and pulls it later; anyone closes an empty token vault once claims have started; dust cannot block `cancel`; a partly claimed token vault cannot be closed and reopened; a late token record gets its own claim window; after token-only claims the SOL window counts from the first SOL claim, so the first SOL claimer cannot sweep a co-heir's SOL at once (F8), while a vault the deployed program left mid-Claiming keeps its window; fake and forged token vault and token accounts; account sizes (Vault 371 bytes, unchanged; TokenVault 140); compute units (the token instructions use more than the SOL ones: up to 39,881 CU for a first deposit that creates the token accounts).

Fuzz test (`programs/heirloom/tests/fuzz.rs`): `proptest` generates a random vault (1 to 5 heirs with lopsided shares, some heirs with empty wallets, tiny to large pots) and up to 60 random instructions from every entry point, including stray transfers and big clock jumps. A reference model checks the invariants listed in `docs/SECURITY_REVIEW.md` after every step, and on a copy of the chain it checks that every heir can still claim and that the vault can still settle if only one heir ever shows up. Five injected bugs (see the review) were each caught. Two one-hour release runs (340,000 cases, 10.2 million steps) found no invariant break.

## Honest limitations

- Devnet prototype, with no audit. Do not use it with real funds.
- Liveness is a heuristic. A missed check-in does not prove death, and the grace period, guardian pause and owner's power to revive (any owner action before the first claim) exist to limit false unlocks. The flip side is that an owner who can still sign can always stop the inheritance before the first claim.
- The e-mail check-in relay (fee payer only, `docs/RELAY.md`) is built and tested, but it is not switched on in the live app (its routes answer 503 there) and e-mail delivery is not built: it would need a mail API account, a funded devnet fee-payer key and a shared KV store, none of which exist yet.
- USDC: the devnet program (upgraded 2026-12-21) holds native SOL and one allowlisted token, devnet USDC (classic SPL Token). The app's USDC screens (owner deposit and withdraw, heir claim and collect, close-out) switch on when the program they talk to has the token instructions. `app/scripts/devnet-usdc-scenario.mts` ran the whole flow on devnet after the upgrade (deposit 10 USDC, withdraw 1, heirs claim 5.4 and 3.6 paying for their own claims, close-out in one transaction). Circle's freeze authority over USDC is an accepted risk: see `docs/USDC_DECISION.md`. The token code had internal AI-assisted review only (two audits on 12/18 and a re-audit of the fixes: no Critical or High; the Medium and Low findings are fixed with regression tests, including F8 on the SOL side). The independent audit of 12/11 did not cover it, and there is no paid human audit.
- One vault per owner (the PDA is keyed by the owner). A settled vault can be closed with `close_settled` to return its rent and free the PDA.
- `MIN_INTERVAL_SECS = 60` and a zero grace period are allowed so the demo can unlock in a minute. That is a mainnet blocker: a production build needs a floor of days (for example 7 days interval, non-zero grace).
- A heir who has not claimed within one year of the first claim forfeits their share to the heirs who claimed, once anyone runs `sweep_unclaimed`. If no heir ever claims, the vault stays Active forever (nobody can sweep it); the funds are stuck, not stolen.
- Clock: unlock and deadline use the validator clock (`Clock::unix_timestamp`), which can drift by seconds to minutes. All windows are long enough for that not to matter, except the 60-second demo interval.
- The `heartbeat_authority` key can keep the vault alive forever if it keeps signing. Do not hand it to an automated service you do not control.
- The demo uses four throwaway keypairs kept in browser `localStorage`, so judges can play every role without installing a wallet. A real Wallet Standard wallet (Phantom, Solflare and so on) can also connect ("Use my wallet") and sign as the owner of its own vault, or as heir or guardian of another. An automated test drives that path with a Wallet Standard test wallet in Playwright's bundled Chromium, both for wallets that sign and for wallets that only sign and send. A run with the real Phantom extension is a manual checklist (`docs/WALLET_TEST.md`). It was run once on 2026-12-21 against the live app with Phantom 26.48.0 on devnet: create with deposit, SOL withdraw, USDC deposit and withdraw, both heirs' SOL and USDC claims, and close all went through. A second run on 2026-12-22 added a check-in on its own, the sealed handoff guide, and Phantom as heir and guardian. The e-mail check-in was not run. The five problems the two runs found, and their fixes, are listed in that file.
- The handoff guide text is stored only in the browser in this prototype. The chain holds only its SHA-256. A production version would encrypt it to the heirs, store it off-chain, and release it after a claim.
- The check-in is in-app chat. It does not send email or Telegram reminders yet, and there is no scheduled relay. The `heartbeat_authority` relay key is supported and tested on-chain, but the hosted relay is not wired up.
- Rate limiting on the API routes is in-memory per server instance (best effort).
- RPC: the app talks to the public devnet endpoint, which refuses a browser after about 100 requests in 10 seconds (HTTP 429). The app retries, then sends requests through its own `/api/rpc` route for a minute; that route allows only the methods the app uses and tries two other keyless devnet endpoints. A production build needs a paid RPC provider.
- The faucet route tops up demo wallets from a throwaway devnet key and is disabled when that key is unset.
- This is not a legal will and it does not replace inheritance law in any jurisdiction.

## Built with

Anchor 1.2.1, LiteSVM 0.18, Surfpool 1.5, @solana/kit 8.6, Codama, Next.js 16 and the Anthropic TypeScript SDK (Claude `claude-sonnet-5-5`). The fonts are General Sans (Fontshare) and Geist Mono. Templates and libraries are listed in `app/package.json` and `Cargo.toml`. The first version was written during the hackathon window, starting Nov 6, 2026 12:00 ET. The real-wallet path, the USDC vault and the check-in relay were added in December 2026 under the MLH x Solana microgrant.

## License

MIT
