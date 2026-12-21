// Testing only: mint a one-time check-in link for an owner, as the reminder e-mail job would.
// Disabled unless RELAY_DEV_LINKS=1 on a local dev server or a Vercel preview; never production.
import { devLinksEnabled, getRelay } from '@/lib/server/relay';
import { asAddress, bad } from '@/lib/server/guard';

export async function POST(req: Request) {
  if (!devLinksEnabled()) return bad('Not found', 404);
  const relay = await getRelay();
  if (!relay) return bad('The email check-in relay is not configured on this server', 503);
  const body = await req.json().catch(() => null);
  const owner = asAddress(body?.owner);
  if (!owner) return bad('owner must be a Solana address');
  const link = await relay.issueLink(owner);
  if (!link) return bad('Link limit reached for this owner today', 429);
  return Response.json({ path: `/checkin?n=${link.nonce}`, expiresAt: link.expiresAt });
}
