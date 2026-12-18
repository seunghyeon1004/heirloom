// The owner's partially signed heartbeat comes in; the relay checks it, adds only its
// fee-payer signature and sends it. See src/lib/relay/validate.ts for what is accepted.
import { getRelay } from '@/lib/server/relay';
import { bad, clientIp } from '@/lib/server/guard';

export async function POST(req: Request) {
  const relay = await getRelay();
  if (!relay) return bad('The email check-in relay is not configured on this server', 503);
  const body = await req.json().catch(() => null);
  const r = await relay.submit(String(body?.nonce ?? ''), String(body?.tx ?? ''), clientIp(req));
  if (!r.ok) return bad(r.error, r.status);
  return Response.json({ signature: r.signature });
}
