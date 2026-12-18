// Check-in relay (fee payer only): the validator's abuse cases without a network, then the
// whole service against an embedded Surfpool surfnet with a throwaway in-memory fee payer.
// Run: npm run test:surfpool   (after `anchor build` at the repo root)
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  AccountRole,
  appendTransactionMessageInstructions,
  createClient,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getTransactionEncoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit';
import { surfpool } from '@solana/surfpool/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import { HEIRLOOM_PROGRAM_ADDRESS, fetchVault, ixDeposit, ixHeartbeat, ixInitialize, ixWithdraw, ixCancel, vaultAddress } from '../src/lib/heirloom';
import { validateCheckinTransaction } from '../src/lib/relay/validate';
import { createRelay, MemoryNonceStore, MemoryRateLimiter, LIMITS } from '../src/lib/relay/service';

const SOL = 1_000_000_000;
const FAKE_BLOCKHASH = { blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi' as Blockhash, lastValidBlockHeight: 1_000n };
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111' as Address;

async function wireFor(feePayer: Address, ixs: Instruction[], lifetime = FAKE_BLOCKHASH, version: 'legacy' | 0 = 'legacy') {
  const msg = pipe(
    createTransactionMessage({ version }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const tx = await partiallySignTransactionMessageWithSigners(msg);
  return Uint8Array.from(getTransactionEncoder().encode(tx));
}

async function keyPairWithAddress() {
  const kp = await generateKeyPair();
  return { kp, address: await getAddressFromPublicKey(kp.publicKey) };
}

describe('validator: only one owner heartbeat, nothing else', async () => {
  const relay = await keyPairWithAddress();
  const owner = await generateKeyPairSigner();
  const other = await generateKeyPairSigner();
  const vault = await vaultAddress(owner.address);
  const want = { feePayer: relay.address, owner: owner.address, vault };
  const refused = async (wire: Uint8Array, why: RegExp) => {
    const v = await validateCheckinTransaction(wire, want);
    assert.equal(v.ok, false);
    assert.match((v as { reason: string }).reason, why);
  };

  test('accepts the owner-signed heartbeat with an empty fee-payer slot', async () => {
    const v = await validateCheckinTransaction(await wireFor(relay.address, [await ixHeartbeat(owner, owner.address)]), want);
    assert.equal(v.ok, true);
  });
  test('refuses an extra instruction (compute budget)', async () => {
    const cb: Instruction = { programAddress: COMPUTE_BUDGET, data: new Uint8Array([2, 0x40, 0x0d, 0x03, 0]) };
    await refused(await wireFor(relay.address, [cb, await ixHeartbeat(owner, owner.address)]), /accounts must be exactly/);
  });
  test('refuses two heartbeats', async () => {
    const hb = await ixHeartbeat(owner, owner.address);
    await refused(await wireFor(relay.address, [hb, hb]), /exactly one instruction/);
  });
  test('refuses a transfer that drains the fee payer', async () => {
    const t = getTransferSolInstruction({ source: createNoopSigner(relay.address), destination: owner.address, amount: 1n });
    await refused(await wireFor(relay.address, [t]), /accounts must be exactly/);
  });
  test('refuses another instruction of our program with the heartbeat accounts', async () => {
    const hb = await ixHeartbeat(owner, owner.address);
    const w = await ixWithdraw(owner, 1n);
    await refused(await wireFor(relay.address, [{ ...hb, data: w.data }]), /only the heartbeat/);
  });
  test('refuses a heartbeat for another vault', async () => {
    const hb = await ixHeartbeat(owner, other.address);
    await refused(await wireFor(relay.address, [hb]), /accounts must be exactly/);
  });
  test('refuses another wallet checking in its own vault on this link', async () => {
    await refused(await wireFor(relay.address, [await ixHeartbeat(other, other.address)]), /accounts must be exactly/);
  });
  test('refuses the relay key as the heartbeat signer (a vault that made the relay its heartbeat authority)', async () => {
    const hb = await ixHeartbeat(owner, owner.address);
    const asRelay = { ...hb, accounts: [{ address: relay.address, role: AccountRole.READONLY_SIGNER }, hb.accounts[1]] };
    await refused(await wireFor(relay.address, [asRelay as Instruction]), /accounts must be exactly/);
  });
  test('refuses a transaction the owner did not sign', async () => {
    const hb = await ixHeartbeat(owner, owner.address);
    const unsigned = { ...hb, accounts: [{ address: owner.address, role: AccountRole.READONLY_SIGNER }, hb.accounts[1]] };
    await refused(await wireFor(relay.address, [unsigned as Instruction]), /has not signed/);
  });
  test('refuses a forged owner signature', async () => {
    const wire = await wireFor(relay.address, [await ixHeartbeat(owner, owner.address)]);
    wire[1 + 64 + 5] ^= 0xff; // flip a byte inside the owner's signature
    await refused(wire, /signature is not valid/);
  });
  test('refuses a message changed after signing', async () => {
    const wire = await wireFor(relay.address, [await ixHeartbeat(owner, owner.address)]);
    // Layout: count, 2 signatures, 3-byte header, account count, 4 keys, then the blockhash.
    wire[1 + 128 + 3 + 1 + 128 + 3] ^= 0x01;
    await refused(wire, /signature is not valid/);
  });
  test('refuses a v0 message', async () => {
    await refused(await wireFor(relay.address, [await ixHeartbeat(owner, owner.address)], FAKE_BLOCKHASH, 0), /only legacy/);
  });
  test('refuses a transaction where the owner is the fee payer', async () => {
    await refused(await wireFor(owner.address, [await ixHeartbeat(owner, owner.address)]), /accounts must be exactly|signer layout/);
  });
  // Byte layout of the accepted wire: 1 signature count, 2 x 64 signature bytes, then the message:
  // 3 header bytes, 1 account count, 4 x 32 keys, 32 blockhash, 1 instruction count, program index,
  // 1 account-index count, 2 account indices, 1 data length, 8 data bytes.
  const MSG = 1 + 128;
  const IX = MSG + 3 + 1 + 128 + 32 + 1;
  const tampered = async (at: number, value: number) => {
    const wire = await wireFor(relay.address, [await ixHeartbeat(owner, owner.address)]);
    wire[at] = value;
    return wire;
  };
  test('refuses a header that makes the owner writable', async () => {
    await refused(await tampered(MSG + 1, 0), /signer layout/);
  });
  test('refuses an instruction pointing at another program index', async () => {
    await refused(await tampered(IX, 2), /must call Heirloom/);
  });
  test('refuses swapped heartbeat accounts', async () => {
    const wire = await tampered(IX + 2, 2);
    wire[IX + 3] = 1;
    await refused(wire, /heartbeat accounts/);
  });
  test('refuses a transaction whose fee-payer slot is already filled', async () => {
    const wire = await wireFor(relay.address, [await ixHeartbeat(owner, owner.address)]);
    wire.fill(7, 1, 65);
    await refused(wire, /fee payer slot must be empty/);
  });
  test('refuses garbage', async () => {
    await refused(new Uint8Array([1, 2, 3]), /not a transaction|does not decode/);
  });
});

describe('relay service on a surfnet', async () => {
  const client = await createClient().use(surfpool());
  after(() => client.surfnet.stop());
  client.surfnet.deploy({ programId: HEIRLOOM_PROGRAM_ADDRESS, soPath: path.resolve(import.meta.dirname, '../../target/deploy/heirloom.so') });
  const fee = await keyPairWithAddress();
  client.surfnet.fundSol(fee.address, 2 * SOL);
  let clock = Date.now();
  const relay = createRelay({
    store: new MemoryNonceStore(),
    limiter: new MemoryRateLimiter(() => clock),
    rpc: client.rpc,
    feePayer: fee.kp,
    feePayerAddress: fee.address,
    now: () => clock,
  });
  const balance = async (a: Address) => (await client.rpc.getBalance(a).send()).value;

  async function newVault(): Promise<KeyPairSigner> {
    const owner = await generateKeyPairSigner();
    const heir = await generateKeyPairSigner();
    client.surfnet.fundSol(owner.address, 2 * SOL);
    await client.sendTransaction([
      await ixInitialize({ owner, heirs: [{ key: heir.address, shareBps: 10_000 }], intervalSecs: 90, graceSecs: 30 }),
      await ixDeposit(owner, BigInt(SOL / 10)),
    ]);
    return owner;
  }
  async function signedCheckin(owner: KeyPairSigner, extra: Instruction[] = []) {
    const { value } = await client.rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const wire = await wireFor(fee.address, [...extra, await ixHeartbeat(owner, owner.address)], value);
    return Buffer.from(wire).toString('base64');
  }

  test('a valid link: the owner signs, the relay pays, the timer moves', async () => {
    const owner = await newVault();
    const before = (await fetchVault(client.rpc, owner.address))!.data.lastHeartbeat;
    client.surfnet.timeTravelToTimestamp((Number(before) + 30) * 1000);
    const link = (await relay.issueLink(owner.address))!;
    const info = await relay.info(link.nonce);
    assert.equal(info.ok, true);
    const o0 = await balance(owner.address);
    const f0 = await balance(fee.address);
    const r = await relay.submit(link.nonce, await signedCheckin(owner), '1.1.1.1');
    assert.equal(r.ok, true, JSON.stringify(r));
    const after = (await fetchVault(client.rpc, owner.address))!.data.lastHeartbeat;
    assert.ok(after >= before + 30n, 'heartbeat moved');
    assert.equal(await balance(owner.address), o0, 'the owner paid nothing');
    assert.equal(f0 - (await balance(fee.address)), 10_000n, 'the relay paid two signatures');

    // Replayed link, with a freshly signed transaction: refused.
    const again = await relay.submit(link.nonce, await signedCheckin(owner), '1.1.1.1');
    assert.deepEqual(again, { ok: false, status: 410, error: 'This check-in link was already used.' });
  });

  test('wrong wallet, extra instruction and a stale blockhash are refused and cost nothing', async () => {
    const owner = await newVault();
    const stranger = await newVault();
    const link = (await relay.issueLink(owner.address))!;
    const f0 = await balance(fee.address);
    const wrong = await relay.submit(link.nonce, await signedCheckin(stranger), '1.1.1.2');
    assert.equal(wrong.ok, false);
    assert.equal((wrong as { status: number }).status, 422);
    const cb: Instruction = { programAddress: COMPUTE_BUDGET, data: new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0, 0]) };
    const extra = await relay.submit(link.nonce, await signedCheckin(owner, [cb]), '1.1.1.2');
    assert.equal((extra as { status: number }).status, 422);
    const stale = Buffer.from(await wireFor(fee.address, [await ixHeartbeat(owner, owner.address)])).toString('base64');
    const s = await relay.submit(link.nonce, stale, '1.1.1.2');
    assert.match((s as { error: string }).error, /expired/);
    assert.equal(await balance(fee.address), f0, 'refusals cost the relay nothing');
    // The link survived the refusals and still works for the real owner.
    assert.equal((await relay.submit(link.nonce, await signedCheckin(owner), '1.1.1.2')).ok, true);
  });

  test('an expired link is refused', async () => {
    const owner = await newVault();
    const link = (await relay.issueLink(owner.address))!;
    clock += LIMITS.linkTtlMs;
    const r = await relay.submit(link.nonce, await signedCheckin(owner), '1.1.1.3');
    assert.deepEqual(r, { ok: false, status: 410, error: 'This check-in link has expired.' });
    assert.equal((await relay.info(link.nonce)).ok, false);
    assert.equal((await relay.submit('no-such-link', await signedCheckin(owner), '1.1.1.3')).ok, false);
  });

  test('a vault that is no longer active is refused before the relay pays', async () => {
    const owner = await newVault();
    const link = (await relay.issueLink(owner.address))!;
    await client.sendTransaction([await ixCancel(owner)]);
    const f0 = await balance(fee.address);
    const r = await relay.submit(link.nonce, await signedCheckin(owner), '1.1.1.4');
    assert.equal((r as { status: number }).status, 422);
    assert.equal(await balance(fee.address), f0);
  });

  test('rate limits: attempts per link, relays and links per owner per day, global and per IP', async () => {
    const owner = await newVault();
    const link = (await relay.issueLink(owner.address))!;
    for (let i = 0; i < LIMITS.attemptsPerLink; i++) await relay.submit(link.nonce, 'AAAA', '1.1.1.5');
    assert.equal((await relay.submit(link.nonce, await signedCheckin(owner), '1.1.1.5') as { status: number }).status, 429);

    // Links per owner: the fourth link of the day is not issued.
    const quiet = await newVault();
    for (let i = 0; i < LIMITS.linksPerOwnerPerDay; i++) assert.ok(await relay.issueLink(quiet.address));
    assert.equal(await relay.issueLink(quiet.address), null);

    // Relays per owner, with the link limit raised so the relay limit is what stops it.
    const roomy = createRelay({
      store: new MemoryNonceStore(),
      limiter: new MemoryRateLimiter(() => clock),
      rpc: client.rpc,
      feePayer: fee.kp,
      feePayerAddress: fee.address,
      now: () => clock,
      limits: { linksPerOwnerPerDay: 10 },
    });
    const busy = await newVault();
    for (let i = 0; i < LIMITS.relaysPerOwnerPerDay; i++) {
      const l = (await roomy.issueLink(busy.address))!;
      const r = await roomy.submit(l.nonce, await signedCheckin(busy), `1.1.2.${i}`);
      assert.equal(r.ok, true, JSON.stringify(r));
    }
    const l4 = (await roomy.issueLink(busy.address))!;
    const r4 = await roomy.submit(l4.nonce, await signedCheckin(busy), '1.1.2.9');
    assert.deepEqual(r4, { ok: false, status: 429, error: 'This vault was checked in through email enough times today.' });

    // Global cap and per-IP cap.
    const tight = createRelay({
      store: new MemoryNonceStore(),
      limiter: new MemoryRateLimiter(() => clock),
      rpc: client.rpc,
      feePayer: fee.kp,
      feePayerAddress: fee.address,
      now: () => clock,
      limits: { relaysPerHourGlobal: 1, submitsPerIpPerHour: 2 },
    });
    const a = await newVault();
    const b = await newVault();
    const la = (await tight.issueLink(a.address))!;
    const lb = (await tight.issueLink(b.address))!;
    assert.equal((await tight.submit(la.nonce, await signedCheckin(a), '2.2.2.1')).ok, true);
    assert.equal(((await tight.submit(lb.nonce, await signedCheckin(b), '2.2.2.2')) as { status: number }).status, 503);
    await tight.submit('x', 'AAAA', '2.2.2.3');
    await tight.submit('x', 'AAAA', '2.2.2.3');
    assert.equal(((await tight.submit(lb.nonce, await signedCheckin(b), '2.2.2.3')) as { status: number }).status, 429);
  });

  test('an RPC failure while sending is reported and does not burn the link', async () => {
    const owner = await newVault();
    const failing = createRelay({
      store: new MemoryNonceStore(),
      limiter: new MemoryRateLimiter(() => clock),
      rpc: new Proxy(client.rpc, {
        get: (t, k) => (k === 'sendTransaction' ? () => ({ send: async () => { throw new Error('rpc down'); } }) : Reflect.get(t, k)),
      }),
      feePayer: fee.kp,
      feePayerAddress: fee.address,
      now: () => clock,
    });
    const link = (await failing.issueLink(owner.address))!;
    const r = await failing.submit(link.nonce, await signedCheckin(owner), '3.3.3.3');
    assert.equal((r as { status: number }).status, 502);
    assert.equal((await failing.info(link.nonce)).ok, true, 'the link can be used again');
  });
});
