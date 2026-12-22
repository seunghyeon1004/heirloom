// A range is [start mark, screen seconds, optional end mark]. Fixed holds
// elide RPC waits. Only continuous timer ranges have an end mark and a retime.
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rename } from 'node:fs/promises';
import path from 'node:path';
import { kit, raw, sources, timeline, output, readJSON } from './edit.mjs';
import { ffmpeg, probe } from './verify.mjs';

async function cut() {
  const media = {}, sigs = {};
  for (const take of sources) {
    const m = media[take] = await readJSON(path.join(raw,take + '.marks.json'));
    const s = await readJSON(path.join(raw,take + '.sigs.json'));
    const progress = await readJSON(path.join(raw,take + '.progress.json'));
    assert(m.id && m.id === s.id && progress.complete && progress.id === m.id, 'Incomplete take ' + take);
    Object.assign(sigs,s.sigs);
  }
  const skip = media.usdc.skip;
  for (const key of ['create','checkin','solA','solB','close','upgrade',...(skip ? [] : ['deposit','tokenA','tokenB'])])
    assert(sigs[key], 'Missing signature ' + key);
  assert(!skip || !(sigs.deposit || sigs.tokenA || sigs.tokenB), 'Inconsistent USDC mode');
  for (const sig of Object.values(sigs)) assert(/^[1-9A-HJ-NP-Za-km-z]{85,90}$/.test(sig), 'Invalid signature');
  const rows = timeline(skip,media);
  for (const r of rows) for (const p of r.ranges) await access(path.join(raw,p.file));

  // Stage the entire edit. Keep the old clips until all new files pass ffprobe.
  const work = await mkdtemp(path.join(raw, 'edit-'));
  const stage = path.join(work,'clips');
  await mkdir(stage);
  let frames = 0;
  for (const r of rows) {
    const args = [], filters = [], tags = [];
    for (const [i,p] of r.ranges.entries()) {
      // Accurate input seeking avoids re-encoding ten minutes of faucet wait.
      args.push('-ss',String(p.in),'-t',String(p.out-p.in),'-i',path.join(raw,p.file));
      const n = Math.round(p.seconds * 30);
      filters.push('[' + i + ':v]settb=AVTB,setpts=(PTS-STARTPTS)/' + p.speed +
        ',fps=30,tpad=stop_mode=clone:stop_duration=0.16,trim=end_frame=' + n + ',setpts=N/(30*TB)[v' + i + ']');
      tags.push('[v' + i + ']');
    }
    filters.push(tags.join('') + 'concat=n=' + tags.length + ':v=1:a=0,fps=30[out]');
    const file = path.join(stage,r.clip);
    ffmpeg([...args,'-filter_complex',filters.join(';'),'-map','[out]','-an','-c:v','libx264','-preset','medium',
      '-crf','17','-pix_fmt','yuv420p','-r','30','-movflags','+faststart',file]);
    frames += probe(file,r.seconds);
  }
  const dest = path.join(kit,'clips');
  const backup = path.join(work,'previous');
  let moved = false;
  try { await rename(dest,backup); moved = true; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  try { await rename(stage,dest); }
  catch (e) { if (moved) await rename(backup,dest); throw e; }
  await output(rows,skip,sigs);
  console.log(frames, 'frames. Previous clips retained in', backup);
}
const flags = process.argv.slice(2);
if (!flags.length) await cut();
else if (flags[0] === '--plan' && flags.slice(1).every(f => f === '--skip-usdc')) {
  const skip = flags.includes('--skip-usdc');
  await output(timeline(skip),skip);
} else throw Error('Usage: node video-kit/cut.mjs [--plan [--skip-usdc]]');
