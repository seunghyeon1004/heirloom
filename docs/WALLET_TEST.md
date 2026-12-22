# Real wallet test: Phantom on devnet (about 10 minutes)

The automated test (`app/tests/wallet.e2e.mts`, `npm run test:wallet`) drives the app with a
Wallet Standard test wallet in Playwright's bundled Chromium. This checklist is the human half:
the same path with a real Phantom extension on devnet, to catch what a test wallet cannot
(Phantom's own popups, its simulation warnings, its network setting).

Record the result at the bottom and commit it.

## Which app to open

Use the live app, https://heirloom-nine-gray.vercel.app, for every step below; you do not need
to install or run anything except Phantom. Since 2026-12-21 it has the wallet fixes and the
devnet program has USDC. The e-mail check-in relay is switched off there, so skip the relay
steps unless you run the local fallback.

Local fallback, needed only for the relay steps (needs a terminal and Node):

```
cd app && npm install && npm run phantom-check
```

It starts the app on http://127.0.0.1:3000 against devnet and switches on the
e-mail check-in relay for local testing. On the first run it makes a throwaway relay fee-payer
key in `app/.phantom-check/` (gitignored; the secret is never printed) and prints only that
key's public address and balance. Fund that address once with 0.1 devnet SOL at
https://faucet.solana.com (choose Devnet); the script says when the funds arrive. Leave the
terminal open during the test; Ctrl-C stops the app. To throw the relay key away afterwards,
delete `app/.phantom-check/`. "Add test SOL" works locally only if `app/.env.local` has
`FAUCET_SECRET_KEY`; otherwise use the faucet links below.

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
4. Get devnet USDC into the same Phantom address: https://faucet.circle.com, choose **USDC**
   and **Solana Devnet**, paste the address. Phantom shows it under the token list (in
   Testnet Mode). 5 USDC is enough.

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
| U1 | Scroll to the **USDC** sheet. | "In your wallet" shows the USDC from the Circle faucet. If the sheet says "USDC arrives with the next program upgrade", the link is running against today's program: note it and skip every U row. |
| U2 | Set **Amount in USDC** to `4`, click **Deposit USDC**, then **Sign USDC deposit**, approve in Phantom. | Phantom shows 4 USDC leaving, on devnet. Toast "Done". "In the vault" reads 4 USDC. |
| U3 | Set the amount to `1`, click **Withdraw USDC**, then **Sign USDC withdrawal**, approve. | Toast "Done". "In the vault" reads 3 USDC, "In your wallet" goes up by 1. |
| 8 | In **Check-in**, click **Sign check-in**, then **Sign check-in** in the review card, approve. | Toast "Checked in". The countdown restarts from about 2:00. |
| 9 | (Needs the Claude key.) In **Handoff guide**, type a sentence, click **Draft guide with Claude**, then **Seal hash on-chain**, then **Sign and seal guide**, approve. | Toast "Guide sealed". "Handoff guide hash" shows a hex value. Skip this row if Claude is not configured, and note it. |

## Heirs claim, the wallet closes (3 minutes)

| # | Do this | You should see |
|---|---------|----------------|
| 10 | Wait until the countdown reaches zero (about 2 minutes after the last owner action). | Status "Unlocked for heirs". |
| 11 | Click **Heir A**, then **My wallet's vault**. Click **Review claim with Claude**, then **Sign and claim**. | No Phantom popup (the demo key signs). Toast "Share claimed". |
| U4 | Still as **Heir A**: the sheet below says "Your USDC share is ready, You can claim 1.8 USDC, your 60% share". Click **Review USDC claim with Claude**, then **Sign and claim USDC**. | No Phantom popup (the demo key signs and pays). Toast "USDC claimed". The sheet says "You have claimed your USDC". |
| 12 | Same for **Heir B**: the SOL claim, then the USDC claim (1.2 USDC, "everything left, as the last heir to claim"). | Status "Closed" and a "Settled" seal. |
| 13 | Click **My wallet**. Click **Review close with Claude**. The review card's Program row says "close_token_vault, then close_settled". Click **Sign and close**, approve in Phantom. | Toast "Vault closed". The deed says "No vault yet". Phantom's balance goes up by the rent deposit (about 0.0035 SOL) plus the two USDC accounts' rent. |

## Optional: the wallet as heir and guardian (3 minutes)

| # | Do this | You should see |
|---|---------|----------------|
| 14 | Click **Owner** (the demo Owner). In the setup form click **Name my wallet as heir 2**, and set **Guardian** to "My wallet". Create the vault with 0.02 SOL. | Toast "Vault created". The deed lists "My wallet" as an heir and as guardian. |
| 15 | Click **My wallet**, then **Demo Owner's vault**. In **Guardian**, set 5 minutes (a pause counts from signing, so it must be longer than the time left to change anything), **Review pause with Claude**, **Sign pause**, approve in Phantom. | Toast "Unlock delayed". "1 of 3 pauses used". |
| 16 | Wait for the pause to end (about 5 minutes), then **Review claim with Claude**, **Sign and claim**, approve. | Toast "Share claimed". Phantom receives 40% of the vault. |

## E-mail check-in: Phantom co-signs, Heirloom pays the fee (3 minutes)

This checks that Phantom signs a transaction whose fee payer is someone else and returns it
unchanged. The relay refuses any transaction the wallet changed (see `docs/RELAY.md`). The
preview link will say if this part is switched on; if `/checkin` says "The email check-in relay
is not configured on this server", skip this section and note that in the result.

| # | Do this | You should see |
|---|---------|----------------|
| 17 | Your Phantom wallet needs an active vault: the one from step 13 is closed, so on the main page click **My wallet** and repeat steps 4 and 5. Then go to the preview link plus `/checkin`. Connect Phantom, click **Make a test check-in link**. | The address changes to `/checkin?n=...`, and the page shows your address as vault owner and when the link expires. |
| 18 | Click **Sign check-in**, approve in Phantom. Note what Phantom shows as the network fee and who pays it. | Phantom shows no fee for you (or a fee paid by another account). Then "Checked in. The timer starts over from now." Your SOL balance is unchanged. |
| 19 | Reload the page. | "This check-in link was already used." |

If step 17 or 18 says "This check-in link is not valid" right after making the link, wait a few
seconds and make a new one: on a preview the links live in one server instance's memory, and a
request can land on another instance. If step 18 says "Refused: accounts must be exactly..." or
"only the heartbeat instruction", Phantom changed the transaction (for example by adding a
compute-budget instruction). Copy that message word for word; it decides whether the relay can
stay this strict.

Setup for whoever makes the preview (not the tester): in the preview environment only, set
`RELAY_FEE_PAYER_SECRET_KEY` to a throwaway devnet key (JSON byte array) funded with about
0.05 devnet SOL, and `RELAY_DEV_LINKS=1`. The test-link button is refused on production
whatever the env says. Locally the same two variables go before `npm run dev`.

## Things to note while testing

- Any Phantom warning text (for example "This transaction could not be simulated" or a
  malicious-site warning). Copy it word for word.
- Whether Phantom's popup ever says mainnet. It must say devnet.
- Whether any step needed a second click or a page reload.
- For the U rows: what Phantom shows for the USDC transfers (token name, amount, any warning).

## Result

- Date, tester: 2026-12-21, the project owner, with a fresh Phantom test wallet
  (`5CcxFh5mWDeS6bfhrNMfewdzX65nzFEE8C4sYw6dPRfm`) on devnet.
- App URL used: https://heirloom-nine-gray.vercel.app (live). The run started on the build of merge
  `e9bdee6` and ended on `36003a6`; the two RPC fixes below were deployed during it.
- Phantom version: 26.48.0.
- Steps passed, each confirmed from the program's devnet transactions: create vault with a first
  deposit (5), SOL withdrawal (7), USDC deposit and withdrawal (U2, U3; 10 USDC each way, then a
  second 10 USDC deposit), Heir A and Heir B SOL claims (11, 12), both USDC claims (U4, 12; 6 and
  4 USDC), and the close (13): `close_token_vault` and `close_settled` in one transaction,
  `5uvp2zYfr2nTrN6GTWHJXgsVqiUPwrvRf1Fmtwhhht5DttYQJ4ZCxsD3ynNqhGTbAjgNJU5VUGNrZQupMfqWoZcQ`.
- Not done in this run: the handoff guide (9), the wallet as heir and guardian (14 to 16), and the
  e-mail check-in (17 to 19; the relay is off on the live app). A separate check-in (8) was not
  signed; the USDC deposit restarted the timer instead.
- Phantom's popups showed devnet (tester's report). No Phantom warning was reported; the exact
  popup text was not written down.
- Problems found:
  1. The public devnet endpoint answered HTTP 429 to the tester's connection, so reviews showed
     "would fail: Solana error #8100002" and one signed deposit was never sent. The vault timer
     ran out while this was happening; the next owner transaction locked it again. Fixed during
     the run: the app repeats refused requests, then sends them through its own `/api/rpc`
     route, which tries two other keyless devnet endpoints when the public one refuses the
     server as well (commits `f89d6cc`, `3bf9483`, `36003a6`).
  2. A heir with no SOL cannot pay the claim fee: the review said "InvalidAccountForFee". Fixed
     after the run: the claim sheets now say so and point to "Add test SOL".
  3. The owner's close step only appears once both heirs have claimed their SOL, and nothing said
     so. Fixed after the run: while heirs are claiming, the owner's panel says when the close
     section will appear.

## Second run, 2026-12-22: the steps the first run skipped

- Tester and wallet as above; live app on the Daybreak build (`6fd0ade`); devnet. The tester
  approved every Phantom popup by hand; an assistant drove the page.
- Passed, each transaction finalized on devnet:
  - Vault created with 0.05 SOL from Phantom (5):
    `287AwFRMoFPLAZYjCMmxEMWHeqQC4rCE7A4REFC3m8u6vzD4fAGqBGhR4xYEYH8CVcEPryZ4RzAbRWbDj6BA6Jk8`
  - A check-in on its own (8), countdown 1:41 back to 1:59:
    `3xJLQBciQV7nebHMwGiFQcpA4Dcjq13S8xzasMFNZjee1baJJCqhpRiJJVqKynDLhD7k8DfpbnSFB9zBwNJzLfB8`
  - Handoff guide drafted and its hash sealed (9):
    `57D91GWpL8xw36X3WNAxZV2TsYbU1KkjLULhhhahhbxCahUXRTL6kjFtzk5NGHABE6Bz4tsXL8KvCEBfuVgSk6HD`
  - Demo Owner's vault with Phantom as heir 2 and guardian, 0.02 SOL (14):
    `2BytrDwGnuxkWQeGWkczLVRaGHptEk2Sf29RXGju7byzeQA8gAhMwdSLbfHfDoDa5UqS6sWi5cWmnmtPgDcgyby3`
  - Guardian pause of 1 minute signed in Phantom (15), "1 of 3 pauses used":
    `Ctfp2nvLrMtqenjHbuvv3YerMjP4ikVRqCcbF3qFAZAXx9fBEQoj8JhoS4cZgRnm6N25TZhrStzeDBxX3kgRGQi`
  - Phantom claimed its 40% (16), balance up by 0.00792 SOL (0.008 less the fee), on the second try:
    `51bSyzwXoTjEbyrhRrBpGPTNBsrQZkNV5YRvrii8jibRzpKxUPeYPB4UB7jtBDgHoPQANgPo5Q9fPJ2EihxzHh39`
- Still not run: the e-mail check-in (17 to 19; the relay is off on the live app).
- Problems found:
  1. The first claim was refused after signing with "Solana error #-32002" (preflight failure, no
     logs, zero compute units), although the review's simulation had passed; signing again
     worked. The transaction never ran, which is what a node that has not yet seen the
     blockhash answers; the cause was not confirmed beyond that. Fixed after the run: the app
     offers the same signed transaction again up to three times when a preflight is refused
     without running anything.
  2. The 1-minute pause did not move the unlock: the vault opened at the original time. This is
     how the program works, and row 16 above was wrong to expect a later unlock. A pause holds
     the unlock until the signing time plus the pause; it is not added to the unlock time, so a
     pause shorter than the time already left changes nothing and still uses one of the three
     pauses. Fixed after the run: the guardian panel says so before signing, and the review
     card has an "Effect" row.
