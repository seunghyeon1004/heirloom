// USDC side of a vault: one allowlisted mint (devnet USDC), classic SPL Token. Read helpers,
// instruction builders, and a check for whether the deployed program has token instructions.
import {
  AccountRole,
  address,
  fetchEncodedAccount,
  getAddressEncoder,
  getBase58Decoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Address,
  type GetAccountInfoApi,
  type Instruction,
  type Rpc,
  type TransactionSigner,
} from '@solana/kit';
import {
  HEIRLOOM_PROGRAM_ADDRESS,
  USDC_MINT,
  VaultStatus,
  decodeTokenVault,
  findTokenVaultPda,
  getCloseSettledInstructionAsync,
  getCloseTokenVaultInstructionAsync,
  getTokenClaimInstructionAsync,
  getTokenDepositInstructionAsync,
  getTokenWithdrawInstructionAsync,
  getTokenSweepUnclaimedInstructionAsync,
  type TokenVault,
  type Vault,
} from '../generated';
import { vaultAddress } from './heirloom';

export const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
const BPF_UPGRADEABLE = address('BPFLoaderUpgradeab1e11111111111111111111111');
export const CIRCLE_FAUCET = 'https://faucet.circle.com';
export const USDC_DECIMALS = 6;
const UNIT = 1_000_000n;

export function formatUsdc(units: bigint): string {
  const whole = units / UNIT;
  const frac = (units % UNIT).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function parseUsdc(v: string): bigint | null {
  const m = v.trim().match(/^(\d+)(?:\.(\d{0,6}))?$/);
  if (!m) return null;
  const units = BigInt(m[1]) * UNIT + BigInt((m[2] ?? '').padEnd(6, '0') || '0');
  return units > 0n ? units : null;
}

/** The associated USDC account of any wallet or PDA (it may not exist). */
export async function usdcAccount(owner: Address): Promise<Address> {
  const enc = getAddressEncoder();
  const [ata] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM,
    seeds: [enc.encode(owner), enc.encode(TOKEN_PROGRAM), enc.encode(USDC_MINT)],
  });
  return ata;
}

export type TokenAccountState = { address: Address; exists: boolean; amount: bigint; frozen: boolean };

export async function readTokenAccount(rpc: Rpc<GetAccountInfoApi>, at: Address): Promise<TokenAccountState> {
  const acc = await fetchEncodedAccount(rpc, at, { commitment: 'confirmed' });
  if (!acc.exists || acc.programAddress !== TOKEN_PROGRAM || acc.data.length < 109) return { address: at, exists: acc.exists, amount: 0n, frozen: false };
  const dv = new DataView(acc.data.buffer, acc.data.byteOffset, acc.data.length);
  return { address: at, exists: true, amount: dv.getBigUint64(64, true), frozen: acc.data[108] === 2 };
}

// ---------- does the deployed program know the token instructions? ----------

const supportCache = new WeakMap<object, Map<string, boolean>>();
const MARKER = new TextEncoder().encode('Instruction: TokenDeposit');

function contains(hay: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * True when the program at HEIRLOOM_PROGRAM_ADDRESS has the USDC instructions. Anchor logs
 * "Instruction: TokenDeposit" for that instruction, so the string is in the binary only when
 * it exists. The answer is cached per deployment slot, so a program upgrade is picked up.
 */
export async function programHasTokens(rpc: Rpc<GetAccountInfoApi>, program: Address = HEIRLOOM_PROGRAM_ADDRESS): Promise<boolean> {
  const prog = await rpc.getAccountInfo(program, { encoding: 'base64', commitment: 'confirmed' }).send();
  if (!prog.value) return false;
  const progBytes = getBase64Encoder().encode(prog.value.data[0]) as Uint8Array;
  let binaryAt: Address = program;
  let offset = 0;
  if (prog.value.owner === BPF_UPGRADEABLE) {
    // Program account: [u32 tag][programdata address]; programdata: [u32][u64 slot][option authority] then the ELF.
    binaryAt = address(getBase58Decoder().decode(progBytes.slice(4, 36)));
    offset = 45;
  }
  const head = await rpc.getAccountInfo(binaryAt, { encoding: 'base64', dataSlice: { offset: 0, length: 12 }, commitment: 'confirmed' }).send();
  if (!head.value) return false;
  // Keyed by RPC, binary account, its deploy-slot header and its lamports (which follow its size).
  const key = `${binaryAt}:${head.value.data[0]}:${head.value.lamports}`;
  if (!supportCache.has(rpc)) supportCache.set(rpc, new Map());
  const cache = supportCache.get(rpc)!;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const full = await rpc.getAccountInfo(binaryAt, { encoding: 'base64', commitment: 'confirmed' }).send();
  const bytes = full.value ? (getBase64Encoder().encode(full.value.data[0]) as Uint8Array).subarray(offset) : new Uint8Array();
  const yes = contains(bytes, MARKER);
  cache.set(key, yes);
  return yes;
}

// ---------- vault USDC state ----------

export type UsdcState = {
  supported: boolean;
  vault: Address;
  recordAddress: Address;
  record: TokenVault | null;
  vaultToken: TokenAccountState;
};

export async function fetchUsdc(rpc: Rpc<GetAccountInfoApi>, owner: Address, supported: boolean): Promise<UsdcState> {
  const vault = await vaultAddress(owner);
  const [recordAddress] = await findTokenVaultPda({ vault });
  const [rec, vaultToken] = await Promise.all([fetchEncodedAccount(rpc, recordAddress, { commitment: 'confirmed' }), readTokenAccount(rpc, await usdcAccount(vault))]);
  const record = rec.exists && rec.programAddress === HEIRLOOM_PROGRAM_ADDRESS && rec.data.length >= 140 ? decodeTokenVault(rec).data : null;
  return { supported, vault, recordAddress, record, vaultToken };
}

export const pendingTotal = (r: TokenVault | null) => (r ? r.pending.reduce((a, b) => a + b, 0n) : 0n);

/** What a token claim by heir `idx` would pay now (mirrors the program). */
export function tokenPayout(v: Vault, u: UsdcState, idx: number): { kind: 'share' | 'pending' | 'none'; amount: bigint; last: boolean } {
  const r = u.record;
  const balance = u.vaultToken.amount;
  if (r?.status === VaultStatus.Settled) return { kind: 'none', amount: 0n, last: false };
  const bitmap = r?.claimedBitmap ?? 0;
  const bit = 1 << idx;
  if (bitmap & bit) {
    const mine = r!.pending[idx] ?? 0n;
    if (mine === 0n) return { kind: 'none', amount: 0n, last: false };
    const others = pendingTotal(r) - mine;
    const settles = r!.swept && others === 0n;
    return { kind: 'pending', amount: settles ? balance : mine < balance ? mine : balance, last: settles };
  }
  const full = (1 << v.heirs.length) - 1;
  const last = ((bitmap | bit) & full) === full;
  const snapshot = r && r.status !== VaultStatus.Active ? r.claimSnapshot : balance;
  const share = (snapshot * BigInt(v.heirs[idx].shareBps)) / 10_000n;
  return { kind: 'share', amount: last ? balance : share < balance ? share : balance, last };
}

// ---------- instructions ----------

/** Idempotent create of `owner`'s USDC account, paid by `payer` (no-op if it exists). */
export async function ixCreateUsdcAccount(payer: TransactionSigner, owner: Address): Promise<Instruction> {
  return {
    programAddress: ATA_PROGRAM,
    accounts: [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer } as never,
      { address: await usdcAccount(owner), role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY },
      { address: USDC_MINT, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([1]),
  };
}

export async function ixTokenDeposit(owner: TransactionSigner, amount: bigint) {
  return getTokenDepositInstructionAsync({ owner, ownerToken: await usdcAccount(owner.address), amount });
}

export async function ixTokenWithdraw(owner: TransactionSigner, amount: bigint) {
  return getTokenWithdrawInstructionAsync({ owner, ownerToken: await usdcAccount(owner.address), amount });
}

/**
 * The heir's USDC claim (a share, or an amount the sweep could not deliver earlier). The heir
 * signs and pays: their USDC account is created first if needed, and the heir is also the
 * `payer` if the claim has to create the vault's token record.
 */
export async function ixsTokenClaim(heir: TransactionSigner, owner: Address): Promise<Instruction[]> {
  const vault = await vaultAddress(owner);
  const recipientToken = await usdcAccount(heir.address);
  return [await ixCreateUsdcAccount(heir, heir.address), await getTokenClaimInstructionAsync({ heir, payer: heir, vault, recipientToken })];
}

export type CloseOut = { ixs: Instruction[]; blocker: string | null };

/**
 * What the "close the settled vault" button sends. `close_settled` refuses while the token
 * record exists or the vault's USDC account holds tokens, so the token side is closed first in
 * the same transaction when the program allows it; otherwise `blocker` says, in plain words,
 * what is holding the close up.
 */
export async function closeOut(rpc: Rpc<GetAccountInfoApi>, caller: TransactionSigner, owner: Address): Promise<CloseOut> {
  const vault = await vaultAddress(owner);
  const vaultToken = await usdcAccount(vault);
  const closeSettled = await getCloseSettledInstructionAsync({ vault, owner, vaultToken });
  const u = await fetchUsdc(rpc, owner, true);
  if (!u.record && !u.vaultToken.exists) return { ixs: [closeSettled], blocker: null };
  const r = u.record;
  const pending = pendingTotal(r);
  const settled = r?.status === VaultStatus.Settled;
  const emptyNow = u.vaultToken.amount === 0n && pending === 0n;
  if (!settled && !emptyNow) {
    const amt = formatUsdc(u.vaultToken.amount);
    let blocker: string;
    if (pending > 0n) blocker = `${formatUsdc(pending)} USDC is still owed to an heir the sweep could not pay. The vault can close once that heir collects it.`;
    else if (!r || r.claimedBitmap === 0) blocker = `${amt} USDC is still in the vault and no heir has claimed USDC yet. It belongs to the heirs, so the vault can close only after they claim it.`;
    else blocker = `${amt} USDC is still in the vault for heirs who have not claimed. The vault can close after they claim, or a year after the first USDC claim, when it can be shared out among the heirs who did.`;
    return { ixs: [], blocker };
  }
  if (u.vaultToken.frozen && u.vaultToken.amount > 0n) return { ixs: [], blocker: "The vault's USDC account is frozen by the USDC issuer, so nothing can move until it is unfrozen." };
  const closeTokens = await getCloseTokenVaultInstructionAsync({ caller, vault, owner, tokenVault: u.recordAddress, vaultToken });
  return { ixs: [closeTokens, closeSettled], blocker: null };
}

/**
 * Permissionless: a year after the first USDC claim, share out what is left among the heirs
 * who claimed USDC. Pass every claimed heir's wallet, in heir order; the program pays their
 * USDC accounts and keeps the amount for anyone whose account is missing or frozen.
 */
export async function ixTokenSweep(owner: Address, claimedHeirs: Address[]): Promise<Instruction> {
  const vault = await vaultAddress(owner);
  const ix = await getTokenSweepUnclaimedInstructionAsync({ vault, vaultToken: await usdcAccount(vault) });
  const payees = await Promise.all(claimedHeirs.map((h) => usdcAccount(h)));
  return { ...ix, accounts: [...ix.accounts, ...payees.map((a) => ({ address: a, role: AccountRole.WRITABLE }))] };
}

/** A token claim paid to a USDC account the heir names (for example when their own is frozen). */
export async function ixTokenClaimTo(heir: TransactionSigner, owner: Address, recipientToken: Address): Promise<Instruction> {
  return getTokenClaimInstructionAsync({ heir, payer: heir, vault: await vaultAddress(owner), recipientToken });
}
