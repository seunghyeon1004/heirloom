import 'server-only';
// The check-in relay for this server instance. Configured only when RELAY_FEE_PAYER_SECRET_KEY
// (a JSON byte array of a small, devnet-only fee-payer key) is set; otherwise every relay route
// answers 503. Nonces and limits are in memory: fine for one instance and local tests, not for
// production on serverless (needs a shared KV, see docs/RELAY.md).
import { createKeyPairFromBytes, getAddressFromPublicKey } from '@solana/kit';
import { makeRpc } from '@/lib/rpc';
import { RPC_URL } from '@/lib/config';
import { createRelay, MemoryNonceStore, MemoryRateLimiter, type Relay } from '@/lib/relay/service';

const g = globalThis as unknown as { __heirloomRelay?: Promise<Relay | null> };

export function getRelay(): Promise<Relay | null> {
  g.__heirloomRelay ??= (async () => {
    const secret = process.env.RELAY_FEE_PAYER_SECRET_KEY;
    if (!secret) return null;
    const feePayer = await createKeyPairFromBytes(Uint8Array.from(JSON.parse(secret)));
    return createRelay({
      store: new MemoryNonceStore(),
      limiter: new MemoryRateLimiter(),
      rpc: makeRpc(process.env.RPC_URL ?? RPC_URL),
      feePayer,
      feePayerAddress: await getAddressFromPublicKey(feePayer.publicKey),
    });
  })();
  return g.__heirloomRelay;
}

/**
 * Test links can be minted over HTTP only where RELAY_DEV_LINKS=1 was set on purpose, and never
 * on the production deployment: a local dev server, or a Vercel preview (VERCEL_ENV=preview).
 */
export function devLinksEnabled(): boolean {
  if (process.env.RELAY_DEV_LINKS !== '1') return false;
  if (process.env.VERCEL === '1') return process.env.VERCEL_ENV === 'preview';
  return process.env.NODE_ENV !== 'production';
}
