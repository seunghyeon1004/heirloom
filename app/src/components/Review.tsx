'use client';

// Every signature in Heirloom goes through this card: simulate on-chain, let Claude explain
// in plain words, and only then ask for the signature.
import { useEffect, useRef, useState } from 'react';
import type { Instruction, TransactionSigner } from '@solana/kit';
import { simulate, sendAndConfirm, type Simulation } from '@/lib/tx';
import { vaultAddress } from '@/lib/heirloom';
import { usdcAccount } from '@/lib/usdc';
import { engraving } from './Horizon';
import { CLUSTER_LABEL } from '@/lib/config';

export type PendingTx = {
  title: string;
  signer: TransactionSigner;
  build: () => Promise<Instruction[]>;
  rows: [string, string][];
  explain: Record<string, unknown>;
  confirmLabel: string;
};

export function Review({
  tx,
  onCancel,
  onDone,
}: {
  tx: PendingTx;
  onCancel: () => void;
  onDone: (sig: string) => void;
}) {
  const [sim, setSim] = useState<Simulation | null>(null);
  const [ai, setAi] = useState<string | null>(null);
  const [aiErr, setAiErr] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const heading = useRef<HTMLHeadingElement>(null);
  const [destination, setDestination] = useState<string | null>(null);
  const action = tx.explain.action;
  const closing = action === 'cancel' || action === 'close_settled';
  const toVault = action === 'deposit' || action === 'token_deposit' || action === 'initialize';
  const toToken = action === 'token_claim' || action === 'token_withdraw';
  const toSigner = action === 'withdraw' || action === 'claim' || closing;
  const amount = tx.rows.find(([key]) => ['Locked now', 'Amount', 'You receive', 'Returns to the owner'].includes(key));
  const value = amount?.[1].match(/^.+? (?:SOL|USDC)\b/)?.[0] ?? amount?.[1];
  const detail = amount?.[1].slice(value?.length).trim();

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    heading.current?.closest('section')?.scrollIntoView({ block: 'start' });
    if (!toVault && !toToken) return;
    let live = true;
    async function recipient() {
      if (toToken) return usdcAccount(tx.signer.address);
      const vault = await vaultAddress(tx.signer.address);
      return action === 'token_deposit' ? usdcAccount(vault) : vault;
    }
    recipient().then(address => { if (live) setDestination(address); })
      .catch(() => { if (live) setDestination('Address unavailable'); });
    return () => { live = false; };
  }, [action, toToken, toVault, tx]);

  useEffect(() => {
    let live = true;
    (async () => {
      let s: Simulation;
      try {
        s = await simulate(tx.signer, await tx.build());
      } catch (e) {
        s = { ok: false, error: (e as Error).message.slice(0, 200), logs: [], unitsConsumed: null };
      }
      if (!live) return;
      setSim(s);
      try {
        const r = await fetch('/api/ai/explain', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...tx.explain, signer: tx.signer.address, simulation: { ok: s.ok, error: s.error, unitsConsumed: s.unitsConsumed } }),
        });
        const j = await r.json();
        if (!live) return;
        if (!r.ok) setAiErr(j.error ?? 'The assistant could not explain this one.');
        else setAi(j.explanation);
      } catch {
        if (live) setAiErr('The assistant could not be reached.');
      }
    })();
    return () => {
      live = false;
    };
  }, [tx]);

  async function confirm() {
    setSending(true);
    setErr(null);
    try {
      const sig = await sendAndConfirm(tx.signer, await tx.build());
      onDone(sig);
    } catch (e) {
      setErr((e as Error).message);
      setSending(false);
    }
  }

  return (
    <section className="review" aria-live="polite" aria-label={`Review: ${tx.title}`}>
      <div className="transaction">
        <h3 ref={heading} tabIndex={-1}>{tx.title}</h3>
        {value && <p className={value.length > 10 ? 'amount long' : 'amount'}>{value}</p>}
        {detail && <p>{detail}</p>}
        {engraving}
      </div>
      <dl>
        <div>
          <dt>Network</dt>
          <dd>Solana {CLUSTER_LABEL}</dd>
        </div>
        <div className="signer">
          <dt>Signer and fee payer{toSigner && ' (recipient)'}</dt>
          <dd className="mono">{tx.signer.address}</dd>
        </div>
        {(toVault || toToken) && (
          <div className="signer">
            <dt>{toToken ? 'Recipient USDC account' : action === 'token_deposit' ? 'Vault USDC account' : 'Vault account'}</dt>
            <dd className="mono">{destination ?? 'Loading…'}</dd>
          </div>
        )}
        {tx.rows.map(row => {
          if (row === amount) return null;
          const [key, text] = row;
          const full = key === 'Heirs' || key === 'SHA-256' || (key === 'Guardian' && text !== 'none');
          return (
            <div key={key} className={full ? 'signer' : undefined}>
              <dt>{key}</dt>
              <dd className={full ? 'mono' : undefined}>
                {key === 'Heirs' ? text.split('\n').map(line => {
                  const [address, percent] = line.split(' ');
                  return <span className="heir-address" key={line}><span>{address}</span><b>{percent}</b></span>;
                }) : text}
              </dd>
            </div>
          );
        })}
        <div className="simulation">
          <dt>Simulation</dt>
          <dd>
            {!sim ? (
              <span className="muted">running…</span>
            ) : sim.ok ? (
              <span className="sim-ok">would succeed{sim.unitsConsumed ? `, ${sim.unitsConsumed.toLocaleString()} compute units` : ''}</span>
            ) : (
              <span className="sim-fail">would fail: {sim.error}</span>
            )}
          </dd>
        </div>
      </dl>
      <div className="ai">
        <span className="who">Claude, before you sign</span>
        {ai ? <p>{ai}</p> : aiErr ? <p className="error">{aiErr}</p> : <div className="skeleton" style={{ height: '4.5em' }} />}
      </div>
      {err && <p className="error">{err}</p>}
      <div className="row" style={{ marginTop: 0 }}>
        <button className={closing ? 'btn btn-danger' : 'btn btn-primary'} onClick={confirm} disabled={!sim || !sim.ok || sending} aria-busy={sending}>
          {sending ? 'Signing and sending…' : tx.confirmLabel}
        </button>
        <button className="btn" onClick={onCancel} disabled={sending}>
          Back
        </button>
      </div>
    </section>
  );
}
