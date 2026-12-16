# Heirloom demo video: script and shot list

Length: 2:20 (140 s; the brief allows 2:00 to 3:00). Nineteen clips in `clips/`, in this order, each already cut to its slot.
Written to be understood with the sound off: every point the voiceover makes is also on screen, in the footage or in the caption.

What the footage is:

- Shots 03 to 12 and 14 come from one continuous take on the live app (https://heirloom-nine-gray.vercel.app) against the
  deployed devnet program `2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv`. The four roles are throwaway devnet wallets made
  for this video and loaded the way the app stores its own demo wallets; every action is a real devnet transaction.
- Shot 10 is the demo timer (90 s interval plus 30 s grace, about two minutes) sped up 14.6x. The caption says so.
  Other app shots run between 0.95x and 2.6x to fit their slots; `clips.json` lists every speed.
- Shots 07 and 13 are Solana Explorer pages of the same transactions. Shot 17 is the public repo on GitHub.
- Shots 01, 02, 15, 16, 18 and 19 are title cards made in HTML (`cards/`). Shot 15 is `architecture.svg`.
- Claude's explanations in the review cards are real answers from the live app (model `claude-sonnet-5-5`), unedited. They
  are longer than a viewer can read at this pace; the caption carries the point.
- The coral ring is a pointer marker added by the recorder, so viewers can follow the clicks.

Voiceover pace: about 2.5 words a second. Each line fits its slot.

| # | Time | Clip | On screen | Caption (burn in) | Voiceover |
|---|---|---|---|---|---|
| 1 | 0:00.0 to 0:08.0 | `01-problem.mp4` | Title card: "Crypto dies with its owner." A wallet ledger: 4.20 SOL, private key with the owner (struck out), heirs: no key | Crypto dies with its owner. The heirs have no key. | When someone dies holding crypto, the coins stay behind one private key. Their family has no way in. |
| 2 | 0:08.0 to 0:15.0 | `02-idea.mp4` | Title card: Heirloom, a dead-man's switch for SOL, in three steps: lock and name heirs, check in, stop and heirs claim | Heirloom: check in now and then, or your heirs can claim. A Solana program enforces it. | Heirloom is a dead-man's switch on Solana. Check in now and then, or your heirs can claim. |
| 3 | 0:15.0 to 0:20.0 | `03-live-app.mp4` | The live app on devnet as the Owner: no vault yet, the four demo roles in the top bar | The live app on Solana devnet. Throwaway test wallets play each role. | The live app on devnet, with a test wallet per role. |
| 4 | 0:20.0 to 0:26.0 | `04-name-heirs.mp4` | Set-up form: Heir A 60%, Heir B 40%, check in every 90 seconds (demo), 30 s grace, guardian, 0.2 SOL | The owner names two heirs, 60% and 40%, and a 90-second demo timer. | The owner names two heirs, sixty and forty percent, and a short demo timer. |
| 5 | 0:26.0 to 0:36.0 | `05-simulate-explain-sign.mp4` | Review card: simulation "would succeed" with compute units, Claude's plain-words explanation, then Sign and create vault | Every transaction is simulated, then Claude explains it. Only the owner's signature sends it. | Before anything is signed, it is simulated and Claude explains it in plain words. Then the owner signs. |
| 6 | 0:36.0 to 0:41.0 | `06-vault-sealed.mp4` | The deed: Sealed, countdown running, the heirs ledger and 0.2 SOL in the vault | Vault created. 0.2 test SOL locked. The countdown runs. | The vault is live, and the countdown starts. |
| 7 | 0:41.0 to 0:47.0 | `07-explorer-create.mp4` | Solana Explorer: the create transaction, Success, Heirloom program logs | The same transaction on Solana Explorer (devnet). | Here is that transaction on Solana Explorer. |
| 8 | 0:47.0 to 0:56.0 | `08-checkin-chat.mp4` | Check-in panel: Claude's nudge, the owner replies "All good, just a busy week.", Claude answers | Claude nudges the owner to check in. It has no keys and cannot reset the timer. | Claude nudges the owner to check in, but it has no keys. It can't reset the timer itself. |
| 9 | 0:56.0 to 1:04.0 | `09-checkin-signed.mp4` | Review of the check-in (Moves funds: no), Sign check-in, the countdown jumps back up | The owner signs a check-in. The timer starts over. | One signature from the owner, and the timer starts over. |
| 10 | 1:04.0 to 1:12.0 | `10-timer-runs-out.mp4` | The countdown runs to zero, the status turns to Check-in overdue (grace), then Unlocked for heirs | The owner goes quiet. Check-in missed, grace period over: unlocked. (Two minutes, sped up about 15x.) | Now the owner goes quiet. The check-in is missed, the grace period runs out, and the vault unlocks. |
| 11 | 1:12.0 to 1:21.0 | `11-heir-a-claims.mp4` | Role switch to Heir A: Your share is ready, review with simulation and Claude, Sign and claim; the deed stamps Claiming | Heir A claims 60%. The first claim freezes the pot, so every share uses the same balance. | Heir A claims sixty percent. The first claim freezes the balance, so every share is computed the same way. |
| 12 | 1:21.0 to 1:29.0 | `12-heir-b-settles.mp4` | Role switch to Heir B: review, Sign and claim; the deed stamps Settled, both heirs Claimed: yes | Heir B claims last. The vault settles. | Heir B claims the rest, and the vault settles. |
| 13 | 1:29.0 to 1:34.0 | `13-explorer-last-claim.mp4` | Solana Explorer: Heir B's claim transaction, balance changes | Heir B's claim on Solana Explorer. | Every payout is on chain. |
| 14 | 1:34.0 to 1:42.0 | `14-owner-closes.mp4` | Back to the Owner: Close the settled vault card, review with simulation and Claude, Sign and close; the deed returns to No vault yet | The owner closes the settled vault. Its rent deposit goes back to the owner. | Finally the owner closes the settled vault, and its rent deposit comes back. |
| 15 | 1:42.0 to 1:51.0 | `15-architecture.mp4` | Architecture diagram: browser (simulate, Claude explains, you sign), server routes with no keys, the Heirloom program and vault PDA on devnet, the vault life | An Anchor program on devnet. A Next.js app with a generated client. Claude has no keys. | Under the hood: an Anchor program, a Next.js app with a generated client, and Claude with no keys and no signing power. |
| 16 | 1:51.0 to 2:00.0 | `16-how-checked.mp4` | Card: 39 tests, 340,000 fuzz cases, verified build hash, review result: no Critical, High or Medium findings (AI-assisted internal review and an independent AI audit, not a paid human audit) | 39 tests. 340,000 fuzz cases. AI-assisted review and an independent AI audit: no Critical, High or Medium. Not a human audit. | Thirty-nine tests, long fuzzing, and two AI reviews with nothing critical, high or medium. Not a paid human audit. |
| 17 | 2:00.0 to 2:06.0 | `17-verified-build.mp4` | The public repo on GitHub: SECURITY_REVIEW.md deployment facts, the three equal hashes highlighted, then the findings table, all Fixed or documented | The devnet program hash equals a reproducible build of the public commit. | Anyone can check that devnet runs the public code. |
| 18 | 2:06.0 to 2:13.0 | `18-honest-scope.mp4` | Card: Devnet only, on purpose. Test SOL only, mainnet waits for a paid human audit; AI-assisted review; demo timer; not a legal will | Devnet only. Mainnet waits for a paid human audit. | It runs on devnet only. Mainnet waits for a paid human audit. |
| 19 | 2:13.0 to 2:20.0 | `19-end.mp4` | End card: Heirloom, app and repo addresses, program id, credit to the MLH x Solana microgrant | heirloom-nine-gray.vercel.app  |  github.com/seunghyeon1004/heirloom  |  Built under an MLH x Solana microgrant | Try it on devnet. Built under an MLH and Solana microgrant. Thank you. |

## Devnet transactions in the film

| Shot | What | Signature |
|---|---|---|
| 05 to 07 | initialize + deposit 0.2 SOL (create the vault) | `4EWctEyd3u3sKzjqUdjHhW4GiGCaKAZLACB5KvVixKs1EmNTYEMRcXFdC4hJLyuMPcTAGgC5siwE6rFPKdZBLiMa` |
| 09 | heartbeat (check-in) | `Wa24DSp11yk8iDdAefobhnytET75y4dCUDJg5xveN3jqDMSysJ6qC7TeSjwXiQP3KA1PmhDQg7NUHXbygnJgUvy` |
| 11 | claim, Heir A, 60% (first claim, pot frozen) | `4Gxuk3bE11FfuPaFZ2LEYsAcQSAzeiePvSo6EoWUzt88CR5W9p8zAJfoEsRiGBHSq65hi8mWAhQxRT1JiFM6XSqc` |
| 12, 13 | claim, Heir B, 40% (last claim, settles) | `5coUKjmVU1w9WTayxdgvbvi6eDjBWyRGF9Nr3p52dg4wuXPy5PdK6t2JCWBCcFM6x5UTc9pUn86vsWbqoejtXwA1` |
| 14 | close_settled from the app's owner panel (rent back to the owner) | `2CTVKeA87yVhvRHj2LYLFMW9rdPhpTJq9eSjdSTQsoP4Zt2zLTjhhpTMvQ9sqs5n9esLA61rWSjfJKZjkLtdnpqW` |

Vault PDA `6iooXGZbpj14jzQYkh7gAA9AQrFyFGDnFd1ETayY4Hha`, owner `Cm939XmAn6AaszeKBxm9iRHgg7jtZsg3NMin9Jx3zdnh` (throwaway, devnet).
All five are on Explorer with `?cluster=devnet`.

## Honesty notes for captions and description

- Devnet only, test SOL. Mainnet is deferred until a paid human audit; shot 18 says so.
- Shot 16 states no score. It says what `docs/SECURITY_REVIEW.md` records: an AI-assisted internal review and an independent
  AI audit found no Critical, High or Medium issues; one Low and the Info items were fixed or documented. It is not a paid
  human audit, and the caption says so in the same line.
- The close in shot 14 uses the app's "Close the settled vault" card (commit 3d2a004, deployed 2026-12-16), which calls the
  program's existing `close_settled` instruction. No program change.
- The 90-second timer is a demo setting (`MIN_INTERVAL_SECS = 60` in the program); a real vault uses days or months.

