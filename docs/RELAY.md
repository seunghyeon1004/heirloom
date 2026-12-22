# E-mail check-in relay (fee payer only)

Goal: an owner who gets a reminder e-mail can check in with one wallet signature and no SOL.
The relay pays the network fee. It holds **no key that can check anyone in**: the `heartbeat` is
signed by the owner's own wallet, and the relay adds only its fee-payer signature, and only to a
transaction it has checked.

## Local reminder demo

With the app dependencies installed and `target/deploy/heirloom.so` built, run
`cd app && npm run demo:reminder` from the repository root.
[The script](../app/scripts/reminder-demo.mts) creates a vault on an embedded, offline
Surfpool network. It advances the chain clock in 15-second steps and checks the vault
each time. When the check-in is 30 seconds away, one e-mail goes into an in-memory mailbox.

The script reads the link from that message and calls the relay service directly.
A temporary owner key signs the heartbeat. The script checks the new deadline and both
balances on chain, then verifies that the relay rejects reuse without charging another fee.
It stops the local network on exit. No e-mail leaves the process.

**The relay is off on the live app.** Real e-mail delivery, scheduling infrastructure
and e-mail enrolment are still not built.

## Flow

1. In the local demo, the reminder job calls `relay.issueLink(owner)`. That makes a one-time nonce bound to the
   owner's wallet and vault PDA, valid for 72 hours, and the e-mail carries `/checkin?n=<nonce>`.
2. The owner opens the link (`app/src/app/checkin`). The page loads the owner, vault and fee payer
   from `GET /api/relay/link`. The owner connects the wallet; any other wallet is told to switch.
3. The page builds the real `heartbeat` (legacy message, fee payer = relay) and the wallet signs
   its own slot only (`partiallySignTransactionMessageWithSigners`).
4. `POST /api/relay/submit` (`app/src/lib/relay/service.ts`) does this, in this order:
   - IP rate limit; the link must exist, be unused and unexpired, and have fewer than 5 attempts;
   - `validateCheckinTransaction` (`app/src/lib/relay/validate.ts`): legacy message only; accounts
     exactly `[fee payer, owner, vault, Heirloom]`; 2 signers (the owner read-only); exactly one
     instruction, to Heirloom, with the heartbeat discriminator and accounts `[owner, vault]`;
     the owner's signature valid over the message bytes; the fee-payer slot empty. The vault is
     the PDA of the bound owner, so another wallet, another vault, another program, an extra or
     compute-budget instruction, lookup tables, and the relay key inside the instruction are all
     refused;
   - the blockhash is still valid; per-owner (3 a day) and global (120 an hour) relay limits;
   - the relay signs, then **simulates with signature verification**. A check-in that would fail
     (for example a vault that is no longer Active) is refused before any fee is spent;
   - the link is consumed atomically (`take`), and only then is the transaction sent.

Why each check matters: without the exact account and instruction check the relay would pay for
anything it is handed. Without the owner binding, one link could keep any vault alive. Without
"relay key not in the instruction", an owner who set `heartbeat_authority` to the relay key would
get check-ins signed by the relay itself.

## What is tested (`npm run test:surfpool`, `npm run test:wallet`)

- 18 validator cases: the valid heartbeat, then refusals for an extra compute-budget
  instruction, two heartbeats, a SOL transfer from the fee payer, another Heirloom instruction
  with the heartbeat accounts, another vault, another wallet's own vault, the relay as heartbeat
  signer, a missing owner signature, a forged signature, a message changed after signing, a v0
  message, the owner as fee payer, a header that makes the owner writable, another program
  index, swapped accounts, a pre-filled fee-payer slot, and garbage.
- 6 service tests on an embedded Surfpool surfnet: a valid link moves `last_heartbeat`, the owner
  pays nothing, and the relay pays exactly 10,000 lamports. Then a replayed link, a wrong wallet,
  an extra instruction, a stale blockhash (each refused at no cost, and the link still works
  afterwards), an expired link, an unknown link, a cancelled vault (refused before paying), the
  limits (attempts per link, links per owner, relays per owner, the global cap, per IP), and an
  RPC failure on send (502, link given back).
- Mutation check: each of the 10 validator checks and 7 service checks was disabled one at a
  time and the relay suite rerun. 16 of the 17 made a test fail. The survivor is the early
  "already used" check in `submit`. A replay is still refused there, by the atomic `take`, so
  that check is defense in depth.
- Playwright: the check-in page signed by a Wallet Standard test wallet. The wallet's SOL is
  unchanged, the fee payer of the signed message is the relay, and reloading the used link shows
  "already used".

## Not built: needs outside accounts

These need accounts or keys the owner must create. Nothing was signed up for, and no key was made
or funded.

| Needed | Why | Where it plugs in |
|---|---|---|
| A transactional e-mail API account (for example Resend, Postmark or Amazon SES) with a verified sender domain, and its API key as a Vercel env var | sending the reminder | a `sendReminder(to, link)` function called by the cron route |
| A devnet fee-payer key, server-side only, funded with about 0.1 devnet SOL (about 10,000 check-ins: two signatures at 5,000 lamports each), as `RELAY_FEE_PAYER_SECRET_KEY` (JSON byte array) in Vercel env | paying check-in fees | `app/src/lib/server/relay.ts` (already reads it) |
| A shared KV store (for example Upstash Redis or Vercel KV) | one-time nonces and rate limits must survive across serverless instances; the in-memory versions only hold for one instance | implement `NonceStore` and `RateLimiter` (`take` must be atomic, for example `SET NX` or a Lua compare-and-set) |
| `CRON_SECRET` and a Vercel Cron schedule | a daily job that finds vaults whose check-in is due soon and mails a link | a new `/api/relay/cron` route that checks the secret |
| An e-mail sign-up step | the owner binds an e-mail to their wallet. The owner should sign an off-chain message ("send Heirloom reminders for <owner> to <email>") so nobody can subscribe someone else's address. A confirmation mail is also needed against typos | a small route plus a form; stored in the same KV |

Until these exist, `RELAY_FEE_PAYER_SECRET_KEY` is unset on Vercel. The relay routes answer 503 (the test-only `dev-link` route answers 404)
and the `/checkin` page says the relay is not configured. For testing,
`RELAY_DEV_LINKS=1` enables `POST /api/relay/dev-link` (the "Make a test check-in link" button on
`/checkin`), which mints a link the way the cron job would. It works only on a local dev server
or a Vercel preview (`VERCEL_ENV=preview`), never on production.

## Limits and honest notes

- In-memory nonces and limits are per server instance. On Vercel, a used link could be accepted
  again by another instance. That is not a fund risk (it only lets the owner's own signed
  heartbeat land twice), but it breaks "one-time" until the KV exists.
- The relay pays only for transactions that passed simulation, but a transaction can still
  fail between simulation and landing. The global hourly limit bounds that loss.
- If the RPC fails while sending, the link is given back so the owner can retry (502). If the
  transaction did land anyway, the retry only repeats the owner's own check-in.
- Strict validation means a wallet that changes the transaction (for example by adding a
  compute-budget or guard instruction) is refused. `docs/WALLET_TEST.md` has a step to confirm
  that Phantom leaves a partially signed transaction unchanged.
- A wallet that can only sign and send by itself cannot co-sign. The page says so and points to
  the normal check-in.
