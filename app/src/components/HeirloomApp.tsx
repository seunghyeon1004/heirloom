'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isAddress, type Address, type KeyPairSigner } from '@solana/kit';
import { PERSONAS, loadPersonas, resetPersonas, type PersonaId } from '@/lib/personas';
import { rpc, chainNow } from '@/lib/tx';
import { explorerAddress, explorerTx, CLUSTER_LABEL } from '@/lib/config';
import {
  fetchVault,
  viewVault,
  formatSol,
  vaultAddress,
  ixInitialize,
  ixDeposit,
  ixWithdraw,
  ixHeartbeat,
  ixClaim,
  ixGuardianPause,
  ixsCancel,
  ixSetGuideHash,
  type VaultSnapshot,
  type VaultView,
  LAMPORTS_PER_SOL,
} from '@/lib/heirloom';
import { Review, type PendingTx } from './Review';
import { UsdcHeir, UsdcOwner } from './Usdc';
import { closeOut, type CloseOut } from '@/lib/usdc';
import { walletClient } from '@/lib/wallet';
import { useConnectedWallet } from '@solana/kit-plugin-wallet/react';
import { Horizon } from './Horizon';
import { WalletConnect } from './WalletConnect';
import type { TransactionSigner } from '@solana/kit';

type Personas = Record<PersonaId, KeyPairSigner>;
type Loaded = { snap: VaultSnapshot | null; rentMin: bigint; now: number; fetchedAt: number };

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

function clock(secs: number) {
  const s = Math.max(0, Math.floor(secs));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (d > 0) return `${d}d ${pad(h)}h ${pad(m)}m`;
  if (h > 0) return `${h}:${pad(m)}:${pad(ss)}`;
  return `${pad(m)}:${pad(ss)}`;
}

function human(secs: number) {
  if (secs === 1) return '1 second';
  if (secs === 86400) return '1 day';
  if (secs < 120) return `${secs} seconds`;
  if (secs < 7200) return `${Math.round(secs / 60)} minutes`;
  if (secs < 172800) return `${Math.round(secs / 3600)} hours`;
  return `${Math.round(secs / 86400)} days`;
}

function parseSol(v: string): bigint | null {
  if (!/^\d+(\.\d{1,9})?$/.test(v.trim())) return null;
  const [w, f = ''] = v.trim().split('.');
  return BigInt(w) * LAMPORTS_PER_SOL + BigInt((f + '000000000').slice(0, 9));
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}
const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function readGuide(vault: string): string | null {
  try {
    return localStorage.getItem(`heirloom.guide.${vault}`);
  } catch {
    return null;
  }
}
function writeGuide(vault: string, text: string) {
  try {
    localStorage.setItem(`heirloom.guide.${vault}`, text);
  } catch {
    /* ignore */
  }
}

function LoadingVault() {
  return (
    <section className="sheet deed" aria-busy="true">
      <div className="sky empty">
        <h2>Heirloom</h2>
        <p>Loading vault…</p>
        <Horizon />
      </div>
    </section>
  );
}

export default function HeirloomApp() {
  const [personas, setPersonas] = useState<Personas | null>(null);
  const [who, setWho] = useState<PersonaId | 'wallet'>('owner');
  const connected = useConnectedWallet(walletClient);
  const walletSigner = (connected?.signer ?? null) as TransactionSigner | null;
  const [ownerInput, setOwnerInput] = useState('');
  const [ownerLink, setOwnerLink] = useState<Address | 'invalid' | null>(null);
  const [data, setData] = useState<Loaded | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [balances, setBalances] = useState<Record<string, bigint>>({});
  const [pending, setPending] = useState<PendingTx | null>(null);
  const [toast, setToast] = useState<{ text: string; sig?: string } | null>(null);
  const [tick, setTick] = useState(0);
  const [activity, setActivity] = useState<{ sig: string; time: number | null; ok: boolean }[]>([]);

  useEffect(() => {
    let live = true;
    loadPersonas().then((loaded) => {
      if (!live) return;
      const params = new URLSearchParams(location.search);
      const persona = PERSONAS.find((p) => p.id === params.get('as'));
      const owners = params.getAll('owner');
      // Keep the linked owner selected when the recipient switches from a demo heir to My wallet.
      if (owners.length === 1 && isAddress(owners[0])) {
        setOwnerLink(owners[0]);
        setOwnerInput(owners[0]);
        setWho(persona?.id === 'heirB' ? 'heirB' : 'heirA');
      } else if (owners.length) {
        setOwnerLink('invalid');
      } else if (persona) {
        setWho(persona.id);
      }
      setPersonas(loaded);
    });
    return () => { live = false; };
  }, []);

  const me: TransactionSigner | null | undefined = who === 'wallet' ? walletSigner : personas?.[who];
  const walletAddr = walletSigner?.address ?? null;
  // "My wallet" acts on the wallet's own vault by default; with an owner address typed in it
  // acts as heir or guardian of that vault instead, so a real wallet can sign every instruction.
  const ownerAddr: Address | null = useMemo(() => {
    if (!personas) return null;
    if (who === 'owner') return personas.owner.address;
    if (ownerInput && isAddress(ownerInput)) return ownerInput as Address;
    if (who === 'wallet') return walletAddr;
    return personas.owner.address;
  }, [personas, who, ownerInput, walletAddr]);
  const isOwnerRole = who === 'owner' || (who === 'wallet' && !!walletAddr && ownerAddr === walletAddr);

  const refresh = useCallback(async () => {
    if (!ownerAddr || !personas) return;
    try {
      const [snap, now] = await Promise.all([fetchVault(rpc, ownerAddr), chainNow()]);
      const rentMin = snap ? await rpc.getMinimumBalanceForRentExemption(BigInt(snap.dataLength)).send() : 0n;
      setData({ snap, rentMin, now, fetchedAt: Date.now() });
      setLoadErr(null);
      const bals = await Promise.all(PERSONAS.map((p) => rpc.getBalance(personas[p.id].address, { commitment: 'confirmed' }).send()));
      const b: Record<string, bigint> = Object.fromEntries(PERSONAS.map((p, i) => [p.id, bals[i].value]));
      if (walletSigner) b.wallet = (await rpc.getBalance(walletSigner.address, { commitment: 'confirmed' }).send()).value;
      setBalances(b);
      const vaddr = await vaultAddress(ownerAddr);
      const sigs = await rpc.getSignaturesForAddress(vaddr, { limit: 8, commitment: 'confirmed' }).send();
      setActivity(sigs.map((s) => ({ sig: s.signature, time: s.blockTime != null ? Number(s.blockTime) : null, ok: !s.err })));
    } catch (e) {
      setLoadErr((e as Error).message);
    }
  }, [ownerAddr, personas, walletSigner]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 5000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, []);

  const now = data ? data.now + Math.floor((Date.now() - data.fetchedAt) / 1000) : 0;
  void tick;
  const view: VaultView | null = data?.snap ? viewVault(data.snap, data.rentMin, now) : null;

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 7000);
    return () => clearTimeout(id);
  }, [toast]);

  function done(text: string) {
    return (sig: string) => {
      setPending(null);
      setToast({ text, sig });
      refresh();
    };
  }

  async function fund() {
    if (!me) return;
    setToast({ text: 'Requesting test SOL…' });
    const r = await fetch('/api/faucet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: me.address }) });
    const j = await r.json().catch(() => ({}));
    if (j.signature) setToast({ text: 'Sent 0.3 test SOL', sig: j.signature });
    else setToast({ text: j.reason ? `Skipped: ${j.reason}` : j.error ?? 'Faucet unavailable' });
    setTimeout(refresh, 2500);
  }

  const linkedOwner = who !== 'owner' && ownerAddr === ownerLink ? ownerAddr : null;
  const linkedHeirs = linkedOwner && data?.snap?.data.owner === linkedOwner ? data.snap.data.heirs : null;
  const linkedWallet = linkedHeirs?.some((h) => h.key === walletAddr) ? walletAddr : null;

  // React to a matching connection or vault load, without overriding manual role changes on each poll.
  useEffect(() => {
    if (!linkedWallet) return;
    setWho('wallet');
    setPending(null);
  }, [linkedWallet]);

  useEffect(() => {
    if (who === 'wallet' && !walletSigner) {
      setWho(linkedOwner ? 'heirA' : 'owner');
      setPending(null);
    }
  }, [who, walletSigner, linkedOwner]);

  if (!personas || !me) {
    return (
      <main className="main">
        <LoadingVault />
      </main>
    );
  }

  const myBal = balances[who];
  const firstLoadFailed = !data && !!loadErr;
  const demoInOverview = data && !data.snap && !loadErr && !pending;
  const needsWallet = !walletAddr && linkedHeirs && !linkedHeirs.some(
    (h) => h.key === personas.heirA.address || h.key === personas.heirB.address,
  );

  return (
    <>
      <header className="bar">
        <div className="bar-inner">
          <div className="wordmark">
            <svg aria-hidden="true" viewBox="0 0 40 36" width="39" height="36" fill="currentColor">
              <path d="M1 24a19 19 0 1 1 38 0H1M2 26h36v3H2zM6 31h28v2H6z" />
              <path d="M10 24a10 10 0 0 1 20 0M5 24a15 15 0 1 1 30 0" fill="none" stroke="var(--surface)" strokeWidth="2" />
            </svg>
            Heirloom <small>{CLUSTER_LABEL} prototype</small>
          </div>
          <div className="groove" role="group" aria-label="Act as">
            {PERSONAS.map((p) => (
              <button key={p.id} aria-pressed={who === p.id} onClick={() => { setWho(p.id); setPending(null); }} title={p.role}>
                {p.label}
              </button>
            ))}
            {walletSigner && (
              <button aria-pressed={who === 'wallet'} onClick={() => { setWho('wallet'); setPending(null); }} title="Your own wallet: owner of its own vault, or heir or guardian of another">
                My wallet
              </button>
            )}
          </div>
          <div className="account">
            <a href={explorerAddress(me.address)} target="_blank" rel="noreferrer" className="mono">
              {short(me.address)}
            </a>
            <span className="mono">{myBal != null ? `${formatSol(myBal)} SOL` : '…'}</span>
            <button className="btn-quiet btn" onClick={fund}>
              Add test SOL
            </button>
            <WalletConnect />
          </div>
        </div>
      </header>

      <main className="main">
        <div className="stack overview">
          {ownerLink === 'invalid' && <p className="notice" role="alert">This heir link is not valid</p>}
          {linkedOwner && (
            <div className="notice">
              <p className="mono">{linkedOwner}</p>
              <p>Opened from a link. Confirm this address with the owner.</p>
            </div>
          )}
          <Deed isOwner={isOwnerRole} view={view} snap={data?.snap ?? null} loading={!data} error={loadErr} personas={personas} walletAddr={walletAddr} ownerAddr={ownerAddr} now={now} />
          <section className="sheet activity-sheet">
            <div className="sheet-head">
              <h2>On-chain activity</h2>
              {data?.snap && (
                <a className="small" href={explorerAddress(data.snap.address)} target="_blank" rel="noreferrer">
                  Vault on Explorer
                </a>
              )}
            </div>
            {activity.length === 0 ? (
              <p className="muted small">No transactions yet. They appear here as soon as the vault exists.</p>
            ) : (
              <ul className="activity">
                {activity.map((a) => (
                  <li key={a.sig}>
                    <a className="mono" href={explorerTx(a.sig)} target="_blank" rel="noreferrer">
                      {a.sig.slice(0, 16)}…
                    </a>
                    <span className="muted">
                      {a.ok ? '' : 'failed '}
                      {a.time ? new Date(a.time * 1000).toLocaleTimeString('en-US') : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {demoInOverview && <DemoGuide />}
        </div>

        <div className="stack actions">
          {who !== 'owner' && (
            <section className="sheet">
              <label className="field">
                Vault owner address
                <input
                  className="mono"
                  value={ownerInput}
                  placeholder={who === 'wallet' && walletAddr ? walletAddr : personas.owner.address}
                  onChange={(e) => {
                    setOwnerInput(e.target.value.trim());
                    setPending(null);
                  }}
                  aria-invalid={ownerInput !== '' && !isAddress(ownerInput)}
                />
              </label>
              <p className="muted small" style={{ marginTop: 8 }}>
                {who === 'wallet'
                  ? 'Empty: your wallet\'s own vault. Paste another owner to act as their heir or guardian.'
                  : ownerInput && isAddress(ownerInput) && (who === 'heirA' || who === 'heirB')
                    ? 'You are viewing this vault with a demo wallet. To use your own, connect it and select My wallet.'
                    : 'Defaults to the demo Owner in this browser.'}
              </p>
              {walletAddr && (
                <div className="row">
                  <button className="btn-quiet btn" onClick={() => { setOwnerInput(walletAddr); setPending(null); }}>
                    My wallet&apos;s vault
                  </button>
                  <button className="btn-quiet btn" onClick={() => { setOwnerInput(personas.owner.address); setPending(null); }}>
                    Demo Owner&apos;s vault
                  </button>
                </div>
              )}
            </section>
          )}
          {firstLoadFailed && (
            <section className="sheet">
              <p className="error">Could not load vault details. Retrying every 5 seconds.</p>
            </section>
          )}
          {!firstLoadFailed && isOwnerRole && (
            <OwnerPanel me={me} personas={personas} walletAddr={walletAddr} snap={data?.snap ?? null} view={view} loading={!data} pending={pending} setPending={setPending} done={done} balance={myBal} />
          )}
          {!firstLoadFailed && !isOwnerRole && ownerAddr && (() => {
            const snap = data?.snap ?? null;
            const heirHere = !!snap && snap.data.heirs.some((h) => h.key === me.address);
            const guardHere = !!snap && snap.data.guardian.__option === 'Some' && snap.data.guardian.value === me.address;
            const asHeir = who === 'heirA' || who === 'heirB' || (who === 'wallet' && heirHere);
            const asGuardian = who === 'guardian' || (who === 'wallet' && guardHere);
            return (
              <>
                {asHeir && (needsWallet ? (
                  <section className="sheet">
                    <h2>Connect the wallet the owner named</h2>
                  </section>
                ) : (
                  <HeirPanel me={me} ownerAddr={ownerAddr} snap={snap} view={view} pending={pending} setPending={setPending} done={done} balance={myBal} />
                ))}
                {asGuardian && <GuardianPanel me={me} ownerAddr={ownerAddr} snap={snap} view={view} pending={pending} setPending={setPending} done={done} />}
                {who === 'wallet' && !asHeir && !asGuardian && (
                  <section className="sheet">
                    <h2>{snap ? 'Your wallet has no role here' : 'No vault at this address'}</h2>
                    <p className="small muted">
                      {snap ? 'This vault does not name your wallet as an heir or as the guardian.' : 'This owner has no Heirloom vault.'}
                    </p>
                  </section>
                )}
              </>
            );
          })()}
          {!demoInOverview && <DemoGuide />}
        </div>
      </main>
      <footer className="footer">
        <p>
          Prototype on Solana {CLUSTER_LABEL} with test SOL. Not a legal will and not financial advice. Claude explains and nudges; it cannot move funds or reset the timer.
        </p>
      </footer>
      {toast && (
        <div className="toast" role="status" onClick={() => setToast(null)}>
          <button className="dismiss" aria-label="Dismiss notification" onClick={() => setToast(null)}>×</button>
          {toast.text}
          {toast.sig && (
            <>
              {' '}
              <a href={explorerTx(toast.sig)} target="_blank" rel="noreferrer">
                View on Explorer
              </a>
            </>
          )}
        </div>
      )}
    </>
  );
}

function DemoGuide() {
  return (
    <section className="sheet demo">
      <h3>How this demo works</h3>
      <p className="small">
        Four throwaway {CLUSTER_LABEL} wallets live in this browser so you can play every role. Switch roles in the top bar.
        Every action is simulated, explained by Claude, then signed and sent to the Heirloom program.
      </p>
      <div className="row">
        <button
          className="btn-quiet btn-danger btn"
          onClick={() => {
            if (confirm('Forget the four demo wallets in this browser? Test SOL in them is lost.')) {
              resetPersonas();
              location.reload();
            }
          }}
        >
          Reset demo wallets
        </button>
      </div>
    </section>
  );
}

// ---------------- the deed ----------------

function CopyHeirLink({ owner }: { owner: Address }) {
  const [copied, setCopied] = useState(false);
  const [manualLink, setManualLink] = useState('');

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 3000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    const link = new URL('/', window.location.origin);
    link.searchParams.set('owner', owner);
    try {
      await navigator.clipboard.writeText(link.href);
      setManualLink('');
      setCopied(true);
    } catch {
      setCopied(false);
      setManualLink(link.href);
    }
  }

  return (
    <>
      <button className="btn copy-link" onClick={copy}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="5.5" y="5.5" width="9" height="9" rx="1.5" />
          <path d="M10.5 3.5V3A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5" />
        </svg>
        Copy heir link
      </button>
      <span role="status" className="small sim-ok">{copied && 'Heir link copied'}</span>
      {manualLink && (
        <label className="field">
          Copy this heir link manually
          <input className="mono" readOnly value={manualLink} onFocus={(event) => event.target.select()} />
        </label>
      )}
    </>
  );
}

function Deed({
  isOwner,
  view,
  snap,
  loading,
  error,
  personas,
  walletAddr,
  ownerAddr,
  now,
}: {
  isOwner: boolean;
  now: number;
  walletAddr: Address | null;
  view: VaultView | null;
  snap: VaultSnapshot | null;
  loading: boolean;
  error: string | null;
  personas: Personas;
  ownerAddr: Address | null;
}) {
  const alias = (a: string) => (a === walletAddr ? 'My wallet' : PERSONAS.find((p) => personas[p.id].address === a)?.label);
  const name = (a: string) => alias(a) ?? short(a);
  if (error && !snap) {
    return (
      <section className="sheet deed">
        <div className="sky empty">
          <h2>Could not read the vault</h2>
          <p>The {CLUSTER_LABEL} RPC may be rate limiting. It retries every 5 seconds.</p>
          <Horizon />
        </div>
        <p className="error" role="alert">{error}</p>
      </section>
    );
  }
  if (loading) return <LoadingVault />;
  if (!snap || !view) {
    return (
      <section className="sheet deed">
        <div className="sky empty">
          <div className="deed-head">
            <h1>Vault deed</h1>
            <span className="status">No vault yet</span>
          </div>
          <p className="empty-title">{isOwner ? 'Your vault is not set up yet.' : ownerAddr && `${name(ownerAddr)} has no Heirloom vault.`}</p>
          <p className="count-label">{isOwner ? 'You choose' : 'The owner chooses'} the heirs, their shares, how often to check in, and the SOL to protect.</p>
          <Horizon />
        </div>
      </section>
    );
  }
  const d = snap.data;
  // The guardian can move unlock without moving the check-in deadline.
  const start = Number(d.lastHeartbeat);
  const total = Math.max(1, view.unlockAt - start);
  const progress = Math.max(0, 1 - view.secondsToUnlock / total);
  const dueAt = (view.dueAt - start) / total;
  const untilDue = Math.max(0, view.dueAt - now);
  // The sun reaches the horizon at check-in due, then sinks until the actual unlock.
  const sunOffset = now < view.dueAt
    ? -50 - 31 * Math.min(1, untilDue / Math.max(1, view.dueAt - start))
    : -50 + 60 * (now - view.dueAt) / Math.max(1, view.unlockAt - view.dueAt);
  const timed = view.phase === 'active' || view.phase === 'grace';
  const pausedNow = view.pausedUntil > now;
  const guardianHold = timed && view.unlockAt > view.dueAt + Number(d.gracePeriodSecs);
  const phaseText = {
    active: 'Sealed',
    grace: 'Check-in overdue',
    claimable: 'Unlocked for heirs',
    claiming: 'Heirs are claiming',
    settled: 'Settled',
  };
  const label = guardianHold
    ? 'until heirs could claim. The guardian delayed the unlock. One check-in from the owner clears it.'
    : view.phase === 'active'
      ? 'until heirs could claim'
      : view.phase === 'grace'
        ? 'left in the grace period. One check-in from the owner seals it again.'
        : view.phase === 'claimable'
          ? 'The timer ran out. Each heir can claim their share once.'
          : view.phase === 'claiming'
            ? 'Shares are frozen on the balance at the first claim. The other heirs have one year from that claim.'
            : 'Every share is paid out. The vault is closed to new activity.';
  const sky = {
    active: 'clock',
    grace: 'clock dusk',
    claimable: 'distribution unlocked',
    claiming: 'distribution unlocked',
    settled: 'distribution settled',
  };
  const amount = view.phase === 'settled' ? d.claimedTotal : view.phase === 'claimable' ? view.pot : d.claimSnapshot;
  const figure = timed ? clock(view.secondsToUnlock)
    : `${formatSol(amount)} SOL`;
  const separateLabels = view.heirs.some(h => h.shareBps < 3300 || (!alias(h.key) && h.shareBps < 4000));
  const shareLabel = (h: VaultView['heirs'][number]) => (
    <><span title={h.key} className={alias(h.key) ? '' : 'mono'}>{name(h.key)}</span><strong>{h.shareBps / 100}%</strong></>
  );
  return (
    <section className="sheet deed" aria-label="Vault">
      <div className={`sky ${sky[view.phase]}`}>
        <div className="deed-head">
          <h1 className="visually-hidden">Vault deed</h1>
          <span className="status" data-phase={view.phase}>
            {timed && <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <rect x="5" y="10" width="14" height="11" rx="2" />
              <path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2" />
            </svg>}
            {phaseText[view.phase]}
          </span>
          {view.phase === 'active' && <span>Check-in due in {human(untilDue)}</span>}
          {view.phase === 'grace' && guardianHold && <span>Paused by guardian</span>}
        </div>
        {view.phase === 'settled' && <p className="paid-label">Total paid out</p>}
        <p className={`count ${figure.length > 9 ? 'long' : figure.length > 5 ? 'medium' : ''}`} aria-live="off">{figure}</p>
        <p className="count-label">{label}</p>
        {timed ? (
          <>
            <Horizon sunOffset={sunOffset} />
            <div className="timeline">
              <div className="rail-top"><span className="due" style={{ left: `clamp(4em, ${dueAt * 100}%, 100% - 4em)` }}>Check-in due</span></div>
              <div className="rail" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)} aria-label="Time elapsed toward unlock">
                <i className="hatching" style={{ left: `${dueAt * 100}%` }} />
                <span data-phase={view.phase} style={{ transform: `scaleX(${progress})` }} />
                <i className="due-mark" style={{ left: `${dueAt * 100}%` }} />
                <i className="pointer" style={{ left: `${progress * 100}%` }} />
              </div>
              <div className="rail-legend"><span>Last check-in</span><span>Heirs may claim</span></div>
            </div>
          </>
        ) : (
          <>
            <div className={`bands ${separateLabels ? 'compact' : ''}`} aria-hidden={separateLabels}>
              {view.heirs.map(h => (
                <div key={h.key} style={{ width: `${h.shareBps / 100}%` }}>
                  {!separateLabels && shareLabel(h)}
                </div>
              ))}
            </div>
            {separateLabels && <div className="band-key">
              {view.heirs.map(h => <div key={h.key}>{shareLabel(h)}</div>)}
            </div>}
          </>
        )}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="register">
        <div className="ledger-head">
          <h2>Heirs</h2>
          {isOwner && ownerAddr === d.owner && <CopyHeirLink key={d.owner} owner={d.owner} />}
        </div>
        <table className="ledger" aria-label="Heir shares">
          <thead>
            <tr>
              <th>Heir</th>
              <th className="num">Share</th>
              <th className="num">{view.phase === 'claiming' || view.phase === 'settled' ? 'SOL owed' : 'SOL today'}</th>
              <th className="num">Claimed</th>
            </tr>
          </thead>
          <tbody>
            {view.heirs.map((h) => (
              <tr key={h.key}>
                <td>
                  {alias(h.key) && <strong>{alias(h.key)} </strong>}
                  <span className="muted mono" title={h.key}>{short(h.key)}</span>
                </td>
                <td className="num"><span className="share-bar" aria-hidden="true"><i style={{ width: `${h.shareBps / 100}%` }} /></span>{(h.shareBps / 100).toFixed(h.shareBps % 100 ? 2 : 0)}%</td>
                <td className="num">{formatSol(h.estimateLamports)}</td>
                <td className="num">{h.claimed ? 'yes' : 'no'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="facts">
          <div>
            <dt>Balance in vault</dt>
            <dd>{formatSol(view.pot)} SOL</dd>
          </div>
          <div>
            <dt>Check in every</dt>
            <dd>{human(Number(d.checkinIntervalSecs))}</dd>
          </div>
          <div>
            <dt>Grace period</dt>
            <dd>{human(Number(d.gracePeriodSecs))}</dd>
          </div>
          <div>
            <dt>Guardian</dt>
            <dd>{d.guardian.__option === 'Some' ? `${name(d.guardian.value)}, ${d.pausesUsed} of 3 pauses used` : 'none'}</dd>
          </div>
          <div>
            <dt>Handoff guide hash</dt>
            <dd>{d.guideHash.some((b) => b !== 0) ? hex(d.guideHash).slice(0, 16) + '…' : 'not set'}</dd>
          </div>
          <div>
            <dt>Vault account</dt>
            <dd>
              <a href={explorerAddress(snap.address)} target="_blank" rel="noreferrer">
                {short(snap.address)}
              </a>
              {pausedNow ? ', guardian pause active' : ''}
            </dd>
          </div>
        </dl>
      </div>
    </section>
  );
}

// ---------------- owner ----------------

type PanelProps = {
  me: TransactionSigner;
  snap: VaultSnapshot | null;
  view: VaultView | null;
  pending: PendingTx | null;
  setPending: (p: PendingTx | null) => void;
  done: (text: string) => (sig: string) => void;
};

function OwnerPanel(props: PanelProps & { personas: Personas; walletAddr: Address | null; loading: boolean; balance?: bigint }) {
  const { snap, view, loading } = props;
  if (loading) return <section className="sheet"><p className="muted">Loading vault details…</p></section>;
  if (!snap || !view) return <SetupForm {...props} />;
  return (
    <>
      <CheckIn {...props} snap={snap} view={view} />
      <Funds {...props} snap={snap} view={view} />
      <UsdcOwner {...props} ownerAddr={snap.data.owner} snap={snap} view={view} />
      <GuideComposer {...props} snap={snap} />
      {view.phase === 'claiming' && (
        <p className="notice" data-close="waiting">
          Heirs have started claiming, so the owner can no longer change or withdraw from this vault. You can close it once every heir has
          claimed their SOL: a “Close the settled vault” section then appears here.
        </p>
      )}
      {view.phase === 'settled' && <CloseSettled {...props} snap={snap} />}
    </>
  );
}

function CloseSettled({ me, snap, pending, setPending, done }: PanelProps & { snap: VaultSnapshot }) {
  const mine = pending?.explain.action === 'close_settled';
  const owner = snap.data.owner;
  const [plan, setPlan] = useState<CloseOut | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => closeOut(rpc, me, owner).then((p) => live && setPlan(p)).catch(() => {});
    load();
    const id = setInterval(load, 5000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [me, owner]);
  const withTokens = (plan?.ixs.length ?? 0) > 1;
  return (
    <section className="sheet close-out">
      <h2>Close the settled vault</h2>
      <p className="small muted">Every heir has claimed their SOL. Closing returns the vault&apos;s rent deposit to the owner and frees the address for a new vault.</p>
      {plan?.blocker && (
        <p className="notice" data-close="held">
          The vault cannot close yet. {plan.blocker}
        </p>
      )}
      {mine && pending ? (
        <Review tx={pending} onCancel={() => setPending(null)} onDone={done('Vault closed')} />
      ) : (
        <div className="row">
          <button
            className="btn btn-danger"
            disabled={!!pending || !plan || !!plan.blocker}
            onClick={() =>
              setPending({
                title: 'Close the settled vault',
                signer: me,
                confirmLabel: 'Sign and close',
                build: async () => {
                  const p = await closeOut(rpc, me, owner);
                  if (p.blocker) throw new Error(p.blocker);
                  return p.ixs;
                },
                rows: [
                  ['Program', withTokens ? 'Heirloom close_token_vault, then close_settled' : 'Heirloom close_settled'],
                  ['Returns to the owner', `${formatSol(snap.lamports)} SOL rent deposit${withTokens ? ', plus the USDC accounts\u2019 rent and any USDC that arrived after settlement' : ''}`],
                ],
                explain: { action: 'close_settled', owner, amountLamports: snap.lamports.toString() },
              })
            }
          >
            Review close with Claude
          </button>
        </div>
      )}
    </section>
  );
}

function SetupForm({ me, personas, walletAddr, pending, setPending, done, balance }: PanelProps & { personas: Personas; walletAddr: Address | null; balance?: bigint }) {
  const [heirs, setHeirs] = useState([
    { key: personas.heirA.address as string, pct: '60' },
    { key: personas.heirB.address as string, pct: '40' },
  ]);
  const [interval, setIntervalS] = useState('90');
  const [grace, setGrace] = useState('30');
  const [guardianChoice, setGuardianChoice] = useState<'demo' | 'wallet' | 'none'>('demo');
  // A connected wallet that is not the signer here can be named, so it can later claim or pause.
  const otherWallet = walletAddr && walletAddr !== me.address ? walletAddr : null;
  const [deposit, setDeposit] = useState('0.2');
  const total = heirs.reduce((s, h) => s + (Number(h.pct) || 0), 0);
  const amount = parseSol(deposit);
  const valid = heirs.every((h) => isAddress(h.key) && Number(h.pct) > 0) && Math.abs(total - 100) < 1e-9 && amount != null;

  function review() {
    const hs = heirs.map((h) => ({ key: h.key as Address, shareBps: Math.round(Number(h.pct) * 100) }));
    const guardian = guardianChoice === 'demo' ? personas.guardian.address : guardianChoice === 'wallet' && otherWallet ? otherWallet : null;
    setPending({
      title: 'Create the vault and lock SOL',
      signer: me,
      confirmLabel: 'Sign and create vault',
      build: async () => {
        const ixs = [await ixInitialize({ owner: me, heirs: hs, intervalSecs: Number(interval), graceSecs: Number(grace), guardian })];
        if (amount && amount > 0n) ixs.push(await ixDeposit(me, amount));
        return ixs;
      },
      rows: [
        ['Program', 'Heirloom initialize + deposit'],
        ['Heirs', hs.map((h) => `${h.key} ${h.shareBps / 100}%`).join('\n')],
        ['Check-in every', human(Number(interval))],
        ['Grace period', human(Number(grace))],
        ['Guardian', guardian ?? 'none'],
        ['Locked now', `${deposit} SOL`],
      ],
      explain: {
        action: 'initialize',
        owner: me.address,
        amountLamports: (amount ?? 0n).toString(),
        draft: { heirs: hs, intervalSecs: Number(interval), graceSecs: Number(grace), guardian },
      },
    });
  }

  return (
    <section className="sheet">
      <h2>Set up your vault</h2>
      <p className="small muted">Name who inherits, how often you will check in, and how much SOL to protect.</p>
      {pending ? (
        <Review tx={pending} onCancel={() => setPending(null)} onDone={done('Vault created')} />
      ) : (
        <div className="form setup">
          {heirs.map((h, i) => (
            <div className="heir-row" key={i}>
              <label className="field">
                Heir {i + 1} address
                <input className="mono" title={h.key} value={h.key} aria-invalid={!isAddress(h.key)} onChange={(e) => setHeirs(heirs.map((x, j) => (j === i ? { ...x, key: e.target.value.trim() } : x)))} />
              </label>
              <label className="field">
                Share %
                <input inputMode="decimal" value={h.pct} onChange={(e) => setHeirs(heirs.map((x, j) => (j === i ? { ...x, pct: e.target.value } : x)))} />
              </label>
            </div>
          ))}
          <div className="row share-actions">
            {heirs.length < 5 && (
              <button className="btn" onClick={() => setHeirs([...heirs, { key: '', pct: '0' }])}>
                Add heir
              </button>
            )}
            {heirs.length > 1 && (
              <button className="btn-quiet btn-danger btn" onClick={() => setHeirs(heirs.slice(0, -1))}>
                Remove last
              </button>
            )}
            {otherWallet && heirs.length > 1 && !heirs.some((h) => h.key === otherWallet) && (
              <button className="btn-quiet btn" onClick={() => setHeirs(heirs.map((x, j) => (j === heirs.length - 1 ? { ...x, key: otherWallet } : x)))}>
                Name my wallet as heir {heirs.length}
              </button>
            )}
            <span className={Math.abs(total - 100) < 1e-9 ? 'muted small' : 'error'}>Shares total {total}%</span>
          </div>
          <div className="grid-2">
            <label className="field">
              Check in every
              <select value={interval} onChange={(e) => setIntervalS(e.target.value)}>
                <option value="90">90 seconds (demo)</option>
                <option value="86400">1 day</option>
                <option value="2592000">30 days</option>
                <option value="15552000">180 days</option>
              </select>
            </label>
            <label className="field">
              Grace period
              <select value={grace} onChange={(e) => setGrace(e.target.value)}>
                <option value="30">30 seconds (demo)</option>
                <option value="604800">7 days</option>
                <option value="2592000">30 days</option>
              </select>
            </label>
          </div>
          <div className="grid-2 deposit-fields">
            <label className="field">
              SOL to lock now
              <input inputMode="decimal" value={deposit} aria-invalid={amount == null} onChange={(e) => setDeposit(e.target.value)} />
            </label>
            <label className="field">
              Guardian
              <select value={guardianChoice} onChange={(e) => setGuardianChoice(e.target.value as 'demo' | 'wallet' | 'none')}>
                <option value="demo">Demo Guardian {short(personas.guardian.address)}</option>
                {otherWallet && <option value="wallet">My wallet {short(otherWallet)}</option>}
                <option value="none">No guardian</option>
              </select>
            </label>
          </div>
          {balance != null && amount != null && balance < amount + 10_000_000n && (
            <p className="notice">This wallet holds {formatSol(balance)} SOL. Use “Add test SOL” in the top bar first.</p>
          )}
          <div className="row" style={{ marginTop: 0 }}>
            <button className="btn btn-primary" disabled={!valid} onClick={review}>
              Review with Claude
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function CheckIn({ me, view, setPending, pending, done }: PanelProps & { snap: VaultSnapshot; view: VaultView }) {
  const [thread, setThread] = useState<{ role: 'assistant' | 'owner'; text: string }[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const started = useRef(false);
  const canAct = view.phase === 'active' || view.phase === 'grace' || view.phase === 'claimable';
  const mine = pending?.explain.action === 'heartbeat';

  const talk = useCallback(
    async (history: { role: 'assistant' | 'owner'; text: string }[]) => {
      setBusy(true);
      setErr(null);
      try {
        const r = await fetch('/api/ai/checkin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ owner: me.address, history }) });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? 'Assistant unavailable');
        setThread([...history, { role: 'assistant', text: j.reply }]);
      } catch (e) {
        setErr((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [me.address],
  );

  useEffect(() => {
    if (!started.current && canAct) {
      started.current = true;
      talk([]);
    }
  }, [canAct, talk]);

  function signCheckIn() {
    setPending({
      title: 'Check in: prove you are still here',
      signer: me,
      confirmLabel: 'Sign check-in',
      build: async () => [await ixHeartbeat(me, me.address)],
      rows: [
        ['Program', 'Heirloom heartbeat'],
        ['Moves funds', 'no'],
      ],
      explain: { action: 'heartbeat', owner: me.address },
    });
  }

  if (!canAct) return null;
  return (
    <section className="sheet checkin">
      <div className="sheet-head">
        <h2>Check-in</h2>
        <span className="small muted">
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
            <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V5ZM8 8h8m-8 4h5" />
          </svg>
          with Claude
        </span>
      </div>
      <div className="thread" aria-live="polite">
        {thread.map((m, i) => (
          <div className="message" data-from={m.role} key={i}>
            <span className="who">{m.role === 'owner' ? 'You' : 'Claude'}</span>
            <p>{m.text}</p>
          </div>
        ))}
        {busy && <div className="message"><span className="small muted">Waiting for Claude…</span></div>}
        {err && <p className="error">{err}</p>}
      </div>
      {mine && pending ? (
        <Review tx={pending} onCancel={() => setPending(null)} onDone={(sig) => { setThread((t) => [...t, { role: 'assistant', text: 'Check-in recorded on-chain. The timer starts over from now.' }]); done('Checked in')(sig); }} />
      ) : (
        <>
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              if (!draft.trim()) return;
              const h = [...thread, { role: 'owner' as const, text: draft.trim() }];
              setThread(h);
              setDraft('');
              talk(h);
            }}
          >
            <input aria-label="Reply to Claude" placeholder="Reply to Claude (optional)" value={draft} onChange={(e) => setDraft(e.target.value)} />
            <button className="btn" type="submit" disabled={busy || !draft.trim()}>
              Send
            </button>
          </form>
          <div className="row sign-checkin">
            <button className="btn btn-primary" onClick={signCheckIn} disabled={!!pending}>
              Sign check-in
            </button>
            <span className="small muted">Only your wallet signature resets the timer.</span>
          </div>
        </>
      )}
    </section>
  );
}

function Funds({ me, view, pending, setPending, done }: PanelProps & { snap: VaultSnapshot; view: VaultView }) {
  const [amt, setAmt] = useState('0.05');
  const amount = parseSol(amt);
  const mine = pending && ['deposit', 'withdraw', 'cancel'].includes(String(pending.explain.action));
  const active = view.phase === 'active' || view.phase === 'grace' || view.phase === 'claimable';
  if (!active) return null;

  function go(kind: 'deposit' | 'withdraw' | 'cancel') {
    if (kind !== 'cancel' && !amount) return;
    setPending({
      title: kind === 'deposit' ? 'Add SOL to the vault' : kind === 'withdraw' ? 'Take SOL back out' : 'Close the vault and take everything back',
      signer: me,
      confirmLabel: kind === 'deposit' ? 'Sign deposit' : kind === 'withdraw' ? 'Sign withdrawal' : 'Sign and close',
      build: async () =>
        kind === 'cancel' ? await ixsCancel(rpc, me) : [kind === 'deposit' ? await ixDeposit(me, amount!) : await ixWithdraw(me, amount!)],
      rows: [
        ['Program', `Heirloom ${kind}`],
        ['Amount', kind === 'cancel' ? `${formatSol(view.pot)} SOL plus the account rent` : `${amt} SOL`],
      ],
      explain: { action: kind, owner: me.address, amountLamports: kind === 'cancel' ? view.pot.toString() : (amount ?? 0n).toString() },
    });
  }

  return (
    <section className="sheet funds">
      <h2>Funds</h2>
      {mine && pending ? (
        <Review tx={pending} onCancel={() => setPending(null)} onDone={done('Done')} />
      ) : (
        <>
          <label className="field">
            <span className="visually-hidden">Amount in SOL</span>
            <input inputMode="decimal" value={amt} aria-invalid={amount == null} onChange={(e) => setAmt(e.target.value)} />
            <span aria-hidden="true">SOL</span>
          </label>
          <div className="row">
            <button className="btn" onClick={() => go('deposit')} disabled={!amount || !!pending}>
              Deposit
            </button>
            <button className="btn" onClick={() => go('withdraw')} disabled={!amount || !!pending}>
              Withdraw
            </button>
            <button className="btn-quiet btn-danger btn" onClick={() => go('cancel')} disabled={!!pending}>
              Close vault
            </button>
          </div>
          <p className="small muted">Any of these also counts as a check-in.</p>
        </>
      )}
    </section>
  );
}

function GuideComposer({ me, snap, view, pending, setPending, done }: PanelProps & { snap: VaultSnapshot }) {
  const [notes, setNotes] = useState('');
  const [guide, setGuide] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const mine = pending?.explain.action === 'set_guide_hash';
  const onChain = snap.data.guideHash.some((b) => b !== 0);
  if (!view || !(view.phase === 'active' || view.phase === 'grace' || view.phase === 'claimable')) return null;

  async function draftGuide() {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch('/api/ai/guide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ owner: me.address, notes }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? 'Could not write the guide');
      setGuide(j.guide);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function seal() {
    if (!guide) return;
    const h = await sha256(guide);
    setPending({
      title: 'Seal the handoff guide on-chain',
      signer: me,
      confirmLabel: 'Sign and seal guide',
      build: async () => [await ixSetGuideHash(me, h)],
      rows: [
        ['Program', 'Heirloom set_guide_hash'],
        ['SHA-256', hex(h)],
        ['Stored on-chain', 'only the hash, never the text'],
      ],
      explain: { action: 'set_guide_hash', owner: me.address },
    });
  }

  return (
    <section className="sheet">
      <div className="sheet-head">
        <h2>Handoff guide</h2>
        <span className="small muted">{onChain ? 'hash sealed on-chain' : 'not sealed yet'}</span>
      </div>
      <p className="small muted">
        Write rough notes: what exists, where it is kept, who to call. Claude turns them into steps your heirs can follow. Never type a seed phrase or key.
      </p>
      {mine && pending ? (
        <Review
          tx={pending}
          onCancel={() => setPending(null)}
          onDone={(sig) => {
            if (guide) writeGuide(snap.address, guide);
            done('Guide sealed')(sig);
          }}
        />
      ) : (
        <div className="form" style={{ marginTop: 12 }}>
          <textarea
            aria-label="Notes for your heirs"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Hardware wallet is in the fire safe at home, the PIN is with my sister Mina. Exchange account at Coinbase under my email. Call Mr. Lee at the family law office first."
          />
          {err && <p className="error">{err}</p>}
          <div className="row" style={{ marginTop: 0 }}>
            <button className="btn" onClick={draftGuide} disabled={busy || notes.trim().length < 10} aria-busy={busy}>
              {busy ? 'Claude is writing…' : 'Draft guide with Claude'}
            </button>
          </div>
          {guide && (
            <>
              <div className="guide">{guide}</div>
              <div className="row" style={{ marginTop: 0 }}>
                <button className="btn btn-primary" onClick={seal} disabled={!!pending}>
                  Seal hash on-chain
                </button>
                <span className="small muted">The text stays in this browser in the prototype.</span>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------- heir ----------------

/** A claim costs one signature fee; below this the wallet cannot pay it. */
const CLAIM_FEE_LAMPORTS = 10_000n;

function HeirPanel({ me, ownerAddr, snap, view, pending, setPending, done, balance }: PanelProps & { ownerAddr: Address; balance?: bigint }) {
  const [guideOk, setGuideOk] = useState<null | { text: string; verified: boolean }>(null);
  const idx = snap ? snap.data.heirs.findIndex((h) => h.key === me.address) : -1;
  const heir = view && idx >= 0 ? view.heirs[idx] : null;
  const onChainHash = snap ? hex(snap.data.guideHash) : '';
  const hasHash = !!snap && snap.data.guideHash.some((b) => b !== 0);

  useEffect(() => {
    if (!snap || !heir?.claimed || !hasHash) return setGuideOk(null);
    const text = readGuide(snap.address);
    if (!text) return setGuideOk(null);
    sha256(text).then((h) => setGuideOk({ text, verified: hex(h) === onChainHash }));
  }, [snap, heir?.claimed, hasHash, onChainHash]);

  if (!snap || !view) {
    return (
      <section className="sheet">
        <h2>Nothing to inherit yet</h2>
        <p className="small muted">This owner has no vault. When they create one and name you, it appears here.</p>
      </section>
    );
  }
  if (!heir) {
    return (
      <section className="sheet">
        <h2>You are not an heir here</h2>
        <p className="small muted">This vault names other wallets. Claims from any other wallet fail on-chain.</p>
      </section>
    );
  }
  const unclaimedOthers = view.heirs.filter((h, i) => i !== idx && !h.claimed).length;
  const payout = unclaimedOthers === 0 ? view.pot : heir.estimateLamports;
  const canClaim = !heir.claimed && (view.phase === 'claimable' || view.phase === 'claiming');

  function review() {
    setPending({
      title: 'Claim your share',
      signer: me,
      confirmLabel: 'Sign and claim',
      build: async () => [await ixClaim(me, ownerAddr)],
      rows: [
        ['Program', 'Heirloom claim'],
        ['Your share', `${heir!.shareBps / 100}%`],
        ['You receive', `${formatSol(payout)} SOL`],
      ],
      explain: { action: 'claim', owner: ownerAddr },
    });
  }

  return (
    <>
    <section className="sheet">
      <h2>{heir.claimed ? 'You have claimed' : canClaim ? 'Your share is ready' : 'Waiting'}</h2>
      <p className="small">
        {heir.claimed
          ? 'Your share is in your wallet.'
          : canClaim
            ? `You can claim ${formatSol(payout)} SOL, your ${heir.shareBps / 100}% share.`
            : `The owner is still checking in. If they stop, you can claim in ${clock(view.secondsToUnlock)}.`}
      </p>
      {canClaim && balance != null && balance < CLAIM_FEE_LAMPORTS && (
        <p className="notice" data-fee="sol">
          This wallet holds {formatSol(balance)} SOL, too little to pay the network fee for a claim. Use “Add test SOL” in the top bar first.
        </p>
      )}
      {pending?.explain.action === 'claim' ? (
        <Review tx={pending} onCancel={() => setPending(null)} onDone={done('Share claimed')} />
      ) : (
        canClaim && (
          <div className="row">
            <button className="btn btn-primary" onClick={review}>
              Review claim with Claude
            </button>
          </div>
        )
      )}
      {heir.claimed && (
        <div style={{ marginTop: 16 }}>
          <h3>Handoff guide</h3>
          {!hasHash ? (
            <p className="small muted">The owner did not seal a guide.</p>
          ) : guideOk ? (
            <>
              <p className={guideOk.verified ? 'sim-ok small' : 'error'}>
                {guideOk.verified ? 'Matches the SHA-256 sealed on-chain.' : 'Does not match the on-chain hash. Do not trust this copy.'}
              </p>
              <div className="guide" style={{ marginTop: 8 }}>{guideOk.text}</div>
            </>
          ) : (
            <p className="small muted">A guide hash is sealed on-chain ({onChainHash.slice(0, 12)}…). The text was not found in this browser.</p>
          )}
        </div>
      )}
    </section>
    <UsdcHeir me={me} ownerAddr={ownerAddr} snap={snap} view={view} pending={pending} setPending={setPending} done={done} balance={balance} />
    </>
  );
}

// ---------------- guardian ----------------

function GuardianPanel({ me, ownerAddr, snap, view, pending, setPending, done }: PanelProps & { ownerAddr: Address }) {
  const [mins, setMins] = useState('5');
  if (!snap || !view) {
    return (
      <section className="sheet">
        <h2>No vault to guard</h2>
        <p className="small muted">The owner has not created a vault yet.</p>
      </section>
    );
  }
  const isGuardian = snap.data.guardian.__option === 'Some' && snap.data.guardian.value === me.address;
  const open = view.phase === 'active' || view.phase === 'grace' || view.phase === 'claimable';
  const secs = Math.round(Number(mins) * 60);
  // The program holds the unlock until now + pause; it does not add the pause to the unlock time.
  const tooShort = view.phase !== 'claimable' && secs > 0 && secs <= view.secondsToUnlock;
  return (
    <section className="sheet">
      <h2>Guardian</h2>
      <p className="small">
        {isGuardian
          ? 'If you know the owner is alive but cannot check in, you can delay the unlock. You can never move funds.'
          : 'This wallet is not the guardian of this vault.'}
      </p>
      {pending?.explain.action === 'guardian_pause' ? (
        <Review tx={pending} onCancel={() => setPending(null)} onDone={done('Unlock delayed')} />
      ) : (
        isGuardian &&
        open && (
          <>
            <label className="field" style={{ marginTop: 12 }}>
              Delay the unlock by (minutes)
              <input inputMode="numeric" value={mins} onChange={(e) => setMins(e.target.value)} aria-invalid={!(secs > 0 && secs <= 2592000)} />
            </label>
            <p className="small muted" data-pause={tooShort ? 'no-effect' : 'holds'}>
              {tooShort
                ? `A pause counts from the moment you sign. Heirs cannot claim for another ${human(view.secondsToUnlock)} anyway, so a pause of ${human(secs)} would use one of your three pauses and change nothing. Choose a longer one.`
                : 'A pause counts from the moment you sign: heirs cannot claim until it ends, even if the timer runs out first.'}
            </p>
            <div className="row">
              <button
                className="btn btn-primary"
                disabled={!(secs > 0 && secs <= 2592000) || snap.data.pausesUsed >= 3}
                onClick={() =>
                  setPending({
                    title: 'Delay the unlock',
                    signer: me,
                    confirmLabel: 'Sign pause',
                    build: async () => [await ixGuardianPause(me, ownerAddr, secs)],
                    rows: [
                      ['Program', 'Heirloom guardian_pause'],
                      ['Delay', human(secs)],
                      ['Effect', tooShort ? 'none: heirs could not claim before then anyway' : `heirs cannot claim for ${human(secs)} from signing`],
                      ['Pauses used', `${snap.data.pausesUsed} of 3`],
                    ],
                    explain: { action: 'guardian_pause', owner: ownerAddr, pauseSecs: secs },
                  })
                }
              >
                Review pause with Claude
              </button>
              <span className="small muted">{snap.data.pausesUsed} of 3 pauses used</span>
            </div>
          </>
        )
      )}
    </section>
  );
}
