// Read-only recording journal. Does not load keys, call RPC or submit transactions.
import { readFile } from 'node:fs/promises';
const file = new URL('./raw/daybreak/usdc.progress.json', import.meta.url);
try {
  const { owner, complete, skip, sigs, pending, marks } = JSON.parse(await readFile(file,'utf8'));
  console.log('Devnet demo owner', owner, skip ? 'zero USDC' : 'funded path');
  console.log('Last saved mark', marks.at(-1)?.label ?? 'none');
  console.log('Status', complete ? 'complete' : pending ? 'unresolved send ' + pending : 'in progress');
  for (const [action,signature] of Object.entries(sigs)) console.log(action,signature);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  console.log('No Daybreak lifecycle checkpoint yet.');
}
