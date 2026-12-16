// Devnet helper for the video takes. Reads the throwaway demo wallets from raw/personas.json
// (gitignored, never printed) and prints only public addresses, balances and signatures.
//   npx tsx video-kit/devnet.mts status          # addresses, balances, vault state
//   npx tsx video-kit/devnet.mts close           # close_settled for the demo owner's vault
//   npx tsx video-kit/devnet.mts sweep-to-owner  # move the heirs' test SOL back to the owner
//   npx tsx video-kit/devnet.mts prep            # owner gives each heir 0.01 SOL for claim fees
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKeyPairSignerFromPrivateKeyBytes, address, lamports } from '../app/node_modules/@solana/kit/dist/index.node.mjs';
import { getTransferSolInstruction } from '../app/node_modules/@solana-program/system/dist/src/index.mjs';
import { rpc, sendAndConfirm } from '../app/src/lib/tx';
import { fetchVault, ixCloseSettled, vaultAddress, formatSol } from '../app/src/lib/heirloom';
import { RPC_URL } from '../app/src/lib/config';

if (!RPC_URL.includes('devnet')) throw new Error('devnet only');
const KIT = path.dirname(fileURLToPath(import.meta.url));
const seeds: Record<string, string> = JSON.parse(readFileSync(path.join(KIT, 'raw/personas.json'), 'utf8'));
const w: Record<string, Awaited<ReturnType<typeof createKeyPairSignerFromPrivateKeyBytes>>> = {};
for (const [id, s] of Object.entries(seeds)) w[id] = await createKeyPairSignerFromPrivateKeyBytes(Uint8Array.from(Buffer.from(s, 'base64')));
const bal = async (a: string) => (await rpc.getBalance(a as never, { commitment: 'confirmed' }).send()).value;

const cmd = process.argv[2] ?? 'status';
if (cmd === 'status') {
  for (const [id, s] of Object.entries(w)) console.log(id.padEnd(9), s.address, formatSol(await bal(s.address)), 'SOL');
  const v = await fetchVault(rpc, w.owner.address);
  console.log('vault', await vaultAddress(w.owner.address), v ? `status=${v.data.status} lamports=${v.lamports}` : 'none');
} else if (cmd === 'close') {
  const sig = await sendAndConfirm(w.owner, [await ixCloseSettled(w.owner.address)]);
  console.log('close_settled', sig);
} else if (cmd === 'prep') {
  for (const id of ['heirA', 'heirB']) {
    if ((await bal(w[id].address)) >= 5_000_000n) continue;
    const sig = await sendAndConfirm(w.owner, [getTransferSolInstruction({ source: w.owner, destination: address(w[id].address), amount: lamports(10_000_000n) })]);
    console.log('owner ->', id, sig);
  }
} else if (cmd === 'sweep-to-owner') {
  for (const id of ['heirA', 'heirB']) {
    const b = await bal(w[id].address);
    if (b <= 10_000n) continue;
    const sig = await sendAndConfirm(w[id], [getTransferSolInstruction({ source: w[id], destination: address(w.owner.address), amount: lamports(b - 5_000n) })]);
    console.log(id, '->owner', sig);
  }
}
