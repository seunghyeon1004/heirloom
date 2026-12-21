// A Wallet Standard test wallet for Playwright. It registers in the page exactly the way a
// browser extension does (the `wallet-standard:register-wallet` window event), so the app
// finds it through the same discovery path as Phantom or Solflare. No extension, no library.
//
// The private key never enters the page: the page asks Node to sign through an exposed
// binding, and Node records every request so a test can assert which transactions the
// wallet was asked to sign.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { getAddressDecoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, type Address } from '@solana/kit';
import type { Page } from 'playwright';

export type WalletMode = 'signTransaction' | 'signAndSendOnly';

export type SignRequest = { feature: string; accountKeys: string[]; programIds: string[] };

export class TestWallet {
  readonly address: Address;
  readonly requests: SignRequest[] = [];
  private readonly key: KeyObject;

  constructor(readonly name = 'Heirloom Test Wallet') {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    this.key = privateKey;
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
    this.address = getAddressDecoder().decode(raw);
  }

  static fromSeed(seed: Uint8Array, name?: string) {
    const w = Object.create(TestWallet.prototype) as TestWallet;
    const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]);
    const key = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
    const raw = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x!, 'base64url');
    Object.assign(w, { key, address: getAddressDecoder().decode(raw), requests: [], name: name ?? 'Heirloom Test Wallet' });
    return w;
  }

  /** Signs a wire transaction in place (our signature slot only) and records the request. */
  signWire(wire: Uint8Array, feature: string): Uint8Array {
    const tx = getTransactionDecoder().decode(wire);
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    const keys = msg.staticAccounts.map(String);
    this.requests.push({
      feature,
      accountKeys: keys,
      // Legacy and v0 messages carry `instructions`; v1 does not. Typed explicitly for every TS version.
      programIds: ((msg as { instructions?: readonly { programAddressIndex: number }[] }).instructions ?? []).map(
        (ix) => keys[ix.programAddressIndex],
      ),
    });
    const slot = keys.indexOf(this.address);
    if (slot < 0 || slot >= msg.header.numSignerAccounts) throw new Error('test wallet is not a required signer');
    const sig = sign(null, Buffer.from(tx.messageBytes), this.key);
    // Wire layout: shortvec signature count, 64-byte signatures, message. Count < 128 here.
    const out = Uint8Array.from(wire);
    out.set(sig, 1 + slot * 64);
    return out;
  }

  /** Registers the wallet in every page of the context before any app script runs. */
  async install(page: Page, opts: { mode: WalletMode; rpcUrl: string; chain: string }) {
    await page.exposeFunction('__heirloomTestWalletSign', (bytes: number[], feature: string) =>
      Array.from(this.signWire(Uint8Array.from(bytes), feature)),
    );
    const cfg = JSON.stringify({ address: this.address, name: this.name, ...opts });
    // tsx (esbuild keepNames) wraps nested functions in `__name(...)`; define it in the page.
    await page.addInitScript({ content: `var __name = (f) => f;\n(${registerInPage.toString()})(${cfg});` });
  }
}

// Runs inside the page. Keep it self-contained: it is serialized by Playwright.
function registerInPage(cfg: { address: string; name: string; mode: WalletMode; rpcUrl: string; chain: string }) {
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58decode(s: string): Uint8Array {
    let n = 0n;
    for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
    const out: number[] = [];
    while (n > 0n) {
      out.unshift(Number(n & 0xffn));
      n >>= 8n;
    }
    for (const c of s) {
      if (c !== '1') break;
      out.unshift(0);
    }
    while (out.length < 32) out.unshift(0);
    return Uint8Array.from(out);
  }
  type Bridge = (bytes: number[], feature: string) => Promise<number[]>;
  const bridge = () => (window as unknown as { __heirloomTestWalletSign: Bridge }).__heirloomTestWalletSign;
  const chains = [cfg.chain] as const;
  const accountFeatures =
    cfg.mode === 'signTransaction' ? ['solana:signTransaction', 'solana:signAndSendTransaction'] : ['solana:signAndSendTransaction'];
  const account = Object.freeze({
    address: cfg.address,
    publicKey: b58decode(cfg.address),
    chains,
    features: accountFeatures,
    label: cfg.name,
  });
  const listeners: Record<string, ((p: unknown) => void)[]> = { change: [] };
  let accounts: (typeof account)[] = [];
  const features: Record<string, unknown> = {
    'standard:connect': {
      version: '1.0.0',
      connect: async () => {
        accounts = [account];
        listeners.change.forEach((l) => l({ accounts }));
        return { accounts };
      },
    },
    'standard:disconnect': {
      version: '1.0.0',
      disconnect: async () => {
        accounts = [];
        listeners.change.forEach((l) => l({ accounts }));
      },
    },
    'standard:events': {
      version: '1.0.0',
      on: (event: string, listener: (p: unknown) => void) => {
        (listeners[event] ??= []).push(listener);
        return () => {
          listeners[event] = listeners[event].filter((l) => l !== listener);
        };
      },
    },
    'solana:signAndSendTransaction': {
      version: '1.0.0',
      supportedTransactionVersions: ['legacy', 0],
      signAndSendTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
        const out = [];
        for (const input of inputs) {
          const signed = Uint8Array.from(await bridge()(Array.from(input.transaction), 'solana:signAndSendTransaction'));
          let bin = '';
          for (const x of signed) bin += String.fromCharCode(x);
          const res = await fetch(cfg.rpcUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sendTransaction', params: [btoa(bin), { encoding: 'base64', preflightCommitment: 'confirmed' }] }),
          }).then((r) => r.json());
          if (res.error) throw new Error(res.error.message);
          // The transaction id is the first signature, which is the fee payer's (ours).
          out.push({ signature: signed.slice(1, 65) });
        }
        return out;
      },
    },
  };
  if (cfg.mode === 'signTransaction') {
    features['solana:signTransaction'] = {
      version: '1.0.0',
      supportedTransactionVersions: ['legacy', 0],
      signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
        const out = [];
        for (const input of inputs) {
          out.push({ signedTransaction: Uint8Array.from(await bridge()(Array.from(input.transaction), 'solana:signTransaction')) });
        }
        return out;
      },
    };
  }
  const wallet = {
    version: '1.0.0' as const,
    name: cfg.name,
    icon: 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#2b1d16"/></svg>'),
    chains,
    features,
    get accounts() {
      return accounts;
    },
  };
  const callback = ({ register }: { register: (w: unknown) => void }) => register(wallet);
  try {
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: callback }));
  } catch (e) {
    console.error('test wallet register failed', e);
  }
  window.addEventListener('wallet-standard:app-ready', (e) => callback((e as CustomEvent).detail));
}
