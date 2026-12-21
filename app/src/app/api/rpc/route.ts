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
const DELAYS_MS = [300, 800, 1600];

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
  const upstream = process.env.RPC_URL ?? RPC_URL;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body, cache: 'no-store' });
    if (res.status === 429 && attempt < DELAYS_MS.length) {
      await new Promise((r) => setTimeout(r, DELAYS_MS[attempt]));
      continue;
    }
    return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
}
