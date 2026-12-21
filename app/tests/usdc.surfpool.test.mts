// USDC end to end through the app's own helpers (src/lib/usdc.ts) on an embedded Surfpool
// surfnet with the branch binary: deposit, withdraw, a two-heir split, a pending amount the
// heir collects later, and close-out with third-party dust.
// Run: npm run test:surfpool   (after `anchor build` at the repo root)
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createClient, generateKeyPairSigner, type Instruction, type KeyPairSigner } from '@solana/kit';
import { surfpool } from '@solana/surfpool/kit';
import { HEIRLOOM_PROGRAM_ADDRESS, USDC_MINT, VaultStatus, fetchVault, ixClaim, ixDeposit, ixInitialize, vaultAddress } from '../src/lib/heirloom';
import {
  closeOut,
  fetchUsdc,
  ixTokenDeposit,
  ixTokenSweep,
  ixTokenWithdraw,
  ixTokenClaimTo,
  ixsTokenClaim,
  programHasTokens,
  readTokenAccount,
  tokenPayout,
  usdcAccount,
} from '../src/lib/usdc';
import { installUsdcMint } from './support/usdc-mint.mjs';

const client = await createClient().use(surfpool());
after(() => client.surfnet.stop());
client.surfnet.deploy({
  programId: HEIRLOOM_PROGRAM_ADDRESS,
  soPath: path.resolve(import.meta.dirname, '../../target/deploy/heirloom.so'),
});
await installUsdcMint(client.surfnet);

const SOL = 1_000_000_000;
const USDC = 1_000_000n;
const YEAR = 365 * 24 * 3600;
const send = (ixs: Instruction[]) => client.sendTransaction(ixs);
const bal = async (owner: string) => (await readTokenAccount(client.rpc, await usdcAccount(owner as never))).amount;

async function vaultWith(heirs: { key: KeyPairSigner; bps: number }[]) {
  const owner = await generateKeyPairSigner();
  client.surfnet.fundSol(owner.address, 5 * SOL);
  for (const h of heirs) client.surfnet.fundSol(h.key.address, 1 * SOL);
  await send([
    await ixInitialize({ owner, heirs: heirs.map((h) => ({ key: h.key.address, shareBps: h.bps })), intervalSecs: 60, graceSecs: 0, guardian: null }),
    await ixDeposit(owner, BigInt(SOL / 10)),
  ]);
  return owner;
}

async function unlock(owner: KeyPairSigner) {
  const v = (await fetchVault(client.rpc, owner.address))!;
  client.surfnet.timeTravelToTimestamp((Number(v.data.lastHeartbeat) + 61) * 1000);
}

test('the app detects token instructions in the branch binary', async () => {
  assert.equal(await programHasTokens(client.rpc), true);
});

test('owner deposits and withdraws USDC', async () => {
  const heir = await generateKeyPairSigner();
  const owner = await vaultWith([{ key: heir, bps: 10_000 }]);
  client.surfnet.fundToken(owner.address, USDC_MINT, Number(50n * USDC));
  let u = await fetchUsdc(client.rpc, owner.address, true);
  assert.equal(u.record, null);
  assert.equal(u.vaultToken.exists, false);

  await send([await ixTokenDeposit(owner, 30n * USDC)]);
  u = await fetchUsdc(client.rpc, owner.address, true);
  assert.equal(u.vaultToken.amount, 30n * USDC);
  assert.equal(u.record?.status, VaultStatus.Active);
  assert.equal(await bal(owner.address), 20n * USDC);

  await send([await ixTokenWithdraw(owner, 12n * USDC)]);
  u = await fetchUsdc(client.rpc, owner.address, true);
  assert.equal(u.vaultToken.amount, 18n * USDC);
  assert.equal(await bal(owner.address), 32n * USDC);
});

test('two heirs split USDC 60/40, each paying for their own claim', async () => {
  const a = await generateKeyPairSigner();
  const b = await generateKeyPairSigner();
  const owner = await vaultWith([{ key: a, bps: 6000 }, { key: b, bps: 4000 }]);
  client.surfnet.fundToken(owner.address, USDC_MINT, Number(100n * USDC));
  await send([await ixTokenDeposit(owner, 100n * USDC)]);
  await unlock(owner);

  const v = (await fetchVault(client.rpc, owner.address))!.data;
  let u = await fetchUsdc(client.rpc, owner.address, true);
  assert.deepEqual(tokenPayout(v, u, 0), { kind: 'share', amount: 60n * USDC, last: false });
  const solA0 = (await client.rpc.getBalance(a.address).send()).value;
  await send(await ixsTokenClaim(a, owner.address)); // creates A's USDC account, A pays
  assert.equal(await bal(a.address), 60n * USDC);
  assert.ok((await client.rpc.getBalance(a.address).send()).value < solA0, 'heir A paid the fees and account rent');

  u = await fetchUsdc(client.rpc, owner.address, true);
  const vv = (await fetchVault(client.rpc, owner.address))!.data;
  assert.equal(vv.status, VaultStatus.Claiming, 'a USDC claim starts the claiming');
  assert.deepEqual(tokenPayout(vv, u, 1), { kind: 'share', amount: 40n * USDC, last: true });
  await send(await ixsTokenClaim(b, owner.address));
  assert.equal(await bal(b.address), 40n * USDC);
  u = await fetchUsdc(client.rpc, owner.address, true);
  assert.equal(u.record?.status, VaultStatus.Settled);
  assert.equal(u.vaultToken.amount, 0n);
});

test('an heir the sweep could not pay collects the pending amount later', async () => {
  const a = await generateKeyPairSigner();
  const b = await generateKeyPairSigner();
  const c = await generateKeyPairSigner();
  const owner = await vaultWith([{ key: a, bps: 5000 }, { key: b, bps: 3000 }, { key: c, bps: 2000 }]);
  client.surfnet.fundToken(owner.address, USDC_MINT, Number(100n * USDC));
  await send([await ixTokenDeposit(owner, 100n * USDC)]);
  await unlock(owner);
  await send(await ixsTokenClaim(a, owner.address));
  // B claims to another account it controls, so B's own USDC account does not exist yet.
  const other = await generateKeyPairSigner();
  client.surfnet.fundToken(other.address, USDC_MINT, 0);
  await send([await ixTokenClaimTo(b, owner.address, await usdcAccount(other.address))]);
  assert.equal(await bal(other.address), 30n * USDC);
  // C never claims. A year after the first USDC claim, anyone shares out C's 20 USDC.
  const u0 = await fetchUsdc(client.rpc, owner.address, true);
  client.surfnet.timeTravelToTimestamp((Number(u0.record!.firstClaimAt) + YEAR + 5) * 1000);
  await send([await ixTokenSweep(owner.address, [a.address, b.address])]);
  const u = await fetchUsdc(client.rpc, owner.address, true);
  // 20 split 5:3 between A and B: A gets 12.5, B's 7.5 waits because B has no USDC account.
  assert.equal(await bal(a.address), 50n * USDC + 12_500_000n);
  assert.equal(u.record!.pending[1], 7_500_000n);
  assert.notEqual(u.record!.status, VaultStatus.Settled);
  const v = (await fetchVault(client.rpc, owner.address))!.data;
  assert.deepEqual(tokenPayout(v, u, 1), { kind: 'pending', amount: 7_500_000n, last: true });
  // Close-out is held up and says why.
  const held = await closeOut(client.rpc, a, owner.address);
  assert.equal(held.ixs.length, 0);
  assert.match(held.blocker ?? '', /still owed to an heir/);
  // B collects (the claim creates B's USDC account first).
  await send(await ixsTokenClaim(b, owner.address));
  assert.equal(await bal(b.address), 7_500_000n);
  assert.equal((await fetchUsdc(client.rpc, owner.address, true)).record!.status, VaultStatus.Settled);
});

test('close-out with dust: held while heirs are owed USDC, then the token side closes first', async () => {
  const a = await generateKeyPairSigner();
  const owner = await vaultWith([{ key: a, bps: 10_000 }]);
  await unlock(owner);
  await send([await ixClaim(a, owner.address)]); // SOL settled, no USDC ever deposited
  assert.equal((await fetchVault(client.rpc, owner.address))!.data.status, VaultStatus.Settled);
  // A stranger sends 1 micro-USDC to the vault's USDC account.
  const vault = await vaultAddress(owner.address);
  client.surfnet.fundToken(vault, USDC_MINT, 1);
  const held = await closeOut(client.rpc, a, owner.address);
  assert.equal(held.ixs.length, 0);
  assert.match(held.blocker ?? '', /no heir has claimed USDC yet/);
  // The heir claims it (creating the token record, paid by the heir), then anyone can close out.
  await send(await ixsTokenClaim(a, owner.address));
  assert.equal(await bal(a.address), 1n);
  const out = await closeOut(client.rpc, a, owner.address);
  assert.equal(out.blocker, null);
  assert.equal(out.ixs.length, 2, 'close_token_vault goes first');
  await send(out.ixs);
  assert.equal(await fetchVault(client.rpc, owner.address), null, 'vault closed');
  assert.equal((await fetchUsdc(client.rpc, owner.address, true)).vaultToken.exists, false);
});
