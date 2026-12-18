// Cross-version check, run for real: the branch client and the main-branch client, each calling
// `cancel` and `close_settled` against (a) the program binary deployed on devnet today and
// (b) the binary built from this branch (target/deploy/heirloom.so).
//
// Read-only use of devnet: the deployed binary is downloaded with getAccountInfo, nothing is sent.
// Everything runs on an embedded Surfpool surfnet with throwaway in-memory keys.
//
// Run (repo root has run `anchor build`):  cd app && npm run compat:deployed
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createClient, generateKeyPairSigner, type Address, type Instruction } from '@solana/kit';
import { surfpool } from '@solana/surfpool/kit';

const APP = path.resolve(import.meta.dirname, '..');
const ROOT = path.resolve(APP, '..');
const PROGRAM = '2GvFQtnM7cGaM9wso5iw6nMH5abo2aYKJRneZiWbQbKv' as Address;
const DEVNET = 'https://api.devnet.solana.com';
const SOL = 1_000_000_000n;

async function rpc(method: string, params: unknown[]) {
  const r = await fetch(DEVNET, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return ((await r.json()) as { result: { value: { data: unknown } } }).result.value;
}

// 1. The deployed binary: program account -> programdata account, minus its 45-byte header.
const prog = (await rpc('getAccountInfo', [PROGRAM, { encoding: 'jsonParsed' }])) as {
  data: { parsed: { info: { programData: string } } };
};
const pdAddr = prog.data.parsed.info.programData;
const pd = (await rpc('getAccountInfo', [pdAddr, { encoding: 'base64' }])) as { data: [string, string] };
const raw = Buffer.from(pd.data[0], 'base64');
const deployedSlot = raw.readBigUInt64LE(4);
const workDir = path.join(ROOT, 'target', 'compat');
mkdirSync(workDir, { recursive: true });
const deployedSo = path.join(workDir, 'deployed.so');
writeFileSync(deployedSo, raw.subarray(45));
console.log(`deployed binary: programdata ${pdAddr}, last deployed at slot ${deployedSlot}, ${raw.length - 45} bytes`);

// 2. The main-branch client, extracted next to this one so it resolves the same node_modules.
const mainDir = path.join(APP, '.compat-main');
rmSync(mainDir, { recursive: true, force: true });
mkdirSync(mainDir, { recursive: true });
const tar = execFileSync('git', ['-C', ROOT, 'archive', 'main', 'app/src/generated', 'app/src/lib/heirloom.ts']);
execFileSync('tar', ['-x', '-C', mainDir, '--strip-components=1'], { input: tar });
const mainRev = execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'main']).toString().trim();
const branchRev = execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD']).toString().trim();

type Lib = typeof import('../src/lib/heirloom');
const branchLib: Lib = await import('../src/lib/heirloom');
const usdcLib = await import('../src/lib/usdc');
const mainLib: Lib = await import(path.join(mainDir, 'src/lib/heirloom.ts'));
const clients: [string, Lib][] = [
  [`main client (${mainRev})`, mainLib],
  [`branch client (${branchRev})`, branchLib],
];
const binaries: [string, string][] = [
  ['deployed binary', deployedSo],
  ['branch binary', path.join(ROOT, 'target/deploy/heirloom.so')],
];

function explain(e: unknown): string {
  const err = e as { message?: string; context?: { logs?: string[] }; cause?: { context?: { logs?: string[] } } };
  const logs = err.context?.logs ?? err.cause?.context?.logs ?? [];
  const hit = logs.filter((l) => /AnchorError|Error|failed/i.test(l));
  return (hit.length ? hit : [err.message ?? String(e)]).join(' | ');
}

const results: string[] = [];
for (const [binName, soPath] of binaries) {
  const client = await createClient().use(surfpool());
  try {
    client.surfnet.deploy({ programId: PROGRAM, soPath });
    for (const [cliName, lib] of clients) {
      // cancel: create + deposit, then cancel.
      {
        const owner = await generateKeyPairSigner();
        const heir = await generateKeyPairSigner();
        client.surfnet.fundSol(owner.address, 3 * Number(SOL));
        await client.sendTransaction([
          await lib.ixInitialize({ owner, heirs: [{ key: heir.address, shareBps: 10_000 }], intervalSecs: 90, graceSecs: 30 }),
          await lib.ixDeposit(owner, SOL / 10n),
        ]);
        const ix: Instruction = await lib.ixCancel(owner);
        let out: string;
        try {
          await client.sendTransaction([ix]);
          const gone = (await lib.fetchVault(client.rpc, owner.address)) === null;
          out = gone ? 'OK (vault closed, funds back to the owner)' : 'SENT but the vault still exists';
        } catch (e) {
          out = `FAILS: ${explain(e)}`;
        }
        results.push(`${binName.padEnd(16)} ${cliName.padEnd(26)} cancel        ${ix.accounts!.length} accounts  ${out}`);
      }
      // close_settled: one heir, wait for the unlock, claim (settles), then close.
      {
        const owner = await generateKeyPairSigner();
        const heir = await generateKeyPairSigner();
        client.surfnet.fundSol(owner.address, 3 * Number(SOL));
        client.surfnet.fundSol(heir.address, Number(SOL));
        await client.sendTransaction([
          await lib.ixInitialize({ owner, heirs: [{ key: heir.address, shareBps: 10_000 }], intervalSecs: 90, graceSecs: 30 }),
          await lib.ixDeposit(owner, SOL / 10n),
        ]);
        const v = (await lib.fetchVault(client.rpc, owner.address))!;
        client.surfnet.timeTravelToTimestamp((Number(v.data.lastHeartbeat) + 90 + 30 + 5) * 1000);
        await client.sendTransaction([await lib.ixClaim(heir, owner.address)]);
        const ix: Instruction = await lib.ixCloseSettled(owner.address);
        let out: string;
        try {
          await client.sendTransaction([ix]);
          const gone = (await lib.fetchVault(client.rpc, owner.address)) === null;
          out = gone ? 'OK (settled vault closed, rent to the owner)' : 'SENT but the vault still exists';
        } catch (e) {
          out = `FAILS: ${explain(e)}`;
        }
        results.push(`${binName.padEnd(16)} ${cliName.padEnd(26)} close_settled ${ix.accounts!.length} accounts  ${out}`);
      }
    }
    // The branch app's own buttons on a SOL-only vault, and its USDC check: on a program without
    // token instructions the USDC controls show "USDC arrives with the next program upgrade".
    {
      const hasTokens = await usdcLib.programHasTokens(client.rpc);
      results.push(`${binName.padEnd(16)} branch app                 USDC controls ${hasTokens ? 'shown (token instructions found)' : 'hidden: "USDC arrives with the next program upgrade"'}`);
      const owner = await generateKeyPairSigner();
      const heir = await generateKeyPairSigner();
      client.surfnet.fundSol(owner.address, 3 * Number(SOL));
      client.surfnet.fundSol(heir.address, Number(SOL));
      await client.sendTransaction([
        await branchLib.ixInitialize({ owner, heirs: [{ key: heir.address, shareBps: 10_000 }], intervalSecs: 90, graceSecs: 30 }),
        await branchLib.ixDeposit(owner, SOL / 10n),
      ]);
      let out: string;
      try {
        await client.sendTransaction(await branchLib.ixsCancel(client.rpc, owner));
        out = (await branchLib.fetchVault(client.rpc, owner.address)) === null ? 'OK' : 'SENT but the vault still exists';
      } catch (e) {
        out = `FAILS: ${explain(e)}`;
      }
      results.push(`${binName.padEnd(16)} branch app                 Cancel button (SOL-only vault)        ${out}`);
      const owner2 = await generateKeyPairSigner();
      client.surfnet.fundSol(owner2.address, 3 * Number(SOL));
      await client.sendTransaction([
        await branchLib.ixInitialize({ owner: owner2, heirs: [{ key: heir.address, shareBps: 10_000 }], intervalSecs: 90, graceSecs: 30 }),
        await branchLib.ixDeposit(owner2, SOL / 10n),
      ]);
      const v = (await branchLib.fetchVault(client.rpc, owner2.address))!;
      client.surfnet.timeTravelToTimestamp((Number(v.data.lastHeartbeat) + 90 + 30 + 5) * 1000);
      await client.sendTransaction([await branchLib.ixClaim(heir, owner2.address)]);
      try {
        const plan = await usdcLib.closeOut(client.rpc, heir, owner2.address);
        if (plan.blocker) throw new Error(plan.blocker);
        await client.sendTransaction(plan.ixs);
        out = (await branchLib.fetchVault(client.rpc, owner2.address)) === null ? `OK (${plan.ixs.length} instruction)` : 'SENT but the vault still exists';
      } catch (e) {
        out = `FAILS: ${explain(e)}`;
      }
      results.push(`${binName.padEnd(16)} branch app                 Close settled button (SOL-only vault) ${out}`);
    }
  } finally {
    client.surfnet.stop();
  }
}
rmSync(mainDir, { recursive: true, force: true });
console.log(results.join('\n'));
