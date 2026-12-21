import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
export async function tokenFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 66) throw new Error('Invalid operator service token file');
    const token = (await handle.readFile('utf8')).trimEnd();
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('Invalid operator service token');
    return token;
  } finally { await handle.close(); }
}
