import { writeFile } from 'node:fs/promises';
import { readUpdateSettings, releaseTarget, signUpdateCatalog } from '../apps/operator/updates';

const [input,key,output] = Bun.argv.slice(2);
if (input === '--target' && key && Bun.argv.length === 4) {
  console.log(JSON.stringify(releaseTarget((await readUpdateSettings(key)).fleet)));
} else {
  if (!input || !key || !output || Bun.argv.length !== 5) throw new Error('usage: bun tools/sign-update-catalog.ts RELEASES.json ED25519.key CATALOG.json');
  await writeFile(output, JSON.stringify(await signUpdateCatalog(input,key)) + '\n', { flag: 'wx' });
}
