'use client';

// USDC next to SOL: the owner's deposit and withdraw, the heir's claim (and any amount the sweep
// left pending), in the same sheets and Review card as the SOL actions.
import { useCallback, useEffect, useState } from 'react';
import type { Address, TransactionSigner } from '@solana/kit';
import { rpc } from '@/lib/tx';
import { CLUSTER_LABEL } from '@/lib/config';
import { VaultStatus, formatSol, type VaultSnapshot, type VaultView } from '@/lib/heirloom';
import {
  CIRCLE_FAUCET,
  fetchUsdc,
  formatUsdc,
  ixTokenDeposit,
  ixTokenWithdraw,
  ixsTokenClaim,
  parseUsdc,
  pendingTotal,
  programHasTokens,
  readTokenAccount,
  tokenPayout,
  usdcAccount,
  type TokenAccountState,
  type UsdcState,
} from '@/lib/usdc';
import { Review, type PendingTx } from './Review';

type Props = {
  me: TransactionSigner;
  ownerAddr: Address;
  snap: VaultSnapshot;
  view: VaultView;
  pending: PendingTx | null;
  setPending: (p: PendingTx | null) => void;
  done: (text: string) => (sig: string) => void;
};

export const UPGRADE_NOTE = 'USDC arrives with the next program upgrade.';

/** Polls the vault's USDC side and the signer's own USDC account. `null` while loading. */
export function useUsdc(ownerAddr: Address | null, me: Address | null) {
  const [state, setState] = useState<{ u: UsdcState; mine: TokenAccountState | null } | null>(null);
  const load = useCallback(async () => {
    if (!ownerAddr) return;
    try {
      const supported = await programHasTokens(rpc);
      const u = supported ? await fetchUsdc(rpc, ownerAddr, true) : ({ supported: false } as UsdcState);
      const mine = supported && me ? await readTokenAccount(rpc, await usdcAccount(me)) : null;
      setState({ u, mine });
    } catch {
      /* keep the last state; the SOL side reports RPC errors */
    }
  }, [ownerAddr, me]);
  useEffect(() => {
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [load]);
  return { state, reload: load };
}

function Notes({ heir }: { heir?: boolean }) {
  return (
    <ul className="small muted" style={{ marginTop: 12, paddingLeft: 18 }}>
      {heir && <li>USDC that reaches the vault after the first USDC claim goes to the last heir who claims. If you expect a transfer to arrive, wait for it before you claim.</li>}
      <li>USDC is issued by Circle, which can freeze any USDC account, including the vault&apos;s. While it is frozen nothing can move.</li>
      <li>
        This prototype uses devnet USDC (no real value). Get some at the{' '}
        <a href={CIRCLE_FAUCET} target="_blank" rel="noreferrer">
          Circle faucet
        </a>{' '}
        (choose Solana Devnet).
      </li>
    </ul>
  );
}

function Unsupported() {
  return (
    <section className="sheet" data-usdc="unsupported">
      <h2>USDC</h2>
      <p className="notice">{UPGRADE_NOTE}</p>
      <p className="small muted">The Heirloom program on {CLUSTER_LABEL} holds SOL only today. USDC deposits and claims switch on here after the upgrade.</p>
    </section>
  );
}

export function UsdcOwner(props: Props) {
  const { me, ownerAddr, view, pending, setPending, done } = props;
  const { state, reload } = useUsdc(ownerAddr, me.address);
  const [amt, setAmt] = useState('10');
  const amount = parseUsdc(amt);
  const active = view.phase === 'active' || view.phase === 'grace' || view.phase === 'claimable';
  if (!state) return <section className="sheet"><div className="skeleton" style={{ height: '5rem' }} /></section>;
  if (!state.u.supported) return <Unsupported />;
  const inVault = state.u.vaultToken.amount;
  const mine = state.mine?.amount ?? 0n;
  const myAction = pending && ['token_deposit', 'token_withdraw'].includes(String(pending.explain.action));
  const finish = (text: string) => (sig: string) => {
    reload();
    done(text)(sig);
  };

  function go(kind: 'deposit' | 'withdraw') {
    if (!amount) return;
    setPending({
      title: kind === 'deposit' ? 'Add USDC to the vault' : 'Take USDC back out',
      signer: me,
      confirmLabel: kind === 'deposit' ? 'Sign USDC deposit' : 'Sign USDC withdrawal',
      build: async () => [kind === 'deposit' ? await ixTokenDeposit(me, amount) : await ixTokenWithdraw(me, amount)],
      rows: [
        ['Program', `Heirloom token_${kind}`],
        ['Amount', `${formatUsdc(amount)} USDC`],
        [kind === 'deposit' ? 'From' : 'To', 'your USDC account'],
      ],
      explain: { action: `token_${kind}`, owner: ownerAddr, amountUsdcUnits: amount.toString() },
    });
  }

  return (
    <section className="sheet" data-usdc="owner">
      <div className="sheet-head">
        <h2>USDC</h2>
        <span className="small muted">devnet USDC only</span>
      </div>
      <dl className="facts">
        <dt>In the vault</dt>
        <dd className="mono">{formatUsdc(inVault)} USDC{state.u.vaultToken.frozen ? ' (frozen by the issuer)' : ''}</dd>
        <dt>In your wallet</dt>
        <dd className="mono">{formatUsdc(mine)} USDC</dd>
      </dl>
      {myAction && pending ? (
        <Review tx={pending} onCancel={() => setPending(null)} onDone={finish('Done')} />
      ) : active ? (
        <>
          <label className="field" style={{ marginTop: 12 }}>
            Amount in USDC
            <input inputMode="decimal" value={amt} aria-invalid={amount == null} onChange={(e) => setAmt(e.target.value)} />
          </label>
          <div className="row">
            <button className="btn" onClick={() => go('deposit')} disabled={!amount || !!pending || mine < (amount ?? 0n)}>
              Deposit USDC
            </button>
            <button className="btn" onClick={() => go('withdraw')} disabled={!amount || !!pending || inVault < (amount ?? 0n)}>
              Withdraw USDC
            </button>
          </div>
          <p className="small muted" style={{ marginTop: 8 }}>
            Either one also counts as a check-in. Heirs get USDC by the same shares as SOL. &ldquo;Close vault&rdquo; above also returns the vault&apos;s USDC to you.
          </p>
        </>
      ) : (
        <p className="small muted">Heirs have started claiming, so USDC can no longer be added or taken out.</p>
      )}
      <Notes />
    </section>
  );
}

/** Fee plus the rent of a new USDC account (0.00204 SOL), which the heir pays if they have none. */
const USDC_CLAIM_NEEDS_LAMPORTS = 2_100_000n;

export function UsdcHeir(props: Props & { balance?: bigint }) {
  const { me, ownerAddr, snap, view, pending, setPending, done, balance } = props;
  const { state, reload } = useUsdc(ownerAddr, me.address);
  const idx = snap.data.heirs.findIndex((h) => h.key === me.address);
  if (idx < 0) return null;
  if (!state) return <section className="sheet"><div className="skeleton" style={{ height: '5rem' }} /></section>;
  if (!state.u.supported) return <Unsupported />;
  const u = state.u;
  const pay = tokenPayout(snap.data, u, idx);
  const unlocked = view.phase === 'claimable' || view.phase === 'claiming' || view.phase === 'settled';
  const claimedBit = ((u.record?.claimedBitmap ?? 0) & (1 << idx)) !== 0;
  const myPending = u.record?.pending[idx] ?? 0n;
  const settled = u.record?.status === VaultStatus.Settled;
  const nothing = u.vaultToken.amount === 0n && pendingTotal(u.record) === 0n;
  const canClaim = unlocked && pay.kind !== 'none' && !settled && !(pay.kind === 'share' && nothing);
  const mine = pending?.explain.action === 'token_claim';

  let heading: string;
  let line: string;
  if (pay.kind === 'pending') {
    heading = 'USDC waiting for you';
    line = `The sweep could not pay ${formatUsdc(myPending)} USDC to your USDC account, so it was kept for you. Collect it now.`;
  } else if (claimedBit || settled) {
    heading = 'You have claimed your USDC';
    line = 'Your USDC share is in your wallet.';
  } else if (nothing) {
    heading = 'No USDC in this vault';
    line = 'The owner has not deposited USDC. If some arrives, your share shows up here.';
  } else if (!unlocked) {
    heading = 'USDC, waiting';
    line = `The vault holds ${formatUsdc(u.vaultToken.amount)} USDC. Your ${snap.data.heirs[idx].shareBps / 100}% share becomes claimable with the SOL.`;
  } else {
    heading = 'Your USDC share is ready';
    line = `You can claim ${formatUsdc(pay.amount)} USDC${pay.last ? ', everything left, as the last heir to claim' : `, your ${snap.data.heirs[idx].shareBps / 100}% share`}.`;
  }

  function review() {
    setPending({
      title: pay.kind === 'pending' ? 'Collect your USDC' : 'Claim your USDC share',
      signer: me,
      confirmLabel: pay.kind === 'pending' ? 'Sign and collect' : 'Sign and claim USDC',
      build: async () => ixsTokenClaim(me, ownerAddr),
      rows: [
        ['Program', 'Heirloom token_claim'],
        ['You receive', `${formatUsdc(pay.amount)} USDC`],
        ['To', 'your USDC account (created if needed)'],
        ['You pay', 'the network fee, and the account rent if a USDC account must be created'],
      ],
      explain: { action: 'token_claim', owner: ownerAddr, amountUsdcUnits: pay.amount.toString() },
    });
  }

  return (
    <section className="sheet" data-usdc="heir">
      <h2>{heading}</h2>
      <p className="small">{line}</p>
      {canClaim && balance != null && balance < USDC_CLAIM_NEEDS_LAMPORTS && !state.mine?.exists && (
        <p className="notice" data-fee="usdc">
          This wallet holds {formatSol(balance)} SOL. Claiming USDC needs about 0.0021 SOL for the network fee and a new USDC account. Claim
          your SOL share first, or use “Add test SOL” in the top bar.
        </p>
      )}
      {canClaim && balance != null && balance < 10_000n && state.mine?.exists && (
        <p className="notice" data-fee="usdc">
          This wallet holds {formatSol(balance)} SOL, too little to pay the network fee. Use “Add test SOL” in the top bar first.
        </p>
      )}
      {mine && pending ? (
        <Review
          tx={pending}
          onCancel={() => setPending(null)}
          onDone={(sig) => {
            reload();
            done(pay.kind === 'pending' ? 'USDC collected' : 'USDC claimed')(sig);
          }}
        />
      ) : (
        canClaim && (
          <div className="row">
            <button className="btn btn-primary" onClick={review} disabled={!!pending}>
              {pay.kind === 'pending' ? 'Review collect with Claude' : 'Review USDC claim with Claude'}
            </button>
          </div>
        )
      )}
      <Notes heir />
    </section>
  );
}
