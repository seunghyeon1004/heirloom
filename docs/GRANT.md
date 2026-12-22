# Heirloom | MLH x Solana microgrant

## What we promised

Heirloom lets an owner lock assets for heirs and restart a timer by checking in. We promised real wallet support, a USDC vault, an e-mail check-in relay and security hardening. On 2026-12-11 we told MLH by e-mail that the scope was **devnet only**. Mainnet is deferred until a paid human audit.

## What we delivered

Test counts below are definitions in the linked files.

| Work | Evidence |
| --- | --- |
| Real wallets | [Wallet Standard connection](../app/src/lib/wallet.ts) and [5 browser tests](../app/tests/wallet.e2e.mts). In the [2026-12-21 live run](WALLET_TEST.md#result), Phantom 26.48.0 signed creation with a deposit, SOL withdrawal, USDC deposits and withdrawal, and closure. Both demo heirs claimed SOL and USDC. A USDC deposit reset the timer. A [second run on 2026-12-22](WALLET_TEST.md#second-run-2026-12-22-the-steps-the-first-run-skipped) added a check-in on its own, the sealed handoff guide, and Phantom as heir and guardian. Not run: the relay. |
| USDC vault | The [program](../programs/heirloom/src/instructions/tokens.rs) accepts devnet USDC alongside SOL. The [devnet scenario](../app/scripts/devnet-usdc-scenario.mts) covered deposit, withdrawal, heir claims and closure. See [35 token tests](../programs/heirloom/tests/token.rs) and [5 app tests](../app/tests/usdc.surfpool.test.mts). |
| E-mail check-in relay | The owner signs a single heartbeat. The [relay](../app/src/lib/relay/service.ts) [checks the transaction](../app/src/lib/relay/validate.ts) and pays the fee. [24 tests](../app/tests/relay.test.mts) cover signing, sponsorship, replay and abuse. |
| Security hardening | Each asset now gets a full claim window starting with its own first claim. The [review](SECURITY_REVIEW.md) records the fixes and regression tests. See [40 vault tests](../programs/heirloom/tests/vault.rs), [2 tests for random instruction sequences and share totals](../programs/heirloom/tests/fuzz.rs) and [3 app flow tests](../app/tests/flow.surfpool.test.mts). |

The [deployment record](SECURITY_REVIEW.md#deployment-facts) and [README](../README.md) identify the 2026-12-21 devnet upgrade from `e9bdee6`.

- Program [`2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv`](https://explorer.solana.com/address/2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv?cluster=devnet)
- Upgrade [`547fnQBty1BYbLVbKkrojSFVuhQ3eZkZW6CkCgJFEdH8vXdcLrdzZLbhrWsmk3CaFoV4fnTvRfnCzzJ4QnFzpdCJ`](https://explorer.solana.com/tx/547fnQBty1BYbLVbKkrojSFVuhQ3eZkZW6CkCgJFEdH8vXdcLrdzZLbhrWsmk3CaFoV4fnTvRfnCzzJ4QnFzpdCJ?cluster=devnet)
- Verified build and on-chain hash `e63e1a35f7cd559b8748a4b16d1e6ff4dde881c93b53b00d26f997dcb2678f34`

## What is not done

**The relay is off on the live app.** Real e-mail delivery, scheduled reminders and e-mail enrolment are not built. The [local demo](RELAY.md#local-reminder-demo) uses a mock mailbox. All security review was AI-assisted: an internal review plus a second, separate AI audit of the earlier SOL-only program, and internal AI-assisted review only for the USDC code. No human auditor has looked at either. There has been no paid human audit or mainnet launch.

## Deliverables

[Repository](https://github.com/seunghyeon1004/heirloom) | [Live app](https://heirloom-nine-gray.vercel.app) | [Video](https://youtu.be/4Hv6fS21bJA) | [DEV post](https://dev.to/seunghyeon1004/heirloom-building-a-dead-mans-switch-for-sol-and-the-three-bugs-review-found-47mp) | [LinkedIn](https://www.linkedin.com/feed/update/urn:li:activity:7538793528617766912/) | [X](https://x.com/baegseungh7061/status/2133027467992743981)
