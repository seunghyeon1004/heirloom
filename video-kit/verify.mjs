import { execFileSync } from 'node:child_process';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { kit, readJSON, timeline } from './edit.mjs';

export function ffmpeg(args) {
  execFileSync('ffmpeg', ['-nostdin','-hide_banner','-loglevel','error','-xerror','-y', ...args], { stdio: 'inherit' });
}
export function probe(file, seconds) {
  const { streams, format } = JSON.parse(execFileSync('ffprobe', ['-v','error','-count_frames',
    '-show_entries','stream=codec_name,width,height,avg_frame_rate,r_frame_rate,nb_read_frames,pix_fmt:format=duration',
    '-of','json',file], { encoding:'utf8' }));
  const [v] = streams;
  const expected = seconds * 30;
  assert(streams.length === 1 && v.codec_name === 'h264' && v.width === 1920 && v.height === 1080 &&
    v.r_frame_rate === '30/1' && v.avg_frame_rate === '30/1' && v.pix_fmt === 'yuv420p' &&
    Number(v.nb_read_frames) === expected && Math.abs(Number(format.duration) - seconds) < 0.001,
    file + ' failed ffprobe ' + JSON.stringify({streams,format}));
  console.log(path.basename(file), '1920x1080 h264 30 fps silent', expected, 'frames', format.duration, 's');
  return expected;
}

async function verify() {
  const rows = await readJSON(path.join(kit,'clips.json'));
  assert(rows.every(r => r.status === 'probed'), 'Run cut.mjs on Daybreak media first');
  const plan = timeline(rows[0].skipUsdc);
  const dir = path.join(kit,'clips');
  const names = plan.map(r => r.clip);
  assert.deepEqual(rows.map(r => r.clip), names);
  assert.deepEqual((await readdir(dir)).filter(f => f.endsWith('.mp4')).sort(), names);
  let frames = 0;
  const extract = process.argv.includes('--frames');
  const out = path.join(kit,'raw/frames');
  if (extract) await mkdir(out, { recursive: true });
  for (const [i,r] of rows.entries()) {
    assert.equal(r.starts,frames/30);
    assert.equal(r.seconds,plan[i].seconds);
    const file = path.join(dir,r.clip);
    const count = probe(file,r.seconds);
    frames += count;
    if (extract) {
      const png = path.join(out, r.clip.replace('.mp4','.png'));
      ffmpeg(['-i',file,'-vf','select=eq(n\\,' + Math.floor(count/2) + ')','-frames:v','1','-abort_on','empty_output',png]);
      console.log('Middle frame',png);
    }
  }
  assert(frames >= 3600 && frames <= 5400);
  console.log('Verified', rows.length, 'clips',frames,'frames',frames/30,'s');
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) await verify();
