// Records the page-only clips for the Heirloom demo video with Playwright's recordVideo
// (bundled Chromium, headless). Only the page is captured: no desktop, no terminal, no wallet popups.
//
//   node video-kit/record.mjs flow       # the whole vault life on the live devnet app, one continuous take
//   node video-kit/record.mjs explorer   # Solana Explorer pages for the flow's transactions
//   node video-kit/record.mjs docs       # the public repo: verified build hash and test evidence
//   node video-kit/record.mjs cards      # title, architecture, scope and end cards (cards/*.html)
//
// The four demo wallets are throwaway devnet keypairs made for the video and kept in
// raw/personas.json (gitignored). They are handed to the app the same way the app stores its
// own demo wallets (localStorage), so the page signs exactly as it does for any visitor.
// Nothing secret is printed or shown; only public addresses and signatures reach the logs.
//
// Each take writes raw/<take>.webm and raw/<take>.marks.json (seconds from the start of the
// recording). cut.mjs turns them into numbered mp4 clips.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const KIT = path.dirname(fileURLToPath(import.meta.url));
const RAW = path.join(KIT, 'raw');
const APP = 'https://heirloom-nine-gray.vercel.app';
const SIZE = { width: 1920, height: 1080 };
const ZOOM = Number(process.env.KIT_ZOOM || 1.3);
// The security review result shown on the "checked" card, worded as the repo records it
// (docs/SECURITY_REVIEW.md): no score, AI-assisted, not a paid human audit, devnet only.
const SCORE = {
  title: 'No Critical, High or Medium',
  text: 'An AI-assisted internal review and an independent AI audit. One Low and the Info items fixed or documented. Not a paid human audit; devnet only.',
};

// A visible pointer so viewers can follow each click. Purely visual, drawn by the recorder.
const POINTER = () => {
  addEventListener('DOMContentLoaded', () => {
    const dot = document.createElement('div');
    Object.assign(dot.style, {
      position: 'fixed', left: '960px', top: '700px', width: '28px', height: '28px', borderRadius: '50%',
      border: '3px solid #2b1d16', background: 'rgba(240, 128, 96, 0.42)', zIndex: 2147483647, opacity: '0',
      pointerEvents: 'none', transform: 'translate(-50%, -50%)',
      transition: 'left .6s cubic-bezier(.65,0,.35,1), top .6s cubic-bezier(.65,0,.35,1), width .12s, height .12s',
    });
    document.documentElement.append(dot);
    window.__moveCursor = (x, y) => { dot.style.opacity = '1'; dot.style.left = `${x}px`; dot.style.top = `${y}px`; };
    window.__pressCursor = (down) => { dot.style.width = dot.style.height = down ? '18px' : '28px'; };
    window.__hideCursor = () => { dot.style.opacity = '0'; };
  });
};

class Take {
  constructor(name) {
    this.name = name;
    this.marks = [];
    this.extra = {};
  }

  async open({ zoom = ZOOM, init = [] } = {}) {
    await mkdir(path.join(RAW, this.name), { recursive: true });
    this.browser = await chromium.launch({ headless: true });
    this.context = await this.browser.newContext({ viewport: SIZE, deviceScaleFactor: 1, recordVideo: { dir: path.join(RAW, this.name), size: SIZE } });
    await this.context.addInitScript(POINTER);
    if (zoom !== 1) await this.context.addInitScript((z) => addEventListener('DOMContentLoaded', () => { document.body.style.zoom = String(z); }), zoom);
    for (const [fn, arg] of init) await this.context.addInitScript(fn, arg);
    this.page = await this.context.newPage();
    this.t0 = Date.now();
    return this.page;
  }

  mark(label) {
    const at = Number(((Date.now() - this.t0) / 1000).toFixed(2));
    this.marks.push({ label, at });
    console.log(`  [${at.toFixed(1)}s] ${label}`);
  }

  async close() {
    const video = this.page.video();
    await this.context.close();
    await rename(await video.path(), path.join(RAW, `${this.name}.webm`));
    await this.browser.close();
    await rm(path.join(RAW, this.name), { recursive: true, force: true });
    await writeFile(path.join(RAW, `${this.name}.marks.json`), JSON.stringify({ marks: this.marks, extra: this.extra }, null, 2));
  }
}

const wait = (page, ms) => page.waitForTimeout(ms);

async function center(page, locator) {
  await locator.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  await wait(page, 700);
}

async function glide(page, locator, { click = true, scroll = true } = {}) {
  if (scroll) await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error('element not visible');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.evaluate(([cx, cy]) => window.__moveCursor?.(cx, cy), [x, y]);
  await wait(page, 700);
  await page.mouse.move(x, y);
  if (click) {
    await page.evaluate(() => window.__pressCursor?.(true));
    await page.mouse.click(x, y);
    await page.evaluate(() => window.__pressCursor?.(false)).catch(() => {});
  }
}

// The pointer rests in the empty left margin so it never covers what the page says.
const park = (page) => page.evaluate(() => window.__moveCursor?.(150, 960)).catch(() => {});

async function toastSig(page, text) {
  const toast = page.locator('.toast', { hasText: text });
  await toast.waitFor({ timeout: 90_000 });
  const href = await toast.locator('a').getAttribute('href');
  return href.match(/\/tx\/([1-9A-HJ-NP-Za-km-z]+)/)[1];
}

// Opens a Review card, waits for the on-chain simulation and Claude's explanation, then signs.
async function reviewAndSign(take, page, { open, confirm, toast, label }) {
  await glide(page, page.getByRole('button', { name: open, exact: true }));
  take.mark(`${label}: review opened`);
  const card = page.locator('.review');
  await card.waitFor();
  await center(page, card);
  await park(page);
  await card.locator('.sim-ok').waitFor({ timeout: 60_000 });
  take.mark(`${label}: simulation ok`);
  await card.locator('.ai p:not(.error)').waitFor({ timeout: 90_000 });
  take.mark(`${label}: Claude explained`);
  await center(page, card);
  await wait(page, 4500);
  await glide(page, card.getByRole('button', { name: confirm }));
  take.mark(`${label}: signed`);
  const sig = await toastSig(page, toast);
  take.mark(`${label}: confirmed`);
  return sig;
}

async function flow() {
  const seeds = await readFile(path.join(RAW, 'personas.json'), 'utf8');
  const take = new Take('flow');
  const page = await take.open({ init: [[(s) => localStorage.setItem('heirloom.personas.v1', s), seeds]] });
  const sigs = {};
  await page.goto(APP, { waitUntil: 'networkidle' });
  await page.getByText('Set up your vault').waitFor({ timeout: 60_000 });
  await wait(page, 1500);
  take.mark('owner: empty vault');
  await wait(page, 2500);

  // 1. Owner funds the demo wallet from the app's devnet faucet (skipped when a retake's wallet is already funded).
  const balText = await page.locator('.account .mono').nth(1).innerText();
  if (parseFloat(balText) < 0.2) {
    await glide(page, page.getByRole('button', { name: 'Add test SOL' }));
    take.mark('faucet clicked');
    sigs.faucet = await toastSig(page, 'Sent 0.3 test SOL');
    await page.locator('.account .mono', { hasText: /^0\.[1-9]/ }).waitFor({ timeout: 60_000 }).catch(() => {});
  }
  take.mark('funded');
  await park(page);
  await wait(page, 2000);

  // 2. Name the heirs and their shares (the form starts with Heir A 60% and Heir B 40%).
  for (const label of ['Heir 1 address', 'Heir 2 address']) await glide(page, page.getByLabel(label), { click: false });
  await glide(page, page.getByLabel('Share %').first(), { click: false });
  await glide(page, page.getByLabel('Check in every'), { click: false });
  await glide(page, page.getByLabel('SOL to lock now'), { click: false });
  take.mark('form shown');
  sigs.initialize = await reviewAndSign(take, page, { open: 'Review with Claude', confirm: 'Sign and create vault', toast: 'Vault created', label: 'create' });
  await page.locator('.deed .status[data-phase="active"]').waitFor({ timeout: 60_000 });
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
  await park(page);
  take.mark('vault sealed, countdown running');

  // 3. Check-in with Claude. Let the clock run down a little first, so the reset is visible.
  const thread = page.locator('.thread .card[data-from="assistant"]');
  await thread.first().waitFor({ timeout: 90_000 });
  const vaultMade = Date.now();
  while (Date.now() - vaultMade < 30_000) await wait(page, 1000);
  await center(page, page.locator('.thread'));
  take.mark('claude nudge');
  await wait(page, 3500);
  const reply = page.getByLabel('Reply to Claude');
  await glide(page, reply);
  await reply.pressSequentially('All good, just a busy week.', { delay: 45 });
  await glide(page, page.getByRole('button', { name: 'Send', exact: true }));
  take.mark('owner replied');
  await park(page);
  await thread.nth(1).waitFor({ timeout: 90_000 });
  take.mark('claude answered');
  await wait(page, 4000);
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
  await wait(page, 1200);
  take.extra.beforeCheckIn = await page.locator('.deed .count').innerText();
  sigs.heartbeat = await reviewAndSign(take, page, { open: 'Sign check-in', confirm: 'Sign check-in', toast: 'Checked in', label: 'check-in' });
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
  await park(page);
  await wait(page, 6000);
  take.extra.afterCheckIn = await page.locator('.deed .count').innerText();
  take.mark('timer reset');

  // 4. The owner goes quiet. Interval (90 s) and grace (30 s) run out; this stretch is sped up in the cut.
  await page.locator('.deed .status[data-phase="grace"]').waitFor({ timeout: 200_000 });
  take.mark('grace period');
  await page.locator('.deed .status[data-phase="claimable"]').waitFor({ timeout: 200_000 });
  take.mark('unlocked for heirs');
  await wait(page, 4000);

  // 5. Heir A claims 60%: the first claim freezes the pot.
  await glide(page, page.locator('.groove button', { hasText: 'Heir A' }));
  await page.getByText('Your share is ready').waitFor({ timeout: 60_000 });
  await park(page);
  take.mark('heir A view');
  await wait(page, 3000);
  sigs.claimA = await reviewAndSign(take, page, { open: 'Review claim with Claude', confirm: 'Sign and claim', toast: 'Share claimed', label: 'heir A claim' });
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
  await page.locator('.seal', { hasText: 'Claiming' }).waitFor({ timeout: 60_000 });
  await park(page);
  take.mark('claiming');
  await wait(page, 4000);

  // 6. Heir B claims last: the vault settles.
  await glide(page, page.locator('.groove button', { hasText: 'Heir B' }));
  await page.getByText('Your share is ready').waitFor({ timeout: 60_000 });
  await park(page);
  take.mark('heir B view');
  await wait(page, 2500);
  sigs.claimB = await reviewAndSign(take, page, { open: 'Review claim with Claude', confirm: 'Sign and claim', toast: 'Share claimed', label: 'heir B claim' });
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
  await page.locator('.seal', { hasText: 'Settled' }).waitFor({ timeout: 60_000 });
  await park(page);
  take.mark('settled');
  await wait(page, 5000);

  // 7. Back to the owner's view of the settled vault.
  await glide(page, page.locator('.groove button', { hasText: 'Owner' }));
  await park(page);
  take.mark('owner view settled');
  await wait(page, 2500);
  const close = page.getByRole('button', { name: 'Review close with Claude' });
  if (await close.count()) {
    sigs.closeSettled = await reviewAndSign(take, page, { open: 'Review close with Claude', confirm: 'Sign and close', toast: 'Vault closed', label: 'close' });
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
    await page.getByText('No vault yet').waitFor({ timeout: 60_000 });
    await park(page);
    take.mark('vault closed');
  }
  await wait(page, 6000);
  take.mark('end');
  take.extra.sigs = sigs;
  await take.close();
  await writeFile(path.join(RAW, 'flow.sigs.json'), JSON.stringify(sigs, null, 2));
  console.log(sigs);
}

async function explorer() {
  const sigs = JSON.parse(await readFile(path.join(RAW, 'flow.sigs.json'), 'utf8'));
  const take = new Take('explorer');
  const page = await take.open({ zoom: 1.25 });
  const shots = [
    ['initialize', sigs.initialize],
    ['heartbeat', sigs.heartbeat],
    ['claimB', sigs.claimB],
    ...(sigs.closeSettled ? [['closeSettled', sigs.closeSettled]] : []),
  ];
  for (const [label, sig] of shots) {
    await page.goto(`https://explorer.solana.com/tx/${sig}?cluster=devnet`, { waitUntil: 'domcontentloaded' });
    await page.getByText(/Success|Finalized|Confirmed/).first().waitFor({ timeout: 60_000 });
    await wait(page, 2500);
    take.mark(`${label}: top`);
    await wait(page, 3500);
    // Open "What this transaction does" and bring the decoded Heirloom instruction into view.
    const what = page.getByText('What this transaction does').first();
    if (await what.count()) {
      await glide(page, what);
      await wait(page, 1200);
      await page.evaluate(() => scrollBy({ top: 420, behavior: 'smooth' }));
      await park(page);
      await wait(page, 1200);
    }
    take.mark(`${label}: detail`);
    await wait(page, 4000);
  }
  take.mark('end');
  await take.close();
}

async function docs() {
  const take = new Take('docs');
  const page = await take.open({ zoom: 1.2 });
  await page.goto('https://github.com/seunghyeon1004/heirloom/blob/main/docs/SECURITY_REVIEW.md', { waitUntil: 'domcontentloaded' });
  const facts = page.getByRole('heading', { name: 'Deployment facts' }).first();
  await facts.waitFor({ timeout: 60_000 });
  await facts.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await wait(page, 1500);
  take.mark('deployment facts');
  await wait(page, 5000);
  // A soft highlight on the three equal hashes, so the eye finds them. The page text is unchanged.
  await page.evaluate(() => {
    for (const td of document.querySelectorAll('td')) {
      if (/^c63f163e/.test(td.textContent.trim())) td.parentElement.style.background = 'rgba(240, 128, 96, 0.18)';
    }
  });
  const hash = page.getByText('Verified build hash').first();
  await hash.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  take.mark('hash rows');
  await wait(page, 5000);
  const findings = page.getByRole('heading', { name: 'Findings' }).first();
  await findings.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  take.mark('findings');
  await wait(page, 6000);
  take.mark('end');
  await take.close();
}

async function cards() {
  for (const name of ['problem', 'idea', 'architecture', 'checked', 'scope', 'end']) {
    const take = new Take(`card-${name}`);
    const page = await take.open({ zoom: 1 });
    // Cards are plain HTML; the diagram card gets architecture.svg inlined so it uses the card fonts.
    let html = await readFile(path.join(KIT, 'cards', `${name}.html`), 'utf8');
    html = html.replace('<!--SVG-->', await readFile(path.join(KIT, 'architecture.svg'), 'utf8'))
      .replace('href="card.css"', `href="file://${path.join(KIT, 'cards', 'card.css')}"`)
      .replace('{{SCORE}}', SCORE.title).replace('{{SCORE_TEXT}}', SCORE.text);
    const built = path.join(RAW, `card-${name}.html`);
    await writeFile(built, html);
    await page.goto(`file://${built}`, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    take.mark('loaded');
    await wait(page, 13_000);
    await take.close();
  }
}

const takes = { flow, explorer, docs, cards };
const which = process.argv[2];
if (!takes[which]) {
  console.error(`usage: node video-kit/record.mjs ${Object.keys(takes).join('|')}`);
  process.exit(1);
}
await mkdir(RAW, { recursive: true });
await takes[which]();
