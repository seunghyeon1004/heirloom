// Full devnet scenario against the deployed program, through the same helpers the app uses:
// create a vault, deposit, wait out the 60 s demo interval, claim (one heir through a
// funded recipient because its share is below an empty wallet's rent), settle, close.
//
// Usage (devnet only; the owner/payer is a throwaway keypair you fund first, about 0.02 SOL):
//   solana-keygen new --no-bip39-passphrase -o <payer.json>
//   npx tsx scripts/devnet-scenario.mts <payer.json>
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createKeyPairSignerFromBytes, generateKeyPairSigner } from '@solana/kit';
import { rpc, sendAndConfirm, simulate, chainNow } from '../src/lib/tx';
import { fetchVault, ixInitialize, ixDeposit, ixClaim, ixCloseSettled, VaultStatus, vaultAddress } from '../src/lib/heirloom';
import { RPC_URL } from '../src/lib/config';

const [file] = process.argv.slice(2);
assert.ok(RPC_URL.includes('devnet'), 'devnet only');

const owner = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(file, 'utf8'))));
const heirA = await generateKeyPairSigner(); // empty wallet, 99.99%
const heirB = await generateKeyPairSigner(); // empty wallet, 0.01%
const bal = async (a: string) => (await retry(() => rpc.getBalance(a as never, { commitment: 'confirmed' }).send())).value;
const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// The public devnet RPC rate-limits (429); retry reads and sends with backoff.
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

log(`owner ${owner.address}  vault ${await vaultAddress(owner.address)}`);
let sig = await sendAndConfirm(owner, [
  await ixInitialize({
    owner,
    heirs: [
      { key: heirA.address, shareBps: 9_999 },
      { key: heirB.address, shareBps: 1 },
    ],
    intervalSecs: 60,
    graceSecs: 0,
    guardian: null,
  }),
  await ixDeposit(owner, 10_000_000n),
]);
log(`initialize + deposit 0.01 SOL: ${sig}`);
let v = (await fetchVault(rpc, owner.address))!;
const rentMin = await rpc.getMinimumBalanceForRentExemption(BigInt(v.dataLength)).send();
assert.equal(v.lamports - rentMin, 10_000_000n);

// Locked before the interval passes.
let sim = await simulate(owner, [await ixClaim(heirA, owner.address)]);
assert.ok(!sim.ok && sim.error?.startsWith('StillLocked'), sim.error ?? 'claim should be locked');
log('claim before unlock: StillLocked (simulated)');

const unlock = Number(v.data.lastHeartbeat) + 60;
while ((await retry(chainNow)) < unlock + 2) await sleep(10_000);
log('demo interval passed');

// Heir B's 1_000 lamports cannot go to its own empty wallet: clear error, then a funded recipient.
sim = await simulate(owner, [await ixClaim(heirB, owner.address)]);
assert.ok(!sim.ok && sim.error?.startsWith('RecipientNotRentExempt'), sim.error ?? 'expected RecipientNotRentExempt');
log('claim to empty wallet: RecipientNotRentExempt (simulated)');
const o0 = await bal(owner.address);
sig = await sendAndConfirm(owner, [await ixClaim(heirB, owner.address, owner.address)]);
log(`heir B claims to a funded recipient (the owner wallet, also fee payer): ${sig}`);
assert.equal((await bal(owner.address)) - o0 + 10_000n, 1_000n); // +1_000 share, -10_000 fee (2 signatures)

sig = await sendAndConfirm(owner, [await ixClaim(heirA, owner.address)]);
log(`heir A claims (last, settles): ${sig}`);
assert.equal(await bal(heirA.address), 9_999_000n);
v = (await fetchVault(rpc, owner.address))!;
assert.equal(v.data.status, VaultStatus.Settled);
assert.equal(v.lamports, rentMin);

const o1 = await bal(owner.address);
sig = await sendAndConfirm(owner, [await ixCloseSettled(owner.address)]);
log(`close_settled: ${sig}`);
assert.equal((await bal(owner.address)) - o1 + 5_000n, rentMin);
assert.equal(await fetchVault(rpc, owner.address), null);
log('scenario passed: create, deposit, lock, unlock, claim with recipient, settle, close');
