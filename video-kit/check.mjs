// Static preflight only. No Playwright, video tools, RPC or wallet access.
import { execFileSync } from 'node:child_process';
import { access, readFile, readdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import path from 'node:path';
import { kit, readJSON, timeline, sources } from './edit.mjs';

const read = p => readFile(path.join(kit,p),'utf8');
const files = [...await readdir(kit), ...(await readdir(path.join(kit,'cards'))).map(p => 'cards/' + p)];
for (const f of files) {
  if (/\.(?:mjs|mts|js)$/.test(f)) execFileSync(process.execPath,['--check',path.join(kit,f)]);
  if (/\.json$/.test(f)) await readJSON(path.join(kit,f));
  if (/^cards\/.*\.(?:css|html|js)$/.test(f))
    assert(!/[·—\p{Extended_Pictographic}]|uppercase|gradient\s*\(|letter-spacing:\s*\+?[.1-9]/iu.test(await read(f)), f);
}
for (const [,font] of (await read('cards/card.css')).matchAll(/url\("([^"]+.woff2)"\)/g))
  await access(path.resolve(kit,'cards',font));
console.log('Syntax, JSON, card rules and local font files OK');

const app = '../app/src/components/';
const grep = (p,s) => execFileSync('grep',['-Fq','--',s,path.join(kit,p)]);
const contracts = {
  [app + 'HeirloomApp.tsx']: [
    '<header','<a href={explorerAddress(me.address)}','formatSol(myBal)','role="group" aria-label="Act as"',
    'aria-pressed={who === p.id}','Add test SOL','Sent 0.3 test SOL','role="status"','Dismiss notification','View on Explorer',
    'Set up your vault','Share %','SOL to lock now','Check in every','Grace period','<select','Review with Claude',
    'Sign and create vault','Vault created','aria-label="Vault"','className="status" data-phase={view.phase}',
    "active: 'Sealed'","grace: 'Check-in overdue'","claimable: 'Unlocked for heirs'","claiming: 'Heirs are claiming'",
    "settled: 'Settled'", "pct: '60'", "pct: '40'", "useState('90')", "useState('30')", "useState('0.2')",
    'role="progressbar"','Time elapsed toward unlock','bands','shareBps / 100','data-from={m.role}',"role: 'assistant'",
    'Sign check-in','Checked in','Copy heir link','Heir link copied','Copy this heir link manually',
    'Opened from a link. Confirm this address with the owner.', 'Your share is ready','Review claim with Claude',
    'Sign and claim','Share claimed','Close the settled vault','Review close with Claude','Sign and close','Vault closed',
    'No vault yet','data-close="held"','data-fee="sol"','className="error"'],
  [app + 'Horizon.tsx']: ['className="sun"'],
  [app + 'Usdc.tsx']: ['data-usdc="owner"','data-usdc="heir"','data-usdc="unsupported"','In your wallet','In the vault',
    '<dd>{formatUsdc(mine)}','<dd>{formatUsdc(inVault)}','Amount in USDC','Deposit USDC','Sign USDC deposit',"finish('Done')",
    'Your USDC share is ready','Review USDC claim with Claude','Sign and claim USDC','USDC claimed',
    'You have claimed your USDC','No USDC in this vault'],
  [app + 'Review.tsx']: ['aria-label={`Review: ','would succeed','className="ai"','className="sim-fail"','<p>{ai}</p>'],
  '../app/src/lib/personas.ts': ['heirloom.personas.v1','Owner','Heir A','Heir B','Guardian'],
  '../app/tests/wallet.e2e.mts': ['Amount in USDC','Review USDC claim with Claude','Review close with Claude'],
};
for (const [f,patterns] of Object.entries(contracts)) for (const s of patterns) {
  try { grep(f,s); } catch { throw Error(f + ' missing ' + s); }
}
const appText = (await Promise.all(Object.keys(contracts).slice(0,-1).map(read))).join('\n');
for (const [,literal] of (await read('record.mjs')).matchAll(/(?:button|heading|label|getByText|getByLabel)\('([^']+)'/g))
  assert(appText.includes(literal), literal);
console.log(Object.values(contracts).flat().length,'source checks OK. Explorer is external.');
const counts = async (f,re) => (await read(f)).match(re)?.length ?? 0;
for (const [name,n] of [['vault',40],['token',35],['fuzz',2]])
  assert.equal(await counts('../programs/heirloom/tests/' + name + '.rs',/^\s*#\[test\]/gm),n);
let count = 0;
for (const f of ['flow.surfpool','usdc.surfpool','relay'])
  count += await counts('../app/tests/' + f + '.test.mts',/^\s*test\(/gm);
assert.equal(count,32);
const hash = (await read('cards/checked.html')).match(/[a-f0-9]{64}/)[0];
grep('../docs/GRANT.md',hash);
assert((await read('../docs/SECURITY_REVIEW.md')).split(hash).length >= 3);
for (const s of ['26.48.0','2026-12-21']) { grep('../docs/WALLET_TEST.md',s); grep('cards/scope.html',s); }
console.log('40 vault, 35 token, 2 fuzz definitions, 32 Surfpool suite definitions. Hash and Phantom references OK');
for (const skip of [false,true]) {
  const planned = timeline(skip);
  const expected = 'setup create.open create.ready sealed checkin.sheet checkin.ready reset sun due gold copy linked solA.sheet solA.ready paidA solB.sheet solB.ready settled close.sheet close.ready closed ' +
    (skip ? 'empty.owner empty.heir second' : 'deposit.sheet deposit.ready deposited tokenA.sheet tokenA.ready receivedA tokenB.sheet tokenB.ready receivedB');
  assert.deepEqual(planned.filter(r => r.take === 'usdc').flatMap(r => r.ranges.map(p => p.start)).sort(),expected.split(' ').sort());
  // In-memory timing unit test only. Never writes take data or signatures.
  const media = Object.fromEntries(sources.map(t => [t,{ marks: [] }]));
  let at = 0;
  for (const r of planned) for (const p of r.ranges) {
    media[r.take].marks.push({ label:p.start, at, file:'unit.webm' });
    at += p.seconds * (p.end ? 5 : 1);
  }
  const rows = timeline(skip,media);
  assert.equal(rows.length,21);
  assert.equal(rows.at(-1).starts + rows.at(-1).seconds,154);
  assert.deepEqual(rows.filter(r => r.speed !== 1).map(r => r.clip.slice(0,2)),['08','09']);
  assert(rows.every(r => !r.caption.includes('{speed}') && (r.speed === 1 || r.caption.includes('5x'))));
  console.log(skip ? 'Zero USDC' : 'Funded USDC', '21 shots, 154 seconds, 4620 planned frames, voice pace OK');
}

const manifest = await readJSON(path.join(kit,'clips.json'));
const rows = timeline(manifest[0].skipUsdc);
const cues = (await read('captions.srt')).trim().split('\n\n');
const narration = (await read('voiceover.txt')).trim().split('\n');
assert.equal(manifest.length,rows.length);
assert.equal(cues.length,rows.length);
assert.equal(narration.length,rows.length);
const stamp = s => new Date(1000*s).toISOString().slice(11,23).replace('.',',');
for (const [i,r] of rows.entries()) {
  const m = manifest[i];
  const [id,timing,...lines] = cues[i].split('\n');
  assert.equal(Number(id),i+1);
  assert.equal(timing,stamp(r.starts) + ' --> ' + stamp(r.starts + r.seconds));
  if (m.status === 'planned' || !r.ranges[0].end) assert.equal(lines.join('\n'),r.caption);
  else assert(lines.join(' ').includes('x speed'));
  assert.equal(narration[i],stamp(r.starts).slice(4,8) + '  ' + r.clip + '  ' + r.voice);
  assert.equal(m.clip,r.clip);
  assert.equal(m.seconds,r.seconds);
  assert.equal(m.starts,r.starts);
}
console.log('Manifest, SRT boundaries and voiceover match the current edit');
