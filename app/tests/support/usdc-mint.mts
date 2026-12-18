// The embedded surfnet is offline, so tests put a devnet-USDC-shaped mint in place: classic SPL
// Token, 6 decimals, no mint authority, a freeze authority set (as on devnet). `fundToken` then
// writes balances directly.
import { generateKeyPairSigner, getAddressEncoder } from '@solana/kit';
import { USDC_MINT } from '../../src/lib/heirloom';

type Surfnet = { setAccount(address: string, lamports: number, data: Uint8Array, owner: string): void };

export async function installUsdcMint(surfnet: Surfnet, supply = 10n ** 15n) {
  const freeze = await generateKeyPairSigner();
  const mint = new Uint8Array(82);
  const dv = new DataView(mint.buffer);
  dv.setBigUint64(36, supply, true);
  mint[44] = 6; // decimals
  mint[45] = 1; // is_initialized
  dv.setUint32(46, 1, true); // freeze_authority: Some
  mint.set(getAddressEncoder().encode(freeze.address), 50);
  surfnet.setAccount(USDC_MINT, 1_461_600, mint, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  return freeze;
}
