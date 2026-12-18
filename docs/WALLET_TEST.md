# Real wallet test: Phantom on devnet (about 10 minutes)

The automated test (`app/tests/wallet.e2e.mts`, `npm run test:wallet`) drives the app with a
Wallet Standard test wallet in Playwright's bundled Chromium. This checklist is the human half:
the same path with a real Phantom extension on devnet, to catch what a test wallet cannot
(Phantom's own popups, its simulation warnings, its network setting).

Record the result at the bottom and commit it.

## Which app to open

The wallet fixes live on the `grant-scope` branch and are **not** on the production URL yet.
Test one of these, and write down which one you used:

- **Local (default):** in `app/`, run `npm install` and then `npm run dev`, and open
  http://localhost:3000. With no `NEXT_PUBLIC_RPC_URL` set it talks to devnet.
  "Add test SOL" only works if `app/.env.local` has `FAUCET_SECRET_KEY`. Without it, use the
  faucet links below.
- **Preview:** a Vercel preview deployment of `grant-scope`, if one has been made.

Do not use https://heirloom-nine-gray.vercel.app for this test until `grant-scope` is merged and deployed.

## Before you start (2 minutes)

1. Install Phantom from phantom.com in a normal Chrome profile. Use a **fresh test wallet**,
   never one that holds real funds.
2. Phantom: Settings (gear) > Developer Settings > turn on **Testnet Mode**, then choose
   **Solana Devnet**. The balance should now read in devnet SOL.
3. Get devnet SOL into the Phantom address (copy it from the Phantom account menu):
   - https://faucet.solana.com (choose Devnet; it may ask you to sign in with GitHub), or
   - in the app, after connecting (step 2 below), click **Add test SOL** (0.3 SOL, if the
     faucet key is configured).
   You need about 0.15 SOL. The demo heirs also need a little for fees: switch to **Heir A**
   and **Heir B** and click **Add test SOL** for each, or send them 0.01 SOL from Phantom.

## Owner path (5 minutes)

| # | Do this | You should see |
|---|---------|----------------|
| 1 | Open the app. | The deed says "No vault yet". The top bar shows Owner, Heir A, Heir B, Guardian. |
| 2 | Click **Use my wallet**, then **Phantom**. Approve the connection in Phantom. | The button turns into **Disconnect wallet**, and a **My wallet** role appears in the top bar. |
| 3 | Click **My wallet**. | The top bar shows your Phantom address and its devnet balance. The panel says "Set up your vault". |
| 4 | Set **SOL to lock now** to `0.05`. Leave 90 seconds, 30 seconds and the demo Guardian. Click **Review with Claude**. | A review card with "Signer and fee payer" equal to your Phantom address, and "Simulation: would succeed". |
| 5 | Click **Sign and create vault**. | A Phantom popup. It should show about 0.05 SOL leaving plus a small rent and fee, on **devnet**. Approve. A toast "Vault created" with an Explorer link. |
| 6 | In **Funds**, set the amount to `0.01`, click **Deposit**, then **Sign deposit**, approve in Phantom. | Toast "Done". "Balance in vault" goes up by 0.01. |
| 7 | Click **Withdraw**, then **Sign withdrawal**, approve. | Toast "Done". The balance goes back down. |
| 8 | In **Check-in**, click **Sign check-in**, then **Sign check-in** in the review card, approve. | Toast "Checked in". The countdown restarts from about 2:00. |
| 9 | (Needs the Claude key.) In **Handoff guide**, type a sentence, click **Draft guide with Claude**, then **Seal hash on-chain**, then **Sign and seal guide**, approve. | Toast "Guide sealed". "Handoff guide hash" shows a hex value. Skip this row if Claude is not configured, and note it. |

## Heirs claim, the wallet closes (3 minutes)

| # | Do this | You should see |
|---|---------|----------------|
| 10 | Wait until the countdown reaches zero (about 2 minutes after the last owner action). | Status "Unlocked for heirs". |
| 11 | Click **Heir A**, then **My wallet's vault**. Click **Review claim with Claude**, then **Sign and claim**. | No Phantom popup (the demo key signs). Toast "Share claimed". |
| 12 | Same for **Heir B**. | Status "Closed" and a "Settled" seal. |
| 13 | Click **My wallet**. Click **Review close with Claude**, then **Sign and close**, approve in Phantom. | Toast "Vault closed". The deed says "No vault yet". Phantom's balance goes up by the rent deposit (about 0.0035 SOL). |

## Optional: the wallet as heir and guardian (3 minutes)

| # | Do this | You should see |
|---|---------|----------------|
| 14 | Click **Owner** (the demo Owner). In the setup form click **Name my wallet as heir 2**, and set **Guardian** to "My wallet". Create the vault with 0.02 SOL. | Toast "Vault created". The deed lists "My wallet" as an heir and as guardian. |
| 15 | Click **My wallet**, then **Demo Owner's vault**. In **Guardian**, set 1 minute, **Review pause with Claude**, **Sign pause**, approve in Phantom. | Toast "Unlock delayed". "1 of 3 pauses used". |
| 16 | Wait for the unlock (about 3 minutes), then **Review claim with Claude**, **Sign and claim**, approve. | Toast "Share claimed". Phantom receives 40% of the vault. |

## Optional: e-mail check-in relay, Phantom co-signing (5 minutes, local only)

This checks that Phantom signs a transaction whose fee payer is someone else and returns it
unchanged. The relay refuses any transaction the wallet changed (see `docs/RELAY.md`). It needs a
throwaway devnet fee-payer key on your machine. Never use your main key.

Setup: `solana-keygen new --no-bip39-passphrase -o /tmp/relay-test.json`, fund that address with
0.1 devnet SOL at faucet.solana.com, then start the app with
`RELAY_FEE_PAYER_SECRET_KEY="$(cat /tmp/relay-test.json)" RELAY_DEV_LINKS=1 npm run dev`.

| # | Do this | You should see |
|---|---------|----------------|
| 17 | With a vault owned by your Phantom wallet (steps 4 and 5), run `curl -s -X POST localhost:3000/api/relay/dev-link -H 'content-type: application/json' -d '{"owner":"<your Phantom address>"}'` and open `localhost:3000` plus the returned `path`. | "Check in to your Heirloom vault", your address as vault owner. |
| 18 | Connect Phantom, click **Sign check-in**, approve. Note the network fee Phantom shows. | Phantom shows no fee for you (or a fee paid by another account). Then "Checked in. The timer starts over from now." and your SOL balance is unchanged. |
| 19 | Reload the page. | "This check-in link was already used." |

If step 18 says "Refused: accounts must be exactly..." or "only the heartbeat instruction",
Phantom changed the transaction (for example by adding a compute-budget instruction). Copy the
message word for word; it decides whether the relay can stay this strict. Delete
`/tmp/relay-test.json` afterwards.

## Things to note while testing

- Any Phantom warning text (for example "This transaction could not be simulated" or a
  malicious-site warning). Copy it word for word.
- Whether Phantom's popup ever says mainnet. It must say devnet.
- Whether any step needed a second click or a page reload.

## Result

- Date, tester:
- App URL used (local or preview, with commit):
- Phantom version:
- Steps passed:
- Steps failed or skipped, with the exact message:
