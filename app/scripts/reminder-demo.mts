// Local only. Surfpool advances the clock between scheduled checks instead of waiting.
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  address,
  appendTransactionMessageInstructions,
  createClient,
  createTransactionMessage,
  fetchEncodedAccount,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
} from '@solana/kit';
import { surfpool } from '@solana/surfpool/kit';
import { HEIRLOOM_PROGRAM_ADDRESS, fetchVault, ixDeposit, ixHeartbeat, ixInitialize, viewVault } from '../src/lib/heirloom';
import { createRelay, MemoryNonceStore, MemoryRateLimiter } from '../src/lib/relay/service';

const client = await createClient().use(surfpool());
const { rpc, surfnet } = client;
const balance = async (key: Address) => (await rpc.getBalance(key).send()).value;

async function chainTime() {
  const clock = await fetchEncodedAccount(rpc, address('SysvarC1ock11111111111111111111111111111111'));
  assert.ok(clock.exists);
  // Clock.unix_timestamp is a little-endian i64 at offset 32.
  return Number(new DataView(clock.data.buffer, clock.data.byteOffset).getBigInt64(32, true));
}

try {
  surfnet.deploy({
    programId: HEIRLOOM_PROGRAM_ADDRESS,
    soPath: path.resolve(import.meta.dirname, '../../target/deploy/heirloom.so'),
  });
  const owner = await generateKeyPairSigner();
  const heir = await generateKeyPairSigner();
  const sponsor = await generateKeyPairSigner();
  for (const signer of [owner, sponsor]) surfnet.fundSol(signer.address, 2_000_000_000);
  const relay = createRelay({
    rpc,
    store: new MemoryNonceStore(),
    limiter: new MemoryRateLimiter(),
    feePayer: sponsor.keyPair,
    feePayerAddress: sponsor.address,
  });

  await client.sendTransaction([
    await ixInitialize({ owner, heirs: [{ key: heir.address, shareBps: 10_000 }], intervalSecs: 90, graceSecs: 30 }),
    await ixDeposit(owner, 100_000_000n),
  ]);
  async function readVault() {
    const vault = await fetchVault(rpc, owner.address);
    assert.ok(vault);
    return vault;
  }
  const initial = await readVault();
  const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(initial.dataLength)).send();
  const start = Number(initial.data.lastHeartbeat);
  const original = viewVault(initial, rent, start);
  console.log(`Created local vault ${initial.address}. Check-in due in ${original.dueAt - start} seconds.`);

  const mailbox: { to: string; subject: string; body: string }[] = [];
  let remindedFor: number | undefined;
  async function checkReminders() {
    const vault = await readVault();
    const now = await chainTime();
    const { phase, dueAt } = viewVault(vault, rent, now);
    if (phase !== 'active' || dueAt - now > 30 || remindedFor === dueAt) return;
    const link = await relay.issueLink(vault.data.owner);
    assert.ok(link, 'Relay refused to issue a link');
    mailbox.push({
      to: 'owner@example.invalid',
      subject: 'Your Heirloom check-in is due soon',
      body: `Check in by ${new Date(dueAt * 1000).toISOString()} with your wallet.\nhttp://127.0.0.1/checkin?n=${link.nonce}`,
    });
    remindedFor = dueAt;
  }

  // Simulate a job running every 15 seconds for this vault.
  for (let elapsed = 15; elapsed <= 75; elapsed += 15) {
    surfnet.timeTravelToTimestamp((start + elapsed) * 1000);
    await checkReminders();
    assert.equal(mailbox.length, elapsed < 60 ? 0 : 1, `Unexpected reminder count at +${elapsed}s`);
    console.log(`Scheduled check at +${elapsed}s. Mock mailbox count = ${mailbox.length}`);
  }

  // The wallet gets the nonce only from the e-mail. No HTTP or mail server is involved.
  const mail = mailbox[0];
  console.log(`Mock e-mail to ${mail.to}\n${mail.subject}\n${mail.body.replace(/\?n=.*/, '?n=[redacted]')}`);
  const url = new URL(mail.body.split('\n')[1]);
  assert.equal(url.pathname, '/checkin');
  const nonce = url.searchParams.get('n');
  assert.ok(nonce);
  const info = await relay.info(nonce);
  assert.ok(info.ok);
  assert.equal(info.owner, owner.address);
  assert.equal(info.vault, initial.address);
  assert.equal(info.feePayer, sponsor.address);

  const signCheckin = async () => {
    const { value: latest } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const heartbeat = await ixHeartbeat(owner, info.owner);
    const message = pipe(
      createTransactionMessage({ version: 'legacy' }),
      (m) => setTransactionMessageFeePayer(info.feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
      (m) => appendTransactionMessageInstructions([heartbeat], m),
    );
    return getBase64EncodedWireTransaction(await partiallySignTransactionMessageWithSigners(message));
  };
  const ownerBefore = await balance(owner.address);
  const sponsorBefore = await balance(sponsor.address);
  const signedAt = await chainTime();
  const result = await relay.submit(nonce, await signCheckin(), '127.0.0.1');
  assert.ok(result.ok, JSON.stringify(result));
  const updated = await readVault();
  const restarted = viewVault(updated, rent, await chainTime());
  assert.ok(updated.data.lastHeartbeat >= BigInt(signedAt));
  assert.ok(restarted.dueAt > original.dueAt && restarted.unlockAt > original.unlockAt);
  assert.equal(restarted.phase, 'active');
  const sponsorAfter = await balance(sponsor.address);
  const fee = sponsorBefore - sponsorAfter;
  assert.equal(fee, 10_000n);
  assert.equal(await balance(owner.address), ownerBefore);
  console.log(`Owner signed and paid 0 lamports. Relay paid ${fee} lamports.`);
  console.log(`Check-in deadline moved from ${original.dueAt} to ${restarted.dueAt}.`);

  // At the former unlock time the owner should still have an active vault.
  surfnet.timeTravelToTimestamp(original.unlockAt * 1000);
  const now = await chainTime();
  assert.ok(now >= original.unlockAt);
  assert.equal(viewVault(await readVault(), rent, now).phase, 'active');
  console.log('Vault still active at the original unlock time.');

  // Retry with a new signature so transaction deduplication cannot mask a reused link.
  const used = { ok: false, status: 410, error: 'This check-in link was already used.' };
  assert.deepEqual(await relay.info(nonce), used);
  assert.deepEqual(await relay.submit(nonce, await signCheckin(), '127.0.0.1'), used);
  assert.equal((await readVault()).data.lastHeartbeat, updated.data.lastHeartbeat);
  assert.equal(await balance(sponsor.address), sponsorAfter);
  assert.equal(await balance(owner.address), ownerBefore);
  console.log('Replay refused (410). Heartbeat and balances unchanged.');
} finally {
  surfnet.stop();
}
