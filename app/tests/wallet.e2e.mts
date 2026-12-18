// The real-wallet path ("Use my wallet") end to end: the app runs under `next dev` against an
// embedded Surfpool surfnet, Playwright's bundled Chromium loads it, and a Wallet Standard test
// wallet (tests/support/test-wallet.mts) is discovered and connected exactly like an extension.
// Every instruction the app exposes is signed by the wallet at least once:
//   owner:   initialize + deposit, deposit, withdraw, token_deposit, heartbeat, set_guide_hash,
//            close_settled (with close_token_vault first), cancel
//   heir:    claim, token_claim (demo heirs)          guardian: guardian_pause
// (update_config and sweep_unclaimed have no button in the app; LiteSVM and Surfpool tests cover them.)
//
// Run: npm run test:wallet   (after `anchor build` at the repo root)
// The Claude routes are stubbed in the browser: this test is about signing, not wording.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createClient, createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, getAddressEncoder, type Address, type Instruction } from '@solana/kit';
import { surfpool } from '@solana/surfpool/kit';
import { chromium, type Browser, type Page } from 'playwright';
import { HEIRLOOM_PROGRAM_ADDRESS, USDC_MINT, VaultStatus, fetchVault, ixClaim, ixDeposit, ixInitialize, vaultAddress } from '../src/lib/heirloom';
import { fetchUsdc, ixTokenClaimTo, ixTokenDeposit, ixTokenSweep, ixsTokenClaim, readTokenAccount, usdcAccount } from '../src/lib/usdc';
import { installUsdcMint } from './support/usdc-mint.mjs';
import { TestWallet, type WalletMode } from './support/test-wallet.mjs';

const APP_DIR = path.resolve(import.meta.dirname, '..');
const PORT = Number(process.env.WALLET_TEST_PORT ?? 3917);
const BASE = `http://127.0.0.1:${PORT}`;
const SOL = 1_000_000_000;
const GUIDE = 'Step 1. Call the family lawyer. Step 2. The hardware wallet is in the safe.';

const client = await createClient().use(surfpool());
client.surfnet.deploy({
  programId: HEIRLOOM_PROGRAM_ADDRESS,
  soPath: path.resolve(APP_DIR, '../target/deploy/heirloom.so'),
});
const rpcUrl = client.surfnet.rpcUrl;
await installUsdcMint(client.surfnet);
const SHOTS = process.env.USDC_SHOTS_DIR; // set to save page-only screenshots of the USDC sheets
/** Page-only screenshot of one sheet: no toast over it, scrolled clear of the sticky top bar. */
async function shot(page: Page, sheet: ReturnType<Page['locator']>, name: string) {
  if (!SHOTS) return;
  await page.locator('.toast').evaluateAll((els) => els.forEach((e) => (e as HTMLElement).click()));
  await page.locator('.toast').waitFor({ state: 'detached' });
  await sheet.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 140));
  await sheet.screenshot({ path: path.join(SHOTS, name) });
}
const usdcOf = async (owner: Address) => (await readTokenAccount(client.rpc, await usdcAccount(owner))).amount;

// A throwaway relay fee payer for the e-mail check-in page, in memory only, funded on the surfnet.
const relaySeed = crypto.getRandomValues(new Uint8Array(32));
const relaySigner = await createKeyPairSignerFromPrivateKeyBytes(relaySeed);
const relaySecret = JSON.stringify([...relaySeed, ...getAddressEncoder().encode(relaySigner.address)]);
client.surfnet.fundSol(relaySigner.address, 2 * 1_000_000_000);

let next: ChildProcess | null = null;
let browser: Browser;

before(async () => {
  next = spawn(path.join(APP_DIR, 'node_modules/.bin/next'), ['dev', '-H', '127.0.0.1', '-p', String(PORT)], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      NEXT_PUBLIC_RPC_URL: rpcUrl,
      RPC_URL: rpcUrl,
      NEXT_PUBLIC_CLUSTER_LABEL: 'localnet',
      NEXT_TELEMETRY_DISABLED: '1',
      RELAY_FEE_PAYER_SECRET_KEY: relaySecret,
      RELAY_DEV_LINKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  next.stdout!.on('data', (d) => (log += d));
  next.stderr!.on('data', (d) => (log += d));
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(BASE);
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() - t0 > 180_000) throw new Error(`next dev did not start:\n${log.slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  next?.kill('SIGTERM');
  client.surfnet.stop();
});

type Personas = { seeds: Record<string, string>; addr: Record<'owner' | 'heirA' | 'heirB' | 'guardian', Address> };

async function makePersonas(): Promise<Personas> {
  const seeds: Record<string, string> = {};
  const addr = {} as Personas['addr'];
  for (const id of ['owner', 'heirA', 'heirB', 'guardian'] as const) {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    seeds[id] = Buffer.from(seed).toString('base64');
    addr[id] = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address;
    client.surfnet.fundSol(addr[id], 5 * SOL);
  }
  return { seeds, addr };
}

async function openApp(mode: WalletMode, personas: Personas) {
  const wallet = new TestWallet();
  client.surfnet.fundSol(wallet.address, 5 * SOL);
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript((seeds) => localStorage.setItem('heirloom.personas.v1', JSON.stringify(seeds)), personas.seeds);
  await page.route('**/api/ai/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const body = p.endsWith('/explain') ? { explanation: 'stub' } : p.endsWith('/checkin') ? { reply: 'stub' } : { guide: GUIDE };
    await route.fulfill({ json: body });
  });
  await wallet.install(page, { mode, rpcUrl, chain: 'solana:localnet' });
  await page.goto(BASE);
  return { page, wallet, close: () => context.close() };
}

async function connect(page: Page, wallet: TestWallet, actAsWallet = true) {
  await page.getByRole('button', { name: 'Use my wallet' }).click();
  await page.getByRole('button', { name: wallet.name }).click();
  await page.getByRole('button', { name: 'My wallet', exact: true }).waitFor();
  if (actAsWallet) await page.getByRole('button', { name: 'My wallet', exact: true }).click();
}

/** Wait for the review card to simulate successfully, sign, and wait for the success toast. */
async function signReview(page: Page, confirmLabel: string, toast: string) {
  const review = page.locator('section.review');
  await review.getByText('would succeed').waitFor();
  await review.getByRole('button', { name: confirmLabel }).click();
  try {
    await page.locator('.toast', { hasText: toast }).waitFor({ timeout: 30_000 });
  } catch (e) {
    const shown = await review.innerText().catch(() => '(review gone)');
    throw new Error(`no "${toast}" toast after ${confirmLabel}. Review card says:\n${shown}`, { cause: e });
  }
  await review.waitFor({ state: 'detached' });
}

async function vault(owner: Address) {
  return fetchVault(client.rpc, owner);
}

async function pot(owner: Address) {
  const v = (await vault(owner))!;
  const rent = await client.rpc.getMinimumBalanceForRentExemption(BigInt(v.dataLength)).send();
  return v.lamports - rent;
}

function heirloomRequests(w: TestWallet) {
  return w.requests.filter((r) => r.programIds.includes(HEIRLOOM_PROGRAM_ADDRESS));
}

test('a Wallet Standard wallet runs the whole owner life of a vault', async () => {
  const personas = await makePersonas();
  const { page, wallet, close } = await openApp('signTransaction', personas);
  try {
    await connect(page, wallet);

    // initialize + deposit, one transaction, signed by the wallet.
    await page.getByRole('button', { name: 'Review with Claude' }).click();
    await signReview(page, 'Sign and create vault', 'Vault created');
    let v = (await vault(wallet.address))!;
    assert.equal(v.data.owner, wallet.address);
    assert.deepEqual(v.data.heirs.map((h) => h.key), [personas.addr.heirA, personas.addr.heirB]);
    assert.equal(await pot(wallet.address), 200_000_000n);

    await page.getByRole('button', { name: 'Deposit', exact: true }).click();
    await signReview(page, 'Sign deposit', 'Done');
    assert.equal(await pot(wallet.address), 250_000_000n);

    await page.getByRole('button', { name: 'Withdraw', exact: true }).click();
    await signReview(page, 'Sign withdrawal', 'Done');
    assert.equal(await pot(wallet.address), 200_000_000n);

    // USDC: the wallet deposits 10 of its 25 devnet USDC.
    client.surfnet.fundToken(wallet.address, USDC_MINT, 25_000_000);
    const usdcSheet = page.locator('[data-usdc="owner"]');
    await usdcSheet.getByText('25 USDC').waitFor();
    await page.getByLabel('Amount in USDC').fill('10');
    await page.getByRole('button', { name: 'Deposit USDC' }).click();
    await signReview(page, 'Sign USDC deposit', 'Done');
    const vaultUsdc = await usdcAccount(await vaultAddress(wallet.address));
    assert.equal((await readTokenAccount(client.rpc, vaultUsdc)).amount, 10_000_000n);
    await usdcSheet.getByText('15 USDC').waitFor();
    await shot(page, usdcSheet, 'usdc-owner.png');

    const before = Number((await vault(wallet.address))!.data.lastHeartbeat);
    client.surfnet.timeTravelToTimestamp((before + 20) * 1000);
    await page.getByRole('button', { name: 'Sign check-in' }).click();
    await signReview(page, 'Sign check-in', 'Checked in');
    v = (await vault(wallet.address))!;
    assert.ok(Number(v.data.lastHeartbeat) >= before + 20, 'heartbeat moved the timer');

    await page.getByLabel('Notes for your heirs').fill('Hardware wallet in the safe, lawyer has the letter.');
    await page.getByRole('button', { name: 'Draft guide with Claude' }).click();
    await page.getByRole('button', { name: 'Seal hash on-chain' }).click();
    await signReview(page, 'Sign and seal guide', 'Guide sealed');
    v = (await vault(wallet.address))!;
    assert.equal(Buffer.from(v.data.guideHash).toString('hex'), createHash('sha256').update(GUIDE).digest('hex'));

    // Let the timer run out; the two demo heirs claim from the wallet's vault.
    client.surfnet.timeTravelToTimestamp((Number(v.data.lastHeartbeat) + 90 + 30 + 5) * 1000);
    for (const heir of ['Heir A', 'Heir B']) {
      await page.getByRole('button', { name: heir, exact: true }).click();
      await page.getByRole('button', { name: "My wallet's vault" }).click();
      await page.getByRole('button', { name: 'Review claim with Claude' }).click();
      await signReview(page, 'Sign and claim', 'Share claimed');
      // USDC next to SOL: the demo heir claims and pays for it.
      const heirSheet = page.locator('[data-usdc="heir"]');
      await heirSheet.getByText('Your USDC share is ready').waitFor();
      if (heir === 'Heir A') await shot(page, heirSheet, 'usdc-heir-ready.png');
      await heirSheet.getByRole('button', { name: 'Review USDC claim with Claude' }).click();
      await signReview(page, 'Sign and claim USDC', 'USDC claimed');
      await heirSheet.getByText('You have claimed your USDC').waitFor();
      if (heir === 'Heir B') await shot(page, heirSheet, 'usdc-heir-claimed.png');
    }
    assert.equal((await vault(wallet.address))!.data.status, VaultStatus.Settled);
    assert.equal(await usdcOf(personas.addr.heirA), 6_000_000n, 'Heir A: 60% of 10 USDC');
    assert.equal(await usdcOf(personas.addr.heirB), 4_000_000n, 'Heir B: the rest');

    // Back as the wallet: close the settled vault and get the rent back.
    await page.getByRole('button', { name: 'My wallet', exact: true }).click();
    await page.getByRole('button', { name: 'Review close with Claude' }).click();
    await signReview(page, 'Sign and close', 'Vault closed');
    assert.equal(await vault(wallet.address), null);

    const reqs = heirloomRequests(wallet);
    assert.equal(reqs.length, 7, 'create, deposit, withdraw, USDC deposit, check-in, guide, close');
    assert.equal((await readTokenAccount(client.rpc, vaultUsdc)).exists, false, 'close took the token side with it');
    assert.ok(reqs.every((r) => r.feature === 'solana:signTransaction' && r.accountKeys[0] === wallet.address));
  } finally {
    await close();
  }
});

test('USDC in the app: a held close-out, a pending amount the heir collects, then the close', async () => {
  const personas = await makePersonas();
  const signer = (id: string) => createKeyPairSignerFromPrivateKeyBytes(Buffer.from(personas.seeds[id], 'base64'));
  const [owner, heirA, heirB] = await Promise.all([signer('owner'), signer('heirA'), signer('heirB')]);
  const third = await generateKeyPairSigner();
  client.surfnet.fundSol(third.address, SOL);
  const send = (ixs: Instruction[]) => client.sendTransaction(ixs);
  // Set up through the app's own helpers: 50/30/20, 10 USDC in the vault.
  await send([
    await ixInitialize({ owner, heirs: [{ key: heirA.address, shareBps: 5000 }, { key: heirB.address, shareBps: 3000 }, { key: third.address, shareBps: 2000 }], intervalSecs: 60, graceSecs: 0, guardian: null }),
    await ixDeposit(owner, BigInt(SOL / 10)),
  ]);
  client.surfnet.fundToken(owner.address, USDC_MINT, 10_000_000);
  await send([await ixTokenDeposit(owner, 10_000_000n)]);
  const v0 = (await vault(owner.address))!;
  client.surfnet.timeTravelToTimestamp((Number(v0.data.lastHeartbeat) + 61) * 1000);
  // Everyone claims SOL (settled); A claims USDC; B claims USDC to another account; the third heir never claims USDC.
  for (const h of [heirA, heirB, third]) await send([await ixClaim(h, owner.address)]);
  await send(await ixsTokenClaim(heirA, owner.address));
  const other = await generateKeyPairSigner();
  client.surfnet.fundToken(other.address, USDC_MINT, 0);
  await send([await ixTokenClaimTo(heirB, owner.address, await usdcAccount(other.address))]);
  assert.equal((await vault(owner.address))!.data.status, VaultStatus.Settled);

  const { page, close } = await openApp('signTransaction', personas);
  try {
    // The owner's close-out is held up, in plain words, while the third heir's 2 USDC is unclaimed.
    const closeSheet = page.locator('section.sheet', { hasText: 'Close the settled vault' });
    await closeSheet.locator('[data-close="held"]').getByText('for heirs who have not claimed').waitFor();
    assert.ok(await closeSheet.getByRole('button', { name: 'Review close with Claude' }).isDisabled());
    await shot(page, closeSheet, 'usdc-close-held.png');

    // A year after the first USDC claim the sweep shares the 2 USDC between A and B (5:3);
    // B's 0.75 waits because B's own USDC account does not exist.
    const u = await fetchUsdc(client.rpc, owner.address, true);
    client.surfnet.timeTravelToTimestamp((Number(u.record!.firstClaimAt) + 365 * 24 * 3600 + 5) * 1000);
    await send([await ixTokenSweep(owner.address, [heirA.address, heirB.address])]);
    assert.equal((await fetchUsdc(client.rpc, owner.address, true)).record!.pending[1], 750_000n);

    await page.getByRole('button', { name: 'Heir B', exact: true }).click();
    const heirSheet = page.locator('[data-usdc="heir"]');
    await heirSheet.getByText('USDC waiting for you').waitFor();
    await shot(page, heirSheet, 'usdc-heir-pending.png');
    await heirSheet.getByRole('button', { name: 'Review collect with Claude' }).click();
    await signReview(page, 'Sign and collect', 'USDC collected');
    assert.equal(await usdcOf(heirB.address), 750_000n);

    // Now the close goes through: the token side closes first, in the same transaction.
    await page.getByRole('button', { name: 'Owner', exact: true }).click();
    await closeSheet.locator('[data-close="held"]').waitFor({ state: 'detached' });
    await closeSheet.getByRole('button', { name: 'Review close with Claude' }).click();
    await page.locator('section.review').getByText('close_token_vault, then close_settled').waitFor();
    await signReview(page, 'Sign and close', 'Vault closed');
    assert.equal(await vault(owner.address), null);
  } finally {
    await close();
  }
});

test('the same wallet signs as guardian and as heir of someone else\'s vault', async () => {
  const personas = await makePersonas();
  const { page, wallet, close } = await openApp('signTransaction', personas);
  try {
    await connect(page, wallet, false);
    // The demo Owner names the wallet as heir 2 and as guardian.
    await page.getByRole('button', { name: 'Name my wallet as heir 2' }).click();
    await page.locator('label.field', { hasText: 'Guardian' }).locator('select').selectOption('wallet');
    await page.getByRole('button', { name: 'Review with Claude' }).click();
    await signReview(page, 'Sign and create vault', 'Vault created');
    let v = (await vault(personas.addr.owner))!;
    assert.equal(v.data.heirs[1].key, wallet.address);
    assert.equal(v.data.guardian.__option === 'Some' && v.data.guardian.value, wallet.address);
    assert.equal(heirloomRequests(wallet).length, 0, 'the demo Owner signed the creation');

    await page.getByRole('button', { name: 'My wallet', exact: true }).click();
    await page.getByRole('button', { name: "Demo Owner's vault" }).click();
    await page.getByLabel('Delay the unlock by (minutes)').fill('1');
    await page.getByRole('button', { name: 'Review pause with Claude' }).click();
    await signReview(page, 'Sign pause', 'Unlock delayed');
    v = (await vault(personas.addr.owner))!;
    assert.equal(v.data.pausesUsed, 1);

    const unlock = Math.max(Number(v.data.lastHeartbeat) + 90 + 30, Number(v.data.pausedUntil));
    client.surfnet.timeTravelToTimestamp((unlock + 5) * 1000);
    const b0 = (await client.rpc.getBalance(wallet.address).send()).value;
    await page.getByRole('button', { name: 'Review claim with Claude' }).click();
    await signReview(page, 'Sign and claim', 'Share claimed');
    const b1 = (await client.rpc.getBalance(wallet.address).send()).value;
    v = (await vault(personas.addr.owner))!;
    assert.equal(v.data.claimedBitmap, 0b10);
    // 40% of 0.2 SOL, minus the wallet's own fee (5000 lamports).
    assert.equal(b1 - b0, 80_000_000n - 5_000n);

    const reqs = heirloomRequests(wallet);
    assert.equal(reqs.length, 2, 'guardian_pause, claim');
  } finally {
    await close();
  }
});

test('a wallet that only offers signAndSendTransaction can create and cancel', async () => {
  const personas = await makePersonas();
  const { page, wallet, close } = await openApp('signAndSendOnly', personas);
  try {
    await connect(page, wallet);
    await page.getByRole('button', { name: 'Review with Claude' }).click();
    await signReview(page, 'Sign and create vault', 'Vault created');
    assert.equal((await vault(wallet.address))!.data.owner, wallet.address);

    await page.getByRole('button', { name: 'Close vault' }).click();
    await signReview(page, 'Sign and close', 'Done');
    assert.equal(await vault(wallet.address), null);

    const reqs = heirloomRequests(wallet);
    assert.equal(reqs.length, 2);
    assert.ok(reqs.every((r) => r.feature === 'solana:signAndSendTransaction'));
  } finally {
    await close();
  }
});

test('the e-mail check-in link: the wallet signs the heartbeat, the relay pays the fee', async () => {
  const personas = await makePersonas();
  const { page, wallet, close } = await openApp('signTransaction', personas);
  try {
    await connect(page, wallet);
    await page.getByRole('button', { name: 'Review with Claude' }).click();
    await signReview(page, 'Sign and create vault', 'Vault created');
    const before = Number((await vault(wallet.address))!.data.lastHeartbeat);
    client.surfnet.timeTravelToTimestamp((before + 40) * 1000);

    // What the reminder e-mail job would do, through the test-server button: a one-time link
    // bound to this owner.
    const sol0 = (await client.rpc.getBalance(wallet.address).send()).value;
    const relay0 = (await client.rpc.getBalance(relaySigner.address).send()).value;
    await page.goto(BASE + '/checkin');
    const make = page.getByRole('button', { name: 'Make a test check-in link' });
    await make.or(page.getByRole('button', { name: 'Use my wallet' })).first().waitFor();
    if (!(await make.isVisible())) {
      await page.getByRole('button', { name: 'Use my wallet' }).click();
      await page.getByRole('button', { name: wallet.name }).click();
    }
    await make.click();
    await page.waitForURL(/\/checkin\?n=/);
    await page.getByText('Vault owner').waitFor();
    const sign = page.getByRole('button', { name: 'Sign check-in' });
    const useWallet = page.getByRole('button', { name: 'Use my wallet' });
    await sign.or(useWallet).or(page.locator('.error')).first().waitFor();
    if (await page.locator('.error').isVisible()) throw new Error(await page.locator('main').innerText());
    if (!(await sign.isVisible())) {
      await page.getByRole('button', { name: 'Use my wallet' }).click();
      await page.getByRole('button', { name: wallet.name }).click();
    }
    await page.getByRole('button', { name: 'Sign check-in' }).click();
    await page.getByText('Checked in. The timer starts over from now.').waitFor();

    assert.ok(Number((await vault(wallet.address))!.data.lastHeartbeat) >= before + 40, 'timer moved');
    assert.equal((await client.rpc.getBalance(wallet.address).send()).value, sol0, 'the owner paid nothing');
    assert.equal(relay0 - (await client.rpc.getBalance(relaySigner.address).send()).value, 10_000n, 'the relay paid the fee');
    const last = heirloomRequests(wallet).at(-1)!;
    assert.equal(last.feature, 'solana:signTransaction');
    assert.equal(last.accountKeys[0], relaySigner.address, 'fee payer is the relay, not the wallet');

    // The same link again: refused.
    await page.reload();
    await page.getByText('This check-in link was already used.').waitFor();
  } finally {
    await close();
  }
});
