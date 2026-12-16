# Heirloom demo video kit: request sheet for the video editor

Please make one English video from these materials. Heirloom is a Solana inheritance vault built under an
MLH x Solana microgrant; the video is a grant deliverable.

## The brief

- **Length:** 2:20 target; anything from **2:00 to 3:00** is fine. The clips already add up to 2:20.
- **Frame:** 1920x1080, 30 fps, H.264 mp4.
- **Order:** play the clips in `clips/` in file-name order (01, 02, ... 14a, 14b, ... 19). Each is already cut to its slot,
  so no trimming is needed. Hard cuts, or crossfades of up to 0.3 s; keep the total between 2:00 and 3:00.
- **Captions:** burn in `captions.srt` (one caption per shot, already timed). Large and plain: white text on a dark
  translucent band at the bottom, about 44 px, at most two lines. The video must make sense with the sound off.
- **Voiceover:** calm, clear English text-to-speech from `voiceover.txt`, one line per shot, starting at the time shown.
  Unhurried. If a line runs long, shorten the spoken line and let the caption carry it; do not speed up the footage further.
- **Music:** quiet background music under the voice (around -28 LUFS under a -16 LUFS voice), our own or CC0 only, nothing
  copyrighted. Light effects at most: one soft click when a transaction is signed (shots 05, 09, 11, 12) and nothing else.
- **Original audio:** the clips are silent. Do not add or boost any original audio.
- **Footage:** every app and Explorer shot is real page capture of the live devnet app and Solana Explorer. No AI-generated
  footage. A gentle push-in is fine on shots 05, 11 and 15; no zoom that hides what the page shows.
- **Speed-ups:** shot 10 is the two-minute demo timer sped up 14.7x (the program's minimum interval is a demo value); its
  caption says so. Do not remove that note.
- **Text rules:** no middle dot character anywhere in titles, captions or the description. Credit MLH and Solana as in the
  end card; no other third-party logos beyond what the pages show.
- **Before publishing:** the owner watches and listens to the whole cut first.

## Status of this cut

Read "Known issue in this cut" at the end of `SCRIPT.md` first: the live app's Claude calls returned an API key error
during the take, so five app shots show that error text. Retake after the key is fixed (commands below) before the final edit.

## What is in this folder

| File | What it is |
|---|---|
| `SCRIPT.md` | Shot list with timecodes, on-screen content, captions and voiceover per shot, the devnet signatures shown, honesty notes. |
| `clips/*.mp4` | Twenty page-only clips, 1920x1080, 30 fps, silent, in script order. `clips.json` lists each clip's source take, in and out points and speed. |
| `captions.srt` | Burn-in captions, timed to the clips laid end to end. |
| `voiceover.txt` | Voiceover lines with start times. |
| `architecture.svg` | Architecture diagram (shot 15). |
| `cover.png` | 16:9 cover image, 1920x1080. |
| `record.mjs`, `cut.mjs`, `plan.json`, `text.json`, `gen_text.py`, `cards/`, `devnet.mts` | How the clips were made: Playwright `recordVideo` (bundled Chromium, headless, page only: no desktop, no terminal, no wallet popups), then ffmpeg cuts from named marks. |

## Clips

| # | Clip | Seconds | Source | Speed |
|---|---|---|---|---|
| 1 | `01-problem.mp4` | 8.00 | card-problem | 1x |
| 2 | `02-idea.mp4` | 7.00 | card-idea | 1x |
| 3 | `03-live-app.mp4` | 5.00 | flow | 1.77x |
| 4 | `04-name-heirs.mp4` | 6.00 | flow | 0.95x |
| 5 | `05-simulate-explain-sign.mp4` | 9.97 | flow | 0.82x |
| 6 | `06-vault-sealed.mp4` | 5.00 | flow | 1x |
| 7 | `07-explorer-create.mp4` | 6.00 | explorer | 1.67x |
| 8 | `08-checkin-chat.mp4` | 9.00 | flow | 1.11x |
| 9 | `09-checkin-signed.mp4` | 8.00 | flow | 1.89x |
| 10 | `10-timer-runs-out.mp4` | 8.00 | flow | 14.69x |
| 11 | `11-heir-a-claims.mp4` | 9.00 | flow | 1.82x |
| 12 | `12-heir-b-settles.mp4` | 8.00 | flow | 2.11x |
| 13 | `13-explorer-last-claim.mp4` | 5.00 | explorer | 1.9x |
| 14 | `14a-owner-sees-settled.mp4` | 3.00 | flow | 2.17x |
| 15 | `14b-explorer-close.mp4` | 5.00 | explorer | 1.9x |
| 16 | `15-architecture.mp4` | 9.00 | card-architecture | 1x |
| 17 | `16-how-checked.mp4` | 9.00 | card-checked | 1x |
| 18 | `17-verified-build.mp4` | 6.00 | docs | 2.01x |
| 19 | `18-honest-scope.mp4` | 7.00 | card-scope | 1x |
| 20 | `19-end.mp4` | 7.00 | card-end | 1x |

Total: 140 seconds.

## Retaking

```
cd video-kit && npm install            # Playwright only, for the recorder
cd ../app && npx tsx ../video-kit/devnet.mts status   # demo wallets, balances, vault state (public data only)
npx tsx ../video-kit/devnet.mts prep                  # the owner gives each heir 0.01 SOL for claim fees
cd .. && node video-kit/record.mjs flow               # about 4 minutes, real devnet transactions
node video-kit/record.mjs explorer
node video-kit/record.mjs docs; node video-kit/record.mjs cards
cd app && npx tsx ../video-kit/devnet.mts close       # only if the app has no close button: frees the vault PDA
cd .. && node video-kit/cut.mjs
```

The demo wallets are throwaway devnet keypairs in `raw/personas.json` (gitignored, never printed, never shown on screen).
The flow take hands them to the app through `localStorage`, the same place the app keeps its own demo wallets. Raw takes go
to `raw/` (not committed). In and out points in `plan.json` are named marks from `raw/<take>.marks.json`, so a retake re-cuts
without editing numbers; `text.json` holds the on-screen notes, captions and voiceover, and `gen_text.py` regenerates
`captions.srt`, `voiceover.txt` and the SCRIPT table from it.
