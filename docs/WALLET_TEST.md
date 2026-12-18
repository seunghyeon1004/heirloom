# Real wallet test: Phantom on devnet (about 10 minutes)

The automated test (`app/tests/wallet.e2e.mts`, `npm run test:wallet`) drives the app with a
Wallet Standard test wallet in Playwright's bundled Chromium. This checklist is the human half:
the same path with a real Phantom extension on devnet, to catch what a test wallet cannot
(Phantom's own popups, its simulation warnings, its network setting).

Record the result at the bottom and commit it.

## Which app to open

Every step, 1 to 19, runs on one local URL: **http://127.0.0.1:3000**. Start it with one command
from the repo (Node 20 or newer):

```
cd app && npm install && npm run phantom-check
```

It starts the `grant-scope` app against devnet and switches on the e-mail check-in relay for
local testing. On the first run it makes a throwaway relay fee-payer key in `app/.phantom-check/`
(gitignored; the secret is never printed) and prints only that key's public address and
balance. Fund that address once with 0.1 devnet SOL at https://faucet.solana.com (choose
Devnet). The script says when the funds arrive. Leave the terminal open during the test;
Ctrl-C stops the app.

Do not use https://heirloom-nine-gray.vercel.app for this test: the wallet fixes and the relay
are not deployed there yet.

## Before you start (2 minutes)

1. Install Phantom from phantom.com in a normal Chrome profile. Use a **fresh test wallet**,
   never one that holds real funds.
2. Phantom: Settings (gear) > Developer Settings > turn on **Testnet Mode**, then choose
   **Solana Devnet**. The balance should now read in devnet SOL.
3. Get devnet SOL into the Phantom address (copy it from the Phantom account menu):
   - https://faucet.solana.com (choose Devnet; it may ask you to sign in with GitHub), or
   - in the app, after connecting (step 2 below), click **Add test SOL** (0.3 SOL; this works
     only if `app/.env.local` has the app's faucet key, otherwise use the faucet).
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

## E-mail check-in: Phantom co-signs, Heirloom pays the fee (3 minutes)

This checks that Phantom signs a transaction whose fee payer is someone else and returns it
unchanged. The relay refuses any transaction the wallet changed (see `docs/RELAY.md`). It needs
the relay fee payer printed by `npm run phantom-check` to be funded (see "Which app to open").

| # | Do this | You should see |
|---|---------|----------------|
| 17 | Your Phantom wallet needs an active vault: the one from step 13 is closed, so on the main page click **My wallet** and repeat steps 4 and 5. Then open http://127.0.0.1:3000/checkin. Connect Phantom, click **Make a test check-in link**. | The address changes to `/checkin?n=...`, and the page shows your address as vault owner and when the link expires. |
| 18 | Click **Sign check-in**, approve in Phantom. Note what Phantom shows as the network fee and who pays it. | Phantom shows no fee for you (or a fee paid by another account). Then "Checked in. The timer starts over from now." Your SOL balance is unchanged. |
| 19 | Reload the page. | "This check-in link was already used." |

If step 18 says "Refused: accounts must be exactly..." or "only the heartbeat instruction",
Phantom changed the transaction (for example by adding a compute-budget instruction). Copy that
message word for word; it decides whether the relay can stay this strict. If it says "the
check-in would fail on-chain", either the relay fee payer is not funded yet (the terminal says
"Relay fee payer funded" once it is) or the vault is not active (redo steps 4 and 5).

When you are done, Ctrl-C the terminal. To throw the relay key away, delete `app/.phantom-check/`.

## Things to note while testing

- Any Phantom warning text (for example "This transaction could not be simulated" or a
  malicious-site warning). Copy it word for word.
- Whether Phantom's popup ever says mainnet. It must say devnet.
- Whether any step needed a second click or a page reload.

## Result

- Date, tester:
- App URL used (http://127.0.0.1:3000 with `npm run phantom-check`, and the commit):
- Phantom version:
- Steps passed:
- Steps failed or skipped, with the exact message:
