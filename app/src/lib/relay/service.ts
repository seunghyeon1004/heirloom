// Check-in relay, part 2: one-time links, rate limits and the fee-payer signature.
//
// The relay is only a fee payer. It never holds a key that can check in for anyone: the owner
// signs the real `heartbeat` in their own wallet, and the relay adds its fee-payer signature
// only to a transaction that passes `validateCheckinTransaction` for the wallet bound to the
// link. Storage and limits sit behind small interfaces; the in-memory versions here are for
// one server instance and tests. Production needs a shared KV (see docs/RELAY.md).
import {
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  partiallySignTransaction,
  type Address,
  type Rpc,
  type SendTransactionApi,
  type SimulateTransactionApi,
  type IsBlockhashValidApi,
  type Blockhash,
} from '@solana/kit';
import { findVaultPda } from '../../generated';
import { validateCheckinTransaction } from './validate';

export type LinkRecord = { owner: Address; vault: Address; expiresAt: number; usedAt: number | null; attempts: number };

export interface NonceStore {
  put(nonce: string, rec: LinkRecord): Promise<void>;
  get(nonce: string): Promise<LinkRecord | null>;
  /** Count one submit attempt. */
  touch(nonce: string): Promise<void>;
  /** Atomically mark the link used. Returns false if it was already used (or is unknown). */
  take(nonce: string, at: number): Promise<boolean>;
  /** Undo `take` after a send that failed. */
  release(nonce: string): Promise<void>;
}

export interface RateLimiter {
  /** true = allowed (and counted). */
  hit(key: string, max: number, windowMs: number): Promise<boolean>;
}

export class MemoryNonceStore implements NonceStore {
  private m = new Map<string, LinkRecord>();
  async put(n: string, r: LinkRecord) {
    this.m.set(n, { ...r });
  }
  async get(n: string) {
    const r = this.m.get(n);
    return r ? { ...r } : null;
  }
  async touch(n: string) {
    const r = this.m.get(n);
    if (r) r.attempts += 1;
  }
  async take(n: string, at: number) {
    const r = this.m.get(n);
    if (!r || r.usedAt !== null) return false;
    r.usedAt = at;
    return true;
  }
  async release(n: string) {
    const r = this.m.get(n);
    if (r) r.usedAt = null;
  }
}

export class MemoryRateLimiter implements RateLimiter {
  private b = new Map<string, { n: number; reset: number }>();
  constructor(private now: () => number = Date.now) {}
  async hit(key: string, max: number, windowMs: number) {
    const t = this.now();
    const e = this.b.get(key);
    if (!e || e.reset <= t) {
      this.b.set(key, { n: 1, reset: t + windowMs });
      return true;
    }
    if (e.n >= max) return false;
    e.n += 1;
    return true;
  }
}

export const LIMITS = {
  linkTtlMs: 72 * 3600_000,
  attemptsPerLink: 5,
  submitsPerIpPerHour: 30,
  relaysPerOwnerPerDay: 3,
  linksPerOwnerPerDay: 3,
  relaysPerHourGlobal: 120,
};

export type RelayRpc = Rpc<SendTransactionApi & SimulateTransactionApi & IsBlockhashValidApi>;

export type RelayDeps = {
  store: NonceStore;
  limiter: RateLimiter;
  rpc: RelayRpc;
  feePayer: CryptoKeyPair;
  feePayerAddress: Address;
  now?: () => number;
  limits?: Partial<typeof LIMITS>;
};

export type RelayResult =
  | { ok: true; signature: string }
  | { ok: false; status: number; error: string };

function randomNonce(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return Buffer.from(b).toString('base64url');
}

export function createRelay(deps: RelayDeps) {
  const now = deps.now ?? Date.now;
  const L = { ...LIMITS, ...deps.limits };
  const no = (status: number, error: string): RelayResult => ({ ok: false, status, error });

  return {
    feePayer: deps.feePayerAddress,

    /** Called by the reminder job: a one-time link bound to this owner's wallet and vault. */
    async issueLink(owner: Address): Promise<{ nonce: string; expiresAt: number } | null> {
      if (!(await deps.limiter.hit(`relay:link:${owner}`, L.linksPerOwnerPerDay, 86_400_000))) return null;
      const [vault] = await findVaultPda({ owner });
      const nonce = randomNonce();
      const expiresAt = now() + L.linkTtlMs;
      await deps.store.put(nonce, { owner, vault, expiresAt, usedAt: null, attempts: 0 });
      return { nonce, expiresAt };
    },

    /** Public facts the check-in page needs to build the transaction. No secrets. */
    async info(nonce: string): Promise<
      { ok: true; owner: Address; vault: Address; feePayer: Address; expiresAt: number } | { ok: false; status: number; error: string }
    > {
      const gone = (status: number, error: string) => ({ ok: false as const, status, error });
      const r = await deps.store.get(nonce);
      if (!r) return gone(404, 'This check-in link is not valid.');
      if (r.usedAt !== null) return gone(410, 'This check-in link was already used.');
      if (now() >= r.expiresAt) return gone(410, 'This check-in link has expired.');
      return { ok: true as const, owner: r.owner, vault: r.vault, feePayer: deps.feePayerAddress, expiresAt: r.expiresAt };
    },

    /** Validate the owner's partially signed heartbeat, add the fee-payer signature, send. */
    async submit(nonce: string, txBase64: string, ip: string): Promise<RelayResult> {
      if (!(await deps.limiter.hit(`relay:ip:${ip}`, L.submitsPerIpPerHour, 3600_000))) return no(429, 'Too many attempts. Try again later.');
      if (typeof nonce !== 'string' || nonce.length > 100 || typeof txBase64 !== 'string' || txBase64.length > 2000) {
        return no(400, 'Bad request.');
      }
      const rec = await deps.store.get(nonce);
      if (!rec) return no(404, 'This check-in link is not valid.');
      if (rec.usedAt !== null) return no(410, 'This check-in link was already used.');
      if (now() >= rec.expiresAt) return no(410, 'This check-in link has expired.');
      if (rec.attempts >= L.attemptsPerLink) return no(429, 'Too many attempts with this link.');
      await deps.store.touch(nonce);

      let wire: Uint8Array;
      try {
        wire = Uint8Array.from(Buffer.from(txBase64, 'base64'));
      } catch {
        return no(400, 'Bad transaction encoding.');
      }
      const v = await validateCheckinTransaction(wire, { feePayer: deps.feePayerAddress, owner: rec.owner, vault: rec.vault });
      if (!v.ok) return no(422, `Refused: ${v.reason}.`);

      try {
        const fresh = await deps.rpc.isBlockhashValid(v.blockhash as Blockhash, { commitment: 'confirmed' }).send();
        if (!fresh.value) return no(422, 'Refused: the transaction expired. Sign again.');
      } catch {
        return no(502, 'The network did not answer. Try again in a minute.');
      }

      if (!(await deps.limiter.hit(`relay:owner:${rec.owner}`, L.relaysPerOwnerPerDay, 86_400_000))) {
        return no(429, 'This vault was checked in through email enough times today.');
      }
      if (!(await deps.limiter.hit('relay:global', L.relaysPerHourGlobal, 3600_000))) return no(503, 'The relay is busy. Try again later.');

      const signed = await partiallySignTransaction([deps.feePayer], v.transaction);
      const b64 = getBase64EncodedWireTransaction(signed);
      try {
        // Pay only for check-ins that will succeed (a failed transaction still costs a fee).
        const sim = await deps.rpc.simulateTransaction(b64, { encoding: 'base64', sigVerify: true, commitment: 'confirmed' }).send();
        if (sim.value.err) return no(422, 'Refused: the check-in would fail on-chain (is the vault still active?).');
      } catch {
        return no(502, 'The network did not answer. Try again in a minute.');
      }

      if (!(await deps.store.take(nonce, now()))) return no(410, 'This check-in link was already used.');
      try {
        await deps.rpc.sendTransaction(b64, { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
      } catch {
        // Not sent (or not known to be): give the link back so the owner can retry. If it did land,
        // a retry only repeats the owner's own check-in.
        await deps.store.release(nonce);
        return no(502, 'The network did not take the check-in. Try again in a minute.');
      }
      return { ok: true, signature: getSignatureFromTransaction(signed) };
    },
  };
}

export type Relay = ReturnType<typeof createRelay>;
