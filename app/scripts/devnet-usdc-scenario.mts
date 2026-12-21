// USDC scenario on devnet against the deployed program, through the same helpers the app uses:
// create a vault, deposit SOL and USDC, withdraw some USDC, wait out the 60 s demo interval,
// two heirs claim USDC 60/40 (each paying for their own claim) and SOL, then the token side
// and the vault are closed in one transaction.
//
// Usage (devnet only; the owner is a throwaway keypair holding about 0.1 SOL and 10 devnet USDC
// from https://faucet.circle.com):
//   npx tsx scripts/devnet-usdc-scenario.mts <owner.json>
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createKeyPairSignerFromBytes, generateKeyPairSigner, lamports } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import { rpc, sendAndConfirm, chainNow } from '../src/lib/tx';
import { fetchVault, ixInitialize, ixDeposit, ixClaim, vaultAddress } from '../src/lib/heirloom';
import { programHasTokens, usdcAccount, readTokenAccount, ixTokenDeposit, ixTokenWithdraw, ixsTokenClaim, closeOut, formatUsdc } from '../src/lib/usdc';
import { RPC_URL } from '../src/lib/config';

const [file] = process.argv.slice(2);
assert.ok(RPC_URL.includes('devnet'), 'devnet only');
const owner = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(file, 'utf8'))));
const heirA = await generateKeyPairSigner();
const heirB = await generateKeyPairSigner();
const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function retry<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 8 || !String((e as { context?: { message?: string } }).context?.message ?? e).includes('Too Many')) throw e;
      await sleep(2_000 * (i + 1));
    }
  }
}
const usdc = async (who: string) => (await retry(async () => readTokenAccount(rpc, await usdcAccount(who as never)))).amount;

assert.ok(await programHasTokens(rpc), 'the deployed program has no token instructions');
log('deployed program has the token instructions');
const start = await usdc(owner.address);
assert.ok(start >= 10_000_000n, `owner needs 10 devnet USDC, has ${formatUsdc(start)}`);
const vault = await vaultAddress(owner.address);
log(`owner ${owner.address}  vault ${vault}  owner USDC ${formatUsdc(start)}`);

let sig = await sendAndConfirm(owner, [
  await ixInitialize({
    owner,
    heirs: [
      { key: heirA.address, shareBps: 6_000 },
      { key: heirB.address, shareBps: 4_000 },
    ],
    intervalSecs: 60,
    graceSecs: 0,
    guardian: null,
  }),
  await ixDeposit(owner, 10_000_000n),
  getTransferSolInstruction({ source: owner, destination: heirA.address, amount: lamports(10_000_000n) }),
  getTransferSolInstruction({ source: owner, destination: heirB.address, amount: lamports(10_000_000n) }),
]);
log(`initialize + deposit 0.01 SOL + fund both heirs for fees: ${sig}`);

sig = await sendAndConfirm(owner, [await ixTokenDeposit(owner, 10_000_000n)]);
log(`token_deposit 10 USDC: ${sig}`);
assert.equal(await usdc(vault), 10_000_000n);
sig = await sendAndConfirm(owner, [await ixTokenWithdraw(owner, 1_000_000n)]);
log(`token_withdraw 1 USDC: ${sig}`);
assert.equal(await usdc(vault), 9_000_000n);
assert.equal(await usdc(owner.address), start - 9_000_000n);

const v = (await fetchVault(rpc, owner.address))!;
const unlock = Number(v.data.lastHeartbeat) + 60;
while ((await retry(chainNow)) < unlock + 2) await sleep(10_000);
log('demo interval passed');

sig = await sendAndConfirm(heirA, await ixsTokenClaim(heirA, owner.address));
log(`heir A token_claim (pays for it): ${sig}`);
assert.equal(await usdc(heirA.address), 5_400_000n);
sig = await sendAndConfirm(heirB, await ixsTokenClaim(heirB, owner.address));
log(`heir B token_claim (pays for it, last): ${sig}`);
assert.equal(await usdc(heirB.address), 3_600_000n);
assert.equal(await usdc(vault), 0n);
log('USDC split 5.4 / 3.6 of 9, vault token account empty');

sig = await sendAndConfirm(heirA, [await ixClaim(heirA, owner.address)]);
log(`heir A claims SOL: ${sig}`);
sig = await sendAndConfirm(heirB, [await ixClaim(heirB, owner.address)]);
log(`heir B claims SOL (last, settles): ${sig}`);

const out = await closeOut(rpc, owner, owner.address);
assert.equal(out.blocker, null, out.blocker ?? '');
assert.equal(out.ixs.length, 2);
sig = await sendAndConfirm(owner, out.ixs);
log(`close_token_vault + close_settled in one transaction: ${sig}`);
assert.equal(await fetchVault(rpc, owner.address), null);
log('scenario passed: USDC deposit, withdraw, 60/40 claims paid by the heirs, SOL claims, close-out');
