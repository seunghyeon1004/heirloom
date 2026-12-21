import {
  type RpcTransport,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  isSolanaError,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from '@solana/kit';

const DELAYS_MS = [400, 900, 1800, 3500];

/**
 * The public devnet endpoint answers HTTP 429 when it is busy. A 429 means the request was not
 * taken at all, so repeating it is safe, including for sendTransaction.
 */
function retryOn429(inner: RpcTransport): RpcTransport {
  return (async (...args: Parameters<RpcTransport>) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await inner(...args);
      } catch (e) {
        const busy = isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) && e.context.statusCode === 429;
        if (!busy || attempt >= DELAYS_MS.length) throw e;
        await new Promise((r) => setTimeout(r, DELAYS_MS[attempt] + Math.random() * 200));
      }
    }
  }) as RpcTransport;
}

export function makeRpc(url: string) {
  return createSolanaRpcFromTransport(retryOn429(createDefaultRpcTransport({ url })));
}
