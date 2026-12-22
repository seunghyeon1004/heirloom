// Minimal, explicit transaction pipeline: build -> simulate -> (user approves) -> sign -> send -> confirm.
// Uses a legacy message (no lookup tables needed) so every wallet and every RPC accepts it.
import {
  getBase58Decoder,
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  isTransactionModifyingSigner,
  isTransactionSendingSigner,
  signAndSendTransactionMessageWithSigners,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type TransactionSigner,
  type Signature,
  address,
  fetchEncodedAccount,
} from '@solana/kit';
import { RPC_URL } from './config';
import { makeRpc } from './rpc';

export const rpc = makeRpc(RPC_URL);

async function buildMessage(feePayer: TransactionSigner, ixs: Instruction[]) {
  const { value: latestBlockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  return pipe(
    createTransactionMessage({ version: 'legacy' }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
}


export type Simulation = {
  ok: boolean;
  error: string | null;
  logs: string[];
  unitsConsumed: number | null;
};

/** Anchor logs "Error Code: X. Error Number: N. Error Message: ..." on failure; surface it. */
function anchorError(logs: string[]): string | null {
  for (const l of logs) {
    const m = l.match(/Error Code: (\w+)\. Error Number: \d+\. Error Message: (.*)$/);
    if (m) return `${m[1]}: ${m[2]}`;
  }
  return null;
}

export async function simulate(feePayer: TransactionSigner, ixs: Instruction[]): Promise<Simulation> {
  // Simulate the unsigned transaction so a browser wallet is never prompted before the user approves.
  const unsigned = compileTransaction(await buildMessage(feePayer, ixs));
  const wire = getBase64EncodedWireTransaction(unsigned);
  const res = await rpc
    .simulateTransaction(wire, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' })
    .send();
  const logs = (res.value.logs ?? []) as string[];
  const err = res.value.err;
  return {
    ok: !err,
    error: err ? anchorError(logs) ?? JSON.stringify(err, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : null,
    logs,
    unitsConsumed: res.value.unitsConsumed != null ? Number(res.value.unitsConsumed) : null,
  };
}

/**
 * Sign and send. Demo keys and wallets with `solana:signTransaction` sign here and the app
 * sends; a wallet that only offers `solana:signAndSendTransaction` signs and sends itself.
 */
export async function sendAndConfirm(feePayer: TransactionSigner, ixs: Instruction[]): Promise<Signature> {
  const message = await buildMessage(feePayer, ixs);
  let sig: Signature;
  if (!isTransactionModifyingSigner(feePayer) && isTransactionSendingSigner(feePayer)) {
    sig = getBase58Decoder().decode(await signAndSendTransactionMessageWithSigners(message)) as Signature;
  } else {
    const signed = await signTransactionMessageWithSigners(message);
    sig = getSignatureFromTransaction(signed);
    const wire = getBase64EncodedWireTransaction(signed);
    // A node that has not yet seen the blockhash refuses the preflight without running anything
    // (no logs, zero compute units). The same signed bytes are safe to offer again: a signature
    // lands at most once.
    for (let attempt = 0; ; attempt++) {
      try {
        await rpc.sendTransaction(wire, { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
        break;
      } catch (e) {
        const neverRan =
          isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE) &&
          (e.context.logs?.length ?? 0) === 0 &&
          !e.context.unitsConsumed;
        if (!neverRan || attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, 900));
        const { value } = await rpc.getSignatureStatuses([sig]).send();
        if (value[0]) break;
      }
    }
  }
  const started = Date.now();
  while (Date.now() - started < 60_000) {
    const { value } = await rpc.getSignatureStatuses([sig]).send();
    const st = value[0];
    if (st?.err) throw new Error(`Transaction failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error('Timed out waiting for confirmation');
}

const CLOCK = address('SysvarC1ock11111111111111111111111111111111');

/** Cluster unix time from the Clock sysvar (what the program compares against). */
export async function chainNow(): Promise<number> {
  const acc = await fetchEncodedAccount(rpc, CLOCK, { commitment: 'confirmed' });
  if (!acc.exists) return Math.floor(Date.now() / 1000);
  return Number(new DataView(acc.data.buffer, acc.data.byteOffset).getBigInt64(32, true));
}
