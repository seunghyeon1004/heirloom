import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

export const kit = fileURLToPath(new URL('.', import.meta.url));
export const raw = path.join(kit, 'raw/daybreak');
export const readJSON = async file => JSON.parse(await readFile(file, 'utf8'));
const plan = await readJSON(path.join(kit, 'plan.json'));
const words = await readJSON(path.join(kit, 'text.json'));
export const sources = [...new Set(plan.map(row => row[1]))];
const number = x => String(x).padStart(2,'0');
const stamp = seconds => new Date(Math.round(seconds * 1000)).toISOString().slice(11,23).replace('.',',');
const time = seconds => stamp(seconds).slice(4,8);
const speedText = x => x == null ? 'measured at cut' : x.toFixed(2).replace(/\.00$/, '') + 'x';
const total = rows => rows.reduce((sum, row) => sum + row.seconds, 0);

export function timeline(skip, media) {
  let frames = 0;
  const rows = plan.map(([name, take, normal, fallback], i) => {
    assert(name.startsWith(number(i+1) + '-'), name);
    const ranges = ((skip && fallback) || normal).map(([start, seconds, end]) => {
      assert(Number.isInteger(seconds * 30) && seconds > 0, name);
      const part = { start, end, seconds, speed: end ? null : 1 };
      if (!media) return part;
      const find = label => {
        const matches = media[take].marks.filter(m => m.label === label);
        assert(matches.length === 1, take + ' needs mark ' + label);
        return matches[0];
      };
      const from = find(start);
      const to = end && find(end);
      assert(!to || from.file === to.file, 'Timer crosses recordings');
      assert(/^[\w-]+\.webm$/.test(from.file) && from.at >= 0, start);
      const out = to ? to.at : from.at + seconds;
      assert(out > from.at && (!end || out - from.at > seconds), start + ' duration');
      return { ...part, file: from.file, in: from.at, out: +out.toFixed(3),
        speed: end ? (out - from.at) / seconds : 1 };
    });
    const seconds = total(ranges);
    const starts = frames / 30;
    frames += Math.round(seconds * 30);
    const speed = ranges[0].speed;
    const [screen, caption, voice] = (skip && words.skip[name]) || words[name];
    assert(voice.split(/\s+/).length <= seconds * 2.3, 'Long narration ' + name);
    assert(!/[·—]/.test(screen + caption + voice), name);
    const cap = caption.replace('{speed} speed', speed ? speedText(speed) + ' speed' : 'in fast motion');
    assert(cap.split('\n').length <= 2 && cap.split('\n').every(s => s.length <= 66), name);
    return { clip: name + '.mp4', take, ranges, speed, starts, seconds, screen, caption: cap, voice };
  });
  assert(total(rows) >= 120 && total(rows) <= 180);
  return rows;
}
export async function output(rows, skip, sigs) {
  const status = (sigs ? 'Cut and probed. Check the frames before handoff.' : 'Plan only. Daybreak media and measured speeds pending.') +
    (skip ? ' Zero USDC version.' : ' Funded USDC version.');
  const runtime = time(total(rows)) + ' (' + total(rows) + ' seconds)';
  const contents = await readFile(path.join(kit, 'README.md'), 'utf8');
  const divider = '<!-- generated -->';
  assert(contents.includes(divider));
  const readme = [contents.split(divider)[0] + divider, '', '**' + status + '**', '',
    runtime + '. Optional signing clicks on ' + (skip ? '04, 07, 12, 15 and 17.' : '04, 06, 07, 12, 13, 14, 15 and 17.'), '',
    '| # | Start | Clip | Seconds | Source | Speed |','|---|---|---|---|---|---|'];
  const script = ['# Heirloom | Daybreak', '', '**' + status + '**', '', runtime + '. Each row is one clip. Use the caption breaks shown below.', '',
    'The sun is the clock. Keep the same frame from the descent through the reveal. Let the gold bands hold before following the link. Return to the same composition for the quiet blue settlement.', '',
    '| # | Time | Clip | Image | Speed | Caption | Voiceover |','|---|---|---|---|---|---|---|'];
  const srt = [], vo = [];
  for (const [i,r] of rows.entries()) {
    const n = number(i+1), t = time(r.starts), end = r.starts + r.seconds;
    readme.push('| ' + [n,t,'`' + r.clip + '`',r.seconds,r.take,speedText(r.speed)].join(' | ') + ' |');
    script.push('| ' + [n,t + ' to ' + time(end),'`' + r.clip + '`',r.screen,speedText(r.speed),r.caption.replace('\n','<br>'),r.voice].join(' | ') + ' |');
    vo.push(t + '  ' + r.clip + '  ' + r.voice);
    srt.push([i+1, stamp(r.starts) + ' --> ' + stamp(end), r.caption].join('\n'));
  }
  script.push('', '## Devnet signatures', '');
  if (sigs) {
    script.push('| Shot or preparation | Transaction | Signature |','|---|---|---|');
    const shots = { create:'04–05', deposit:'06', checkin:'07', solA:'12', tokenA:'13', tokenB:'14', solB:'15–16', close:'17', upgrade:'18' };
    for (const [action,sig] of Object.entries(sigs)) {
      script.push('| ' + (shots[action] || 'Preparation or activity history') + ' | ' + action +
        ' | [`' + sig + '`](https://explorer.solana.com/tx/' + sig + '?cluster=devnet) |');
    }
  } else script.push('Pending. The cutter reads the take signature files, including the program upgrade shown in Explorer.');
  script.push('', '## Evidence and limits', '',
    '- Shots 03 through 17 use the [live app](https://heirloom-nine-gray.vercel.app) with four disposable devnet wallets. Setup funding uses Add test SOL. The linked view opens in the same recording browser. The copied URL contains a public owner address.',
    skip ? '- Circle funding was skipped. Both USDC sheets show an empty state. No token transfer is claimed.' :
      '- The owner needs a human-funded Circle faucet transfer. The deposit is 4 devnet USDC. Heir B claims USDC before the last SOL payout so both assets are paid at settlement.',
    '- The timer uses the demo settings of 90 seconds plus 30 seconds of grace. The accelerated footage begins after the signed check-in returns. Review shots omit network waits. Claude supplies the explanations and has no signing key.',
    '- Shot 18 shows the program upgrade, separate from these wallet transactions. See [deployment facts](../docs/SECURITY_REVIEW.md#deployment-facts) for the matching hashes and test runs. A fresh-clone rebuild was not repeated for this upgrade.',
    '- The [Phantom run](../docs/WALLET_TEST.md#result) was a separate owner test on 2026-12-21. The demo heirs claimed. There was no separate heartbeat in that test. The [grant record](../docs/GRANT.md) covers the relay and review scope. Mainnet awaits a paid human audit. This prototype is not a legal will.');
  for (const [file, body] of Object.entries({
    'README.md': readme.join('\n'), 'SCRIPT.md': script.join('\n'), 'voiceover.txt': vo.join('\n'),
    'captions.srt': srt.join('\n\n'), 'clips.json': JSON.stringify(rows.map(({screen,caption,voice,...r}) =>
      ({ ...r, status: sigs ? 'probed' : 'planned', skipUsdc: skip })), null, 2),
  })) await writeFile(path.join(kit, file), body + '\n');
  console.log(status, rows.length, 'shots', runtime);
}
