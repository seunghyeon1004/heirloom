// Public facts for a check-in link: the owner it is bound to, the vault, the relay's fee payer.
import { getRelay } from '@/lib/server/relay';
import { bad, clientIp, rateLimit } from '@/lib/server/guard';

export async function GET(req: Request) {
  if (!rateLimit(`relay:info:${clientIp(req)}`, 60, 60 * 60_000)) return bad('Too many requests', 429);
  const relay = await getRelay();
  if (!relay) return bad('The email check-in relay is not configured on this server', 503);
  const n = new URL(req.url).searchParams.get('n') ?? '';
  const r = await relay.info(n.slice(0, 100));
  if (!r.ok) return bad(r.error, r.status);
  return Response.json({ owner: r.owner, vault: r.vault, feePayer: r.feePayer, expiresAt: r.expiresAt });
}
