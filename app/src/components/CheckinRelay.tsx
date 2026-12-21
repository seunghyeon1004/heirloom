'use client';

// The page a reminder e-mail links to. The owner connects their wallet and signs the real
// `heartbeat` transaction; the Heirloom relay is only the fee payer and adds its signature
// after checking the transaction (src/lib/relay/validate.ts). The owner spends no SOL.
import { useEffect, useState } from 'react';
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  isTransactionModifyingSigner,
  isTransactionPartialSigner,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type TransactionSigner,
} from '@solana/kit';
import { useConnectedWallet } from '@solana/kit-plugin-wallet/react';
import { walletClient } from '@/lib/wallet';
import { rpc } from '@/lib/tx';
import { ixHeartbeat } from '@/lib/heirloom';
import { CLUSTER_LABEL, explorerTx } from '@/lib/config';
import { WalletConnect } from './WalletConnect';

type Info = { owner: Address; vault: Address; feePayer: Address; expiresAt: number };

export function CheckinRelay() {
  const [nonce, setNonce] = useState<string | null | undefined>(undefined);
  const [info, setInfo] = useState<Info | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sig, setSig] = useState<string | null>(null);
  const connected = useConnectedWallet(walletClient);
  const signer = (connected?.signer ?? null) as TransactionSigner | null;

  useEffect(() => {
    const n = new URLSearchParams(location.search).get('n');
    setNonce(n);
    if (!n) return;
    fetch(`/api/relay/link?n=${encodeURIComponent(n)}`)
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error ?? 'This check-in link is not valid.');
        setInfo(j);
      })
      .catch((e) => setErr((e as Error).message));
  }, []);

  const rightWallet = !!signer && !!info && signer.address === info.owner;

  // Test servers only (the route answers 404 elsewhere): make the link the reminder e-mail would carry.
  async function makeTestLink() {
    if (!signer) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch('/api/relay/dev-link', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: signer.address }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 404) throw new Error('This page needs the link from your reminder e-mail.');
      if (!r.ok) throw new Error(j.error ?? 'Could not make a test link.');
      location.assign(j.path);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  async function checkIn() {
    if (!signer || !info || !nonce) return;
    setBusy(true);
    setErr(null);
    try {
      if (!isTransactionModifyingSigner(signer) && !isTransactionPartialSigner(signer)) {
        throw new Error('This wallet can only sign and send by itself, so it cannot co-sign a relayed check-in. Use the check-in on the main page instead.');
      }
      const [{ value: latest }, heartbeat] = await Promise.all([
        rpc.getLatestBlockhash({ commitment: 'confirmed' }).send(),
        ixHeartbeat(signer, info.owner),
      ]);
      const message = pipe(
        createTransactionMessage({ version: 'legacy' }),
        (m) => setTransactionMessageFeePayer(info.feePayer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
        (m) => appendTransactionMessageInstructions([heartbeat], m),
      );
      // The wallet signs its own slot only; the fee-payer slot stays empty for the relay.
      const partial = await partiallySignTransactionMessageWithSigners(message);
      const r = await fetch('/api/relay/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nonce, tx: getBase64EncodedWireTransaction(partial) }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? 'The relay refused this check-in.');
      setSig(j.signature);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="main" style={{ gridTemplateColumns: 'minmax(0, 640px)', justifyContent: 'center' }}>
      <section className="sheet">
        <h2>Check in to your Heirloom vault</h2>
        <p className="small muted">
          Sign one transaction in your wallet to reset your vault&apos;s timer. Heirloom pays the network fee; your
          signature is the only thing that can check you in. Solana {CLUSTER_LABEL}.
        </p>
        {info && (
          <dl className="facts" style={{ marginTop: 16 }}>
            <div>
              <dt>Vault owner</dt>
              <dd className="mono">{info.owner}</dd>
            </div>
            <div>
              <dt>Link expires</dt>
              <dd>{new Date(info.expiresAt).toLocaleString('en-US')}</dd>
            </div>
          </dl>
        )}
        {nonce === null && !err && (
          <div style={{ marginTop: 16 }}>
            <p className="small muted">
              No link in the address. On a test server you can make the link a reminder e-mail would carry, for the
              connected wallet&apos;s vault.
            </p>
            <div className="row" style={{ marginTop: 8 }}>
              {!signer ? (
                <WalletConnect />
              ) : (
                <button className="btn" onClick={makeTestLink} disabled={busy} aria-busy={busy}>
                  Make a test check-in link
                </button>
              )}
            </div>
          </div>
        )}
        {sig ? (
          <p className="sim-ok" role="status" style={{ marginTop: 16 }}>
            Checked in. The timer starts over from now.{' '}
            <a href={explorerTx(sig)} target="_blank" rel="noreferrer">
              View on Explorer
            </a>
          </p>
        ) : (
          info && (
            <div className="row" style={{ marginTop: 16 }}>
              {!signer ? (
                <WalletConnect />
              ) : rightWallet ? (
                <button className="btn btn-primary" onClick={checkIn} disabled={busy} aria-busy={busy}>
                  {busy ? 'Signing…' : 'Sign check-in'}
                </button>
              ) : (
                <p className="error">This link is for wallet {info.owner}. Connect that wallet instead.</p>
              )}
            </div>
          )
        )}
        {err && <p className="error" style={{ marginTop: 12 }}>{err}</p>}
      </section>
    </main>
  );
}
