// One command for the Phantom checklist (docs/WALLET_TEST.md): the app on http://127.0.0.1:3000
// against devnet, with the e-mail check-in relay switched on for local testing.
//
//   cd app && npm install && npm run phantom-check        (Ctrl-C stops it)
//
// The relay's fee payer is a throwaway devnet key made on first run in app/.phantom-check/
// (gitignored, readable only by you). Its secret is never printed; only its public address is,
// so it can be funded from the public devnet faucet. Delete the folder to start over.
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createKeyPairSignerFromBytes, createSolanaRpc, type Address } from '@solana/kit';

const APP = path.resolve(import.meta.dirname, '..');
const DIR = path.join(APP, '.phantom-check');
const KEY = path.join(DIR, 'relay-fee-payer.json');
const PORT = Number(process.env.PHANTOM_CHECK_PORT ?? 3000);
const DEVNET = 'https://api.devnet.solana.com';

mkdirSync(DIR, { recursive: true, mode: 0o700 });
if (!existsSync(KEY)) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  writeFileSync(KEY, JSON.stringify([...seed, ...pub]), { mode: 0o600 });
}
chmodSync(KEY, 0o600);
const secret = readFileSync(KEY, 'utf8');
const feePayer = (await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(secret)))).address;

const rpc = createSolanaRpc(DEVNET);
const balance = async (a: Address) => {
  try {
    return Number((await rpc.getBalance(a, { commitment: 'confirmed' }).send()).value) / 1e9;
  } catch {
    return NaN;
  }
};
const start = await balance(feePayer);
console.log(`
Heirloom Phantom check
  App:              http://127.0.0.1:${PORT}   (devnet)
  Check-in page:    http://127.0.0.1:${PORT}/checkin
  Relay fee payer:  ${feePayer}
  Its balance:      ${Number.isNaN(start) ? 'unknown (devnet did not answer)' : `${start} SOL`}
${start >= 0.01 ? '' : `  Fund it with 0.1 devnet SOL: open https://faucet.solana.com, choose devnet, paste the address above.\n`}  Ctrl-C stops the app.
`);

const agentsMd = path.join(APP, 'AGENTS.md');
const hadAgentsMd = existsSync(agentsMd);
const child = spawn(path.join(APP, 'node_modules/.bin/next'), ['dev', '-H', '127.0.0.1', '-p', String(PORT)], {
  cwd: APP,
  detached: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    NEXT_PUBLIC_RPC_URL: DEVNET,
    RPC_URL: DEVNET,
    NEXT_PUBLIC_CLUSTER_LABEL: 'devnet',
    NEXT_TELEMETRY_DISABLED: '1',
    RELAY_DEV_LINKS: '1',
    RELAY_FEE_PAYER_SECRET_KEY: secret,
  },
});
// Show only next's readiness and errors, never its environment.
const relay = (buf: Buffer) => {
  for (const line of buf.toString().split('\n')) if (/Ready in|error|Error|EADDRINUSE/.test(line)) console.log(`  next: ${line.trim()}`);
};
child.stdout.on('data', relay);
child.stderr.on('data', relay);

let funded = start >= 0.01;
const poll = setInterval(async () => {
  if (funded) return;
  const b = await balance(feePayer);
  if (b >= 0.01) {
    funded = true;
    console.log(`  Relay fee payer funded: ${b} SOL. Steps 17 to 19 can run.`);
  }
}, 15_000);

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  clearInterval(poll);
  try {
    process.kill(-child.pid!, 'SIGTERM');
  } catch {}
  setTimeout(() => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {}
    if (!hadAgentsMd) rmSync(agentsMd, { force: true });
    console.log('  Stopped.');
    process.exit(code);
  }, 1500);
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
child.on('exit', (c) => stop(c ?? 0));
