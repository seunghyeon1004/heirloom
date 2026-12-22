# Daybreak | Lead runbook

Run outside the restricted sandbox, from the repository root. Use Node 24, npm, ffmpeg with libx264 and ffprobe on PATH. Only the recorder launches a browser. It uses Playwright's headless bundled Chromium with a 1920x1080 page viewport and recordVideo. The cover is a page PNG. Keep raw/ private and local, including the throwaway wallet files. No app credentials or external wallet setup are needed.

## 1. Install and preflight

```sh
npm ci --prefix video-kit --ignore-scripts --no-audit --no-fund
(cd video-kit && npx playwright install chromium)
node video-kit/check.mjs
ffmpeg -hide_banner -encoders | grep libx264
ffprobe -version
```

Expect the pinned dependencies and matching browser binaries, the static checks for both 154-second timelines, a libx264 encoder line and an ffprobe version. Do not point Playwright at a system browser. If browser launch or ffmpeg is sandbox-blocked, stop and retain the exact error.

## 2. Record independent takes

```sh
node video-kit/record.mjs card-problem
node video-kit/record.mjs card-idea
node video-kit/record.mjs card-checked
node video-kit/record.mjs card-scope
node video-kit/record.mjs card-end
node video-kit/record.mjs cover
node video-kit/record.mjs explorer
node video-kit/record.mjs usdc
```

- Each card prints a loaded mark and an OK line. The cover prints OK cover cover.png. Check the new PNG now, including the sun, wave lines and all three typefaces across the set. The old cards/cover-shot.png is unused.
- Explorer reads the upgrade URL from docs/GRANT.md. Expect explorer-success, an upgrade mark and OK explorer. It needs no lifecycle signatures. Check the transaction against the [deployment record](../docs/SECURITY_REVIEW.md#deployment-facts).
- The usdc take contains the entire wallet story so every shot refers to the same vault. It prints the public Owner address as soon as the live header loads. Use [Circle's faucet](https://faucet.circle.com) yourself, in a separate browser, with **USDC on Solana Devnet** and that exact address. Send at least 4 test USDC once. The recorder never opens the faucet. The owner address prints again at circle-wait. The owner sheet only exists after creation. Its on-chain reading is checked every five seconds for up to ten minutes. The first transfer can arrive during setup. The app can accept a deposit after the timer expires if claims have not begun.
- Expect four Add test SOL funding confirmations on a fresh run, then create, deposit, checkin, sun, due, gold, copy, linked, solA, tokenA, tokenB, solB and close. Look for public signatures and OK usdc. Wait for normal exit so Chromium can finalize the WebM. Keep this process running through the countdown. Avoid concurrent recorders.
- If Circle cannot be used, substitute the command below for the last line. Use an unfunded USDC owner. If a timed-out run has no USDC and no deposit, the same command resumes it. Do not use this mode with a transfer in flight. Expect empty.owner, empty.heir and second in place of the deposit and token claims. The cutter selects the matching script automatically. Document that Circle required a human and no USDC changed hands.

```sh
node video-kit/record.mjs usdc --skip-usdc
```

## 3. Cut and check

```sh
node video-kit/cut.mjs
node video-kit/verify.mjs
node video-kit/verify.mjs --frames
```

The cutter reads raw/daybreak/*.marks.json, *.sigs.json and the corresponding completion journals. Each range in plan.json gives a start mark and screen seconds, plus an end mark only for the two retimed ranges. An optional fourth array supplies the zero-balance version. Different starts within one shot remove network waits. The cutter stages silent files, probes them and archives the old clips under raw/daybreak/edit-*/previous. It regenerates clips.json, README.md, SCRIPT.md, captions.srt and voiceover.txt. No manual time or signature edits.

Both verification commands run ffprobe with decoded frame counts for every clip. Expect 21 lines of 1920x1080 h264 30 fps silent and a total of **4620 frames, 154 seconds**. The last command also writes 21 PNGs to video-kit/raw/frames/ using the middle frame by index. Resolve any failed check before handoff. The command below illustrates an individual probe.

```sh
ffprobe -v error -count_frames -show_entries stream=codec_name,width,height,r_frame_rate,avg_frame_rate,nb_read_frames:format=duration -of json video-kit/clips/08-sunset.mp4
```

Expect one H.264 video stream at 1920x1080, both rates 30/1, 270 frames and 9 seconds.

## 4. Look at every PNG and play through the cuts

Use SCRIPT.md for the shot-by-shot reference. Check for blank frames, clipping, unexpected scrolling, missing fonts, an error toast or RPC message, address mismatch and obscured controls. Check both caption lines against the page. Specifically inspect the following.

- 01 to 05 show the question, title, two shares, successful simulation with a real explanation and cobalt clock.
- 06 and 07 show the deposit and signed heartbeat. Watch the ends too, including the balance update and timer reset. In zero mode look for the actual empty sheet on 06.
- Play 08 through 10 continuously. The sun descends, the ground darkens, then the 60/40 bands appear on gold. Confirm the measured speeds in the captions.
- 11 must show both the owner's copy action and the resulting link notice as Heir A. Scrub both sides of the midpoint cut.
- 12 to 17 cover each payout, both claimed rows, blue settlement and the in-app return to the empty vault. Check the alternate 13 and 14 against the zero-balance script when relevant.
- 18 to 21 show the successful upgrade, evidence, limits and credits. Compare every visible transaction link with SCRIPT.md. Review the cover separately.

## Retakes and recovery

For a single card, for example, run the following. Substitute explorer or the other card name as needed. For cover, rerun only its recording command and inspect the PNG.

```sh
node video-kit/record.mjs card-checked
node video-kit/cut.mjs
node video-kit/verify.mjs --frames
```

A failure with an open page prints the step and locator and saves video-kit/raw/fail-TAKE-STEP.png. Browser launch failures have no page to save. A handled lifecycle failure preserves completed marks and referenced WebMs. Check the public journal and rerun the same command with the same funding mode. The journal command only reads local recording progress.

```sh
node video-kit/devnet.mts
node video-kit/record.mjs usdc
```

Before completion this resumes on the same wallets. A failed countdown can require a new signed check-in. An unresolved send stops automatic replay. Check the public owner and activity on devnet before abandoning that run. A hard kill can leave an unfinalized WebM. If a necessary moment is gone, the file is missing, or a completed lifecycle needs a retake, start a new lifecycle. A completed take also starts fresh on the next invocation. A fresh run needs a new Circle transfer and leaves earlier disposable wallets untouched. The app limits faucet requests per IP and per address. If rate limited, wait for the service to recover.

```sh
node video-kit/record.mjs usdc --fresh
node video-kit/cut.mjs
node video-kit/verify.mjs --frames
```

Repeat the visual checks for every affected shot. Only use the final, probed manifest. The planning command `node video-kit/cut.mjs --plan` replaces the editorial files with an unmeasured preview and is unnecessary during production.
