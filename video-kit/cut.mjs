// Cuts the raw takes into numbered 1920x1080 30 fps mp4 clips in script order.
// Each clip is a source range [in, out] played back to fit its slot. In and out points are
// named marks from raw/<take>.marks.json plus an offset in seconds, so a retake re-cuts itself.
// A clip whose source is longer than its slot is sped up; clips.json records each speed.
//   node video-kit/cut.mjs
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KIT = path.dirname(fileURLToPath(import.meta.url));
const RAW = path.join(KIT, 'raw');
const OUT = path.join(KIT, 'clips');
const TMP = path.join(RAW, 'tmp');
const FPS = 30;

const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'inherit' });
const probe = (file, entries) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'csv=p=0', file]).toString().trim();

// [clip, take, [in mark, offset], [out mark, offset], seconds]
// A mark of null means the start (in) or the end (out) of the take. Cards cut from their "loaded" mark.
const PLAN = JSON.parse(await readFile(path.join(KIT, 'plan.json'), 'utf8'));

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
await mkdir(TMP, { recursive: true });

const marks = {};
const cfr = {};
for (const take of new Set(PLAN.map((p) => p[1]))) {
  marks[take] = JSON.parse(await readFile(path.join(RAW, `${take}.marks.json`), 'utf8')).marks;
  const dst = path.join(TMP, `${take}.mp4`);
  ff(['-i', path.join(RAW, `${take}.webm`), '-vf', `fps=${FPS},scale=1920:1080`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', '-an', dst]);
  cfr[take] = dst;
}

function at(take, [label, offset], isOut) {
  if (label == null) return isOut ? Number(probe(cfr[take], 'format=duration')) - 0.1 + offset : offset;
  const m = marks[take].find((x) => x.label === label);
  if (!m) throw new Error(`${take}: no mark "${label}"`);
  return m.at + offset;
}

const summary = [];
let t = 0;
for (const [name, take, from, to, seconds] of PLAN) {
  const start = Math.max(0, at(take, from, false));
  const end = at(take, to, true);
  const speed = (end - start) / seconds;
  const out = path.join(OUT, `${name}.mp4`);
  ff(['-i', cfr[take], '-vf', `trim=start=${start.toFixed(3)}:end=${end.toFixed(3)},setpts=(PTS-STARTPTS)/${speed.toFixed(5)},fps=${FPS},trim=duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-an', '-movflags', '+faststart', out]);
  const dur = Number(probe(out, 'format=duration'));
  summary.push({ clip: `${name}.mp4`, take, in: Number(start.toFixed(2)), out: Number(end.toFixed(2)), speed: Number(speed.toFixed(2)), starts: Number(t.toFixed(2)), seconds: dur, size: probe(out, 'stream=width,height') });
  t += dur;
  console.log(`${name}.mp4  ${dur.toFixed(2)} s  ${speed.toFixed(2)}x  from ${take} ${start.toFixed(1)} to ${end.toFixed(1)}`);
}
await writeFile(path.join(KIT, 'clips.json'), JSON.stringify(summary, null, 2) + '\n');
await rm(TMP, { recursive: true, force: true });
console.log(`total ${t.toFixed(2)} s`);
