import {
  type RpcTransport,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  isSolanaError,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from '@solana/kit';

const DELAYS_MS = [400, 900, 1800, 3500];
/** After the public endpoint refuses this browser, go through the app's server for this long. */
const DETOUR_MS = 60_000;

const busy = (e: unknown) => isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) && e.context.statusCode === 429;

/**
 * The public devnet endpoint answers HTTP 429 when it is busy, or when the caller's network
 * address has used its allowance. A 429 means the request was not taken at all, so repeating it
 * is safe, including for sendTransaction. In the browser, a refused request is repeated through
 * the app's own /api/rpc, which reaches the endpoint from a different address.
 */
function resilient(direct: RpcTransport, detour: RpcTransport | null): RpcTransport {
  let detourUntil = 0;
  return (async (...args: Parameters<RpcTransport>) => {
    for (let attempt = 0; ; attempt++) {
      const viaDetour = detour !== null && Date.now() < detourUntil;
      try {
        return await (viaDetour ? detour : direct)(...args);
      } catch (e) {
        if (!busy(e) || attempt >= DELAYS_MS.length) throw e;
        if (detour !== null && !viaDetour) {
          detourUntil = Date.now() + DETOUR_MS;
          continue;
        }
        await new Promise((r) => setTimeout(r, DELAYS_MS[attempt] + Math.random() * 200));
      }
    }
  }) as RpcTransport;
}

export function makeRpc(url: string) {
  const detour = typeof window === 'undefined' ? null : createDefaultRpcTransport({ url: `${window.location.origin}/api/rpc` });
  return createSolanaRpcFromTransport(resilient(createDefaultRpcTransport({ url }), detour));
}
