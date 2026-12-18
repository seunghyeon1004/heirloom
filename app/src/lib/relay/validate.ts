// Check-in relay, part 1: decide whether a partially signed transaction is exactly one owner
// heartbeat that the relay may pay for. Pure: no network, no secrets, no server-only imports,
// so the abuse tests run it directly.
//
// The only shape accepted (legacy message, nothing else):
//   accounts  [feePayer (writable signer), owner (readonly signer), vault (writable), program]
//   header    2 signers, 1 readonly signer, 1 readonly non-signer
//   one instruction: program = Heirloom, data = the heartbeat discriminator, accounts [owner, vault]
//   signatures: owner's present and valid over the message bytes, fee payer's still empty
// Anything else (an extra instruction, a compute-budget instruction, lookup tables, another
// program, another vault, another signer, the fee payer inside the instruction) is refused.
import {
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  verifySignature,
  type Address,
  type SignatureBytes,
  type Transaction,
} from '@solana/kit';
import { HEARTBEAT_DISCRIMINATOR, HEIRLOOM_PROGRAM_ADDRESS } from '../../generated';

export type CheckinExpectation = {
  feePayer: Address;
  owner: Address;
  vault: Address;
  programId?: Address;
};

export type Validated = { ok: true; transaction: Transaction; blockhash: string } | { ok: false; reason: string };

const fail = (reason: string): Validated => ({ ok: false, reason });

function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export async function validateCheckinTransaction(wire: Uint8Array, want: CheckinExpectation): Promise<Validated> {
  const programId = want.programId ?? HEIRLOOM_PROGRAM_ADDRESS;
  if (want.feePayer === want.owner) return fail('fee payer cannot be the owner');
  if (wire.length > 1232) return fail('transaction too large');
  let tx: Transaction;
  try {
    tx = getTransactionDecoder().decode(wire);
  } catch {
    return fail('not a transaction');
  }
  let msg;
  try {
    msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  } catch {
    return fail('message does not decode');
  }
  if (msg.version !== 'legacy') return fail('only legacy messages are relayed (no lookup tables)');
  if (!('instructions' in msg)) return fail('unexpected message layout');

  const keys = msg.staticAccounts.map(String);
  const expectedKeys = [want.feePayer, want.owner, want.vault, programId];
  if (keys.length !== 4 || !expectedKeys.every((k, i) => keys[i] === k)) {
    return fail('accounts must be exactly [fee payer, owner, vault, Heirloom]');
  }
  const h = msg.header;
  if (h.numSignerAccounts !== 2 || h.numReadonlySignerAccounts !== 1 || h.numReadonlyNonSignerAccounts !== 1) {
    return fail('signer layout must be the relay fee payer plus the owner');
  }
  if (msg.instructions.length !== 1) return fail('exactly one instruction is allowed');
  const ix = msg.instructions[0];
  if (ix.programAddressIndex !== 3) return fail('the instruction must call Heirloom');
  const idx = ix.accountIndices ?? [];
  if (idx.length !== 2 || idx[0] !== 1 || idx[1] !== 2) return fail('heartbeat accounts must be [owner, vault]');
  if (!ix.data || !sameBytes(ix.data, HEARTBEAT_DISCRIMINATOR)) return fail('only the heartbeat instruction is relayed');

  const sigs = tx.signatures as Record<string, SignatureBytes | null>;
  const sigKeys = Object.keys(sigs);
  if (sigKeys.length !== 2 || !(want.feePayer in sigs) || !(want.owner in sigs)) return fail('unexpected signer set');
  if (sigs[want.feePayer]) return fail('fee payer slot must be empty');
  const ownerSig = sigs[want.owner];
  if (!ownerSig) return fail('the owner has not signed');
  const ok = await verifySignature(await getPublicKeyFromAddress(want.owner), ownerSig, tx.messageBytes).catch(() => false);
  if (!ok) return fail('owner signature is not valid for this message');
  return { ok: true, transaction: tx, blockhash: String(msg.lifetimeToken) };
}
