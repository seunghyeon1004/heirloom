// Page-only capture. One real vault lifecycle, independent Explorer and card takes.
// Completed marks survive a failed pass. Never replay an ambiguous signature.
import { chromium } from 'playwright';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const kit = path.dirname(fileURLToPath(import.meta.url));
const raw = path.join(kit, 'raw/daybreak');
const app = 'https://heirloom-nine-gray.vercel.app';
const size = { width: 1920, height: 1080 };
const key = 'heirloom.personas.v1';
const plan = JSON.parse(await readFile(path.join(kit, 'plan.json')));
const takes = [...new Set(plan.map(row => row[1])), 'cover'];
const [take, ...flags] = process.argv.slice(2);
if (!takes.includes(take) || flags.some(f => take !== 'usdc' || !['--skip-usdc', '--fresh'].includes(f))) {
  throw Error('Usage: node video-kit/record.mjs ' + takes.join('|') + ' [usdc only: --skip-usdc --fresh]');
}
await mkdir(raw, { recursive: true });
const file = suffix => path.join(raw, take + '.' + suffix + '.json');
const read = async p => {
  try { return JSON.parse(await readFile(p, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
};
async function save(p, value) {
  await writeFile(p + '.tmp', JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(p + '.tmp', p);
}
const skip = flags.includes('--skip-usdc');
const prior = take === 'usdc' && !flags.includes('--fresh') && await read(file('progress'));
const state = prior && !prior.complete ? prior : {
  id: randomUUID(), marks: [], sigs: {}, skip, complete: false,
};
if (state.pending) throw Error('Unresolved send at ' + state.pending + '. Check devnet before a fresh take. See RUN.md.');
if (state.skip !== skip && (state.sigs.deposit || state.marks.some(m => m.label === 'empty.owner')))
  throw Error('Resume with the original --skip-usdc setting or start --fresh.');
state.skip = skip;
const storage = path.join(raw, state.id + '.wallets.json');
const videoName = take + '-' + randomUUID() + '.webm';
const wait = ms => page.waitForTimeout(ms);
let page, browser, context, t0;
let step = 'launch', target = 'Playwright bundled Chromium';
async function checkpoint() {
  // The activity list can expose abbreviated links beyond the current toast.
  // Keep their full public signatures, including earlier attempts after a resume.
  if (page && take === 'usdc' && !page.isClosed() && !state.pending) {
    const links = await page.getByRole('link').evaluateAll(els =>
      els.map(a => a.href).filter(href => href.startsWith('https://explorer.solana.com/tx/')));
    for (const href of links) {
      const sig = txFrom(href);
      if (!Object.values(state.sigs).includes(sig)) state.sigs['activity ' + sig.slice(0, 12)] = sig;
    }
  }
  await save(file('progress'), state);
}
function at(name, locator) {
  step = name;
  target = String(locator);
  console.log('  ' + name + ' | ' + target);
}
function mark(label) {
  const m = { label, at: (performance.now() - t0) / 1000, file: videoName };
  state.marks = state.marks.filter(x => x.label !== label);
  state.marks.push(m);
  console.log('  ' + m.at.toFixed(2) + 's ' + label);
}
const has = label => state.marks.some(m => m.label === label);
const duration = label => {
  for (const [, source, ranges, alt] of plan) {
    if (source !== take) continue;
    const part = (skip && alt || ranges).find(([start]) => start === label);
    if (part) return part[1] * 1000;
  }
  throw Error('Unplanned hold ' + label);
};
async function hold(label) {
  await wait(550);
  mark(label);
  await wait(duration(label) + 550);
}
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const heading = name => page.getByRole('heading', { name, exact: true });
const label = name => page.getByLabel(name, { exact: true });
const phase = name => page.locator('.status[data-phase="' + name + '"]');
const ownerSheet = () => page.locator('[data-usdc="owner"]');
const heirSheet = () => page.locator('[data-usdc="heir"]');
const vault = () => page.getByRole('region', { name: 'Vault', exact: true });
const banner = () => page.getByRole('banner');
const err = () => page.locator('.error:visible, [data-usdc="unsupported"], [data-close="held"], [data-fee], .sim-fail').first();
async function see(name, loc, timeout = 120000) {
  at(name, loc);
  const watch = take === 'usdc' && !name.startsWith('load-') && !name.endsWith('-receipt');
  await (watch ? loc.or(err()).first() : loc).waitFor({ timeout });
  if (watch && await err().isVisible()) throw Error((await err().innerText()).slice(0, 240));
  await loc.waitFor({ timeout: 3000 });
  return loc;
}
async function frame(loc, block = 'center') {
  target = String(loc);
  await loc.evaluate((el, block) => el.scrollIntoView({ block, behavior: 'instant' }), block);
  await wait(400);
}
async function top() {
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  await wait(450);
}
async function role(name) {
  const group = page.getByRole('group', { name: 'Act as' });
  const b = button(name, group);
  at('select-' + name, b);
  if (await b.getAttribute('aria-pressed') !== 'true') await b.click();
  await see('role-' + name, group.getByRole('button', { name, exact: true, pressed: true }));
  await top();
}
const txFrom = href => {
  const u = new URL(href);
  if (u.origin !== 'https://explorer.solana.com' || u.search !== '?cluster=devnet' ||
      !/^\/tx\/[1-9A-HJ-NP-Za-km-z]{85,90}$/.test(u.pathname)) throw Error('Unexpected devnet transaction URL');
  return u.pathname.slice(4);
};
async function receipt(action, message) {
  const toast = page.getByRole('status').filter({ has: button('Dismiss notification') });
  const success = toast.filter({ hasText: message });
  const failure = toast.filter({ hasNotText: /Requesting test SOL/ });
  const reviewError = page.getByRole('region', { name: /^Review: / }).locator('.error');
  await see(action + '-receipt', failure.or(reviewError).first(), 180000);
  if (await reviewError.isVisible()) throw Error(await reviewError.innerText());
  if (!await success.isVisible()) throw Error('Expected ' + message + ', got ' + await toast.innerText());
  const link = success.getByRole('link', { name: 'View on Explorer' });
  at(action + '-signature', link);
  state.sigs[action] = txFrom(await link.getAttribute('href'));
  delete state.pending;
  console.log(action, state.sigs[action]);
  await save(file('progress'), state);
  await wait(1100);
  if (await toast.isVisible()) await button('Dismiss notification', toast).click();
}
async function fund(name) {
  await role(name);
  const amount = banner().getByText(/^[\d,.]+ SOL$/);
  await see('load-balance-' + name, amount);
  const minimum = name === 'Owner' ? 0.21 : 0.01;
  if (parseFloat(await amount.innerText()) >= minimum) return;
  const add = button('Add test SOL');
  at('fund-' + name, add);
  await add.click();
  await receipt('faucet ' + name, 'Sent 0.3 test SOL');
  at('balance-' + name, amount);
  await page.waitForFunction(([el, min]) => parseFloat(el.textContent) >= min,
    [await amount.elementHandle(), minimum], { timeout: 150000, polling: 750 });
}
async function review(action, open, confirm, message) {
  const launch = await see(action + '-review', button(open));
  await launch.click();
  const review = await see(action + '-card', page.getByRole('region', { name: /^Review: / }));
  if (action === 'create') await hold('create.open');
  const sim = await see(action + '-simulation', review.getByText('would succeed'));
  await see(action + '-explanation', review.locator('.ai p:not(.error)'));
  const sign = await see(action + '-sign', button(confirm, review));
  // Frame the simulation and signature together above the caption band when possible.
  await sign.evaluate(el => {
    // Room to scroll a long review clear of the caption band; adds empty space only.
    document.body.style.paddingBottom = '220px';
    const b = el.getBoundingClientRect();
    scrollBy({ top: b.bottom - 855, behavior: 'instant' });
  });
  await wait(450);
  const box = await sign.boundingBox();
  if (!box || box.y < 0 || box.y + box.height > 940) throw Error('Signature outside safe area');
  if (action === 'create' && (await sim.boundingBox()).y < 0) throw Error('Explanation pushed simulation out of frame');
  mark(action + '.ready');
  await wait(duration(action + '.ready') - 950);
  await sign.hover();
  await wait(350);
  state.pending = action;
  await checkpoint();
  await sign.click();
  mark(action + '.signed');
  await receipt(action, message);
}
async function setup() {
  for (const name of ['Owner', 'Heir A', 'Heir B', 'Guardian']) await fund(name);
  await role('Owner');
  await see('setup', heading('Set up your vault'));
  const shares = label('Share %');
  for (const [input, expected] of [[shares.first(),'60'],[shares.nth(1),'40'],[label('SOL to lock now'),'0.2'],
    [page.getByRole('combobox', { name: 'Check in every' }),'90'],[page.getByRole('combobox', { name: 'Grace period' }),'30']]) {
    at('setup-defaults', input);
    if (await input.inputValue() !== expected) throw Error('Expected ' + expected);
  }
  await top();
  mark('setup');
  await wait(2400);
  await shares.first().focus();
  await wait(1700);
  await shares.nth(1).focus();
  await wait(1700);
  await label('SOL to lock now').focus();
  await wait(2700);
  await review('create','Review with Claude','Sign and create vault','Vault created');
}
async function deposit() {
  const sheet = await see('load-usdc', ownerSheet());
  // UsdcOwner renders the vault first and the wallet second in its facts list.
  const wallet = sheet.getByRole('definition').nth(1);
  const balance = sheet.getByRole('definition').first();
  if (!state.sigs.deposit) {
    await frame(sheet);
    if (skip) {
      at('zero-usdc', wallet);
      if (await wallet.innerText() !== '0 USDC' || await balance.innerText() !== '0 USDC')
        throw Error('--skip-usdc requires zero USDC in wallet and vault');
      await hold('empty.owner');
      return;
    }
    const amount = await see('deposit-amount', sheet.getByLabel('Amount in USDC'));
    await amount.fill('4');
    at('circle-wait', wallet);
    console.log('Circle faucet | Solana Devnet | send at least 4 USDC to', state.owner);
    // The owner sheet refreshes its own on-chain reading every five seconds.
    const deadline = Date.now() + 600000;
    while (true) {
      const value = await wallet.innerText({ timeout: 5000 });
      console.log('In your wallet:', value);
      if (parseFloat(value.replaceAll(',', '')) >= 4) break;
      if (Date.now() >= deadline) throw Error('No 4 USDC within ten minutes. Resume with the same address.');
      await wait(Math.min(5000, deadline - Date.now()));
    }
    await see('deposit-enabled', button('Deposit USDC'));
    if (await balance.innerText() !== '0 USDC') throw Error('Unexpected USDC already in vault');
    await frame(sheet);
    await hold('deposit.sheet');
    await review('deposit','Deposit USDC','Sign USDC deposit','Done');
  }
  await see('deposit-balance', balance.filter({ hasText: /^4 USDC$/ }));
  await frame(sheet);
  await hold('deposited');
}
async function clock() {
  await role('Owner');
  await see('checkin-prompt', page.locator('[data-from="assistant"]').first());
  await hold('checkin.sheet');
  const action = 'checkin';
  // A resumed clock needs a new heartbeat. Preserve any earlier signature in the activity log.
  if (state.sigs.checkin) state.sigs['earlier check-in ' + state.marks.length + '-' + state.sigs.checkin.slice(0,6)] = state.sigs.checkin;
  await review(action,'Sign check-in','Sign check-in','Checked in');
  const rail = vault().getByRole('progressbar', { name: 'Time elapsed toward unlock' });
  await see('timer-reset', phase('active'));
  at('timer-reset', rail);
  await page.waitForFunction(el => el.isConnected && Number(el.getAttribute('aria-valuenow')) < 12,
    await rail.elementHandle(), { timeout: 20000 });
  await top();
  await hold('reset');
  const sun = await see('sunrise', vault().locator('.sun'));
  const high = await sun.boundingBox();
  mark('sun');
  await see('grace', phase('grace'), 180000);
  mark('due');
  if ((await sun.boundingBox()).y <= high.y) throw Error('Sun did not descend');
  await see('unlock', phase('claimable'), 120000);
  mark('gold');
  for (const pct of ['60%', '40%']) await see('bands', vault().locator('.bands').getByText(pct, { exact: true }));
  await wait(6800);
}
async function link() {
  await role('Owner');
  await see('link-unlocked', phase('claimable'));
  const copy = await see('copy', button('Copy heir link'));
  mark('copy');
  await wait(1350);
  await copy.click();
  const manual = label('Copy this heir link manually');
  const copied = page.getByText('Heir link copied', { exact: true });
  await see('copy-result', copied.or(manual), 10000);
  const href = await manual.isVisible() ? await manual.inputValue() : await page.evaluate(() => navigator.clipboard.readText());
  if (href !== app + '/?owner=' + state.owner) throw Error('Copied link does not match owner');
  await wait(3050);
  at('open-link', href);
  await page.goto(href, { waitUntil: 'domcontentloaded' });
  await see('load-link', page.getByText('Opened from a link. Confirm this address with the owner.'));
  await see('linked-heir', page.getByRole('button', { name: 'Heir A', pressed: true }));
  await see('linked-vault', heading('Your share is ready'));
  await see('linked-gold', phase('claimable'));
  await hold('linked');
}
async function claim(id, token) {
  const action = (token ? 'token' : 'sol') + id;
  const result = token ? 'received' + id : id === 'A' ? 'paidA' : 'settled';
  if (has(result)) return;
  await role('Heir ' + id);
  if (!state.sigs[action]) {
    const ready = await see(action + '-ready', heading(token ? 'Your USDC share is ready' : 'Your share is ready'));
    if (token && id === 'A') await frame(heirSheet());
    else if (token) await top();
    else await frame(ready, 'center');
    await hold(action + '.sheet');
    if (token) await review(action,'Review USDC claim with Claude','Sign and claim USDC','USDC claimed');
    else await review(action,'Review claim with Claude','Sign and claim','Share claimed');
  }
  if (token) {
    await see(action + '-claimed', heading('You have claimed your USDC'));
    await frame(heirSheet());
  } else {
    await see(action + '-paid', phase(id === 'A' ? 'claiming' : 'settled'));
    await top();
  }
  await hold(result);
  await checkpoint();
}
async function lifecycle() {
  at('load-app', app);
  await page.goto(app, { waitUntil: 'domcontentloaded' });
  const account = await see('load-owner', banner().getByRole('link'));
  const url = new URL(await account.getAttribute('href'));
  const address = url.pathname.split('/').pop();
  if (url.origin !== 'https://explorer.solana.com' || url.search !== '?cluster=devnet' ||
      !/^\/address\/[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(url.pathname) || (state.owner && address !== state.owner))
    throw Error('Expected matching devnet demo owner');
  console.log('Owner | Solana Devnet |', address);
  state.owner = address;
  if (!await read(storage)) {
    const seeds = await page.evaluate(k => localStorage.getItem(k), key);
    if (!seeds || Object.keys(JSON.parse(seeds)).length !== 4) throw Error('Demo storage unavailable');
    await save(storage, JSON.parse(seeds));
  }
  await checkpoint();
  await see('load-vault', state.sigs.close || !state.sigs.create ? heading('Set up your vault') : vault());
  if (!state.sigs.create) await setup();
  if (!has('sealed')) {
    if (prior && await vault().isVisible() && !await phase('active').isVisible()) {
      throw Error('Missed the sealed state before checkpoint. Retake with --fresh.');
    }
    await see('sealed', phase('active'));
    await top();
    await hold('sealed');
    await checkpoint();
  }
  if (!has(skip ? 'empty.owner' : 'deposited')) {
    await deposit();
    await checkpoint();
  }
  if (!has('gold')) {
    await clock();
    await checkpoint();
  }
  if (!has('linked')) {
    await link();
    await checkpoint();
  }
  await claim('A', false);
  if (skip) {
    if (!has('empty.heir')) {
      await role('Heir A');
      await see('empty-heir', heading('No USDC in this vault'));
      await frame(heirSheet());
      await hold('empty.heir');
      await checkpoint();
    }
    if (!has('second')) {
      await role('Heir B');
      await see('second-heir', heading('Your share is ready'));
      await hold('second');
      await checkpoint();
    }
  } else {
    await claim('A', true);
    await claim('B', true);
  }
  await claim('B', false);
  if (!state.sigs.close) {
    await role('Owner');
    const close = await see('close-panel', heading('Close the settled vault'));
    await frame(close);
    await hold('close.sheet');
    await review('close','Review close with Claude','Sign and close','Vault closed');
  }
  await see('closed', page.getByText('No vault yet', { exact: true }));
  await top();
  await hold('closed');
  await checkpoint();
}
async function explorer() {
  const grant = await readFile(path.join(kit, '../docs/GRANT.md'), 'utf8');
  const href = grant.match(/\(https:\/\/explorer\.solana\.com\/tx\/[^)]+\)/)?.[0].slice(1,-1);
  state.sigs.upgrade = txFrom(href);
  at('upgrade', href);
  await page.goto(href, { waitUntil: 'domcontentloaded' });
  await see('explorer-success', page.getByText(/^(Success|Successful)$/i).first());
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await wait(1800);
  await hold('upgrade');
}
async function card() {
  const folder = path.join(kit, 'cards');
  const htmlFile = path.join(folder, take.replace(/^card-/, '') + '.html');
  at('card', htmlFile);
  // Inline only the local title-card assets so file-origin font restrictions
  // cannot silently change a face. Live app and Explorer pages are untouched.
  let css = await readFile(path.join(folder, 'card.css'), 'utf8');
  const tokens = await readFile(path.join(kit, '../app/src/app/tokens.css'), 'utf8');
  css = css.replace(/^@import [^;]+;/, tokens);
  for (const [,font] of css.matchAll(/url\("([^"]+\.woff2)"\)/g)) {
    const bytes = await readFile(path.resolve(folder, font));
    css = css.replace(font, 'data:font/woff2;base64,' + bytes.toString('base64'));
  }
  const waves = await readFile(path.join(folder, 'horizon.js'), 'utf8');
  const html = (await readFile(htmlFile, 'utf8'))
    .replace('<link rel="stylesheet" href="card.css">', () => '<style>' + css + '</style>')
    .replace('<script src="horizon.js"></script>', () => '<script>' + waves + '</script>');
  await page.setContent(html);
  at('fonts-and-layout', 'main');
  await page.evaluate(async () => {
    for (const name of ['Instrument Serif','DM Sans','Geist Mono']) {
      if (!(await document.fonts.load('400 42px "' + name + '"')).length) throw Error('Missing ' + name);
    }
    await document.fonts.ready;
    if (document.body.classList.contains('sky') && !document.querySelector('svg path'))
      throw Error('Missing horizon artwork');
    for (const el of document.querySelectorAll('main > *')) {
      const r = el.getBoundingClientRect();
      if (r.top < 0 || r.bottom > 930 || r.left < 0 || r.right > 1920 || el.scrollWidth > el.clientWidth + 2)
        throw Error('Card overflow: ' + el.tagName);
    }
  });
  await wait(500);
  if (take === 'cover') {
    await page.screenshot({ path: path.join(raw, 'cover.png') });
    await rename(path.join(raw, 'cover.png'), path.join(kit, 'cover.png'));
  } else await hold('loaded');
}

// Journal pending sends before clicking. Publish marks only after the WebM closes.
let passed = false;
try {
  browser = await chromium.launch({ headless: true });
  const seeds = take === 'usdc' && await read(storage);
  if (state.owner && !seeds) throw Error('Missing demo storage. Use --fresh.');
  context = await browser.newContext({
    viewport: size, deviceScaleFactor: 1, locale: 'en-US',
    ...(take === 'cover' ? {} : { recordVideo: { dir: raw, size } }),
    ...(seeds ? { storageState: { cookies: [], origins: [{ origin: app, localStorage: [{ name: key, value: JSON.stringify(seeds) }] }] } } : {}),
  });
  if (take === 'usdc') await context.grantPermissions(['clipboard-read','clipboard-write'], { origin: app });
  page = await context.newPage();
  t0 = performance.now();
  page.setDefaultTimeout(120000);
  if (take === 'usdc') await lifecycle();
  else if (take === 'explorer') await explorer();
  else await card();
  passed = true;
} catch (e) {
  const png = path.join(kit, 'raw', 'fail-' + take + '-' + step.replace(/[^a-z0-9-]/gi, '-') + '.png');
  console.error('FAILED', take, step, '|', target, '|', e.message);
  if (page && !page.isClosed()) {
    try { await page.screenshot({ path: png, timeout: 10000 }); console.error(png); }
    catch (error) { console.error('Screenshot unavailable:', error.message); }
  }
  process.exitCode = 1;
} finally {
  const video = page?.video();
  await context?.close();
  if (video) await rename(await video.path(), path.join(raw, videoName));
  await browser?.close();
}
if (passed && take !== 'cover') {
  state.complete = true;
  await save(file('sigs'), { id: state.id, sigs: state.sigs });
  await save(file('marks'), { id: state.id, skip, marks: state.marks });
  await checkpoint();
}
if (passed) console.log('OK', take, take === 'cover' ? 'cover.png' : 'marks + signatures');
