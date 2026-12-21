// Fallback path to the devnet RPC for browsers whose own connection is being rate limited by the
// public endpoint. Only the methods the app uses are forwarded, and only to the configured cluster.
import { RPC_URL } from '@/lib/config';
import { bad, clientIp, rateLimit } from '@/lib/server/guard';

const ALLOWED = new Set([
  'getAccountInfo',
  'getMultipleAccounts',
  'getBalance',
  'getLatestBlockhash',
  'getMinimumBalanceForRentExemption',
  'getSignaturesForAddress',
  'getSignatureStatuses',
  'getTransaction',
  'getTokenAccountBalance',
  'getSlot',
  'simulateTransaction',
  'sendTransaction',
]);
const MAX_BODY = 8_000;
const FALLBACKS = ['https://devnet.rpcpool.com', 'https://solana-devnet.gateway.tatum.io'];

export async function POST(req: Request) {
  if (!rateLimit(`rpc:${clientIp(req)}`, 600, 60_000)) return bad('Too many requests', 429);
  const body = await req.text();
  if (body.length > MAX_BODY) return bad('Request too large', 413);
  let method: unknown;
  try {
    method = (JSON.parse(body) as { method?: unknown }).method;
  } catch {
    return bad('Not JSON');
  }
  if (typeof method !== 'string' || !ALLOWED.has(method)) return bad('Method not allowed', 403);
  // The public endpoint also limits the server's own address, so try the other keyless devnet
  // endpoints before giving up. All of them serve the same cluster.
  const upstreams = [process.env.RPC_URL ?? RPC_URL, ...FALLBACKS];
  let last: Response | null = null;
  for (let round = 0; round < 2; round++) {
    for (const upstream of upstreams) {
      try {
        const res = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body, cache: 'no-store', signal: AbortSignal.timeout(8000) });
        const text = await res.text();
        const limited = res.status === 429 || (res.status >= 500 && res.status < 600) || /"code":\s*-32029/.test(text);
        if (!limited) return new Response(text, { status: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
        last = new Response(null, { status: 429 });
      } catch {
        last = new Response(null, { status: 429 });
      }
    }
    await new Promise((r) => setTimeout(r, 600));
  }
  return last ?? bad('Upstream unavailable', 429);
}
