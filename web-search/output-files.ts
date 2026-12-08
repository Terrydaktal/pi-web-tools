import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Never use externally supplied call IDs as file names or follow existing paths. */
export async function saveFullOutput(kind: 'search' | 'fetch' | 'extract', text: string): Promise<string> {
  if (!['search', 'fetch', 'extract'].includes(kind)) throw new Error('Invalid web output kind');
  const directory = await mkdtemp(join(tmpdir(), 'pi-web-output-'));
  const path = join(directory, `${kind}.md`);
  try {
    const file = await open(path,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(text, 'utf8'); }
    finally { await file.close(); }
    return path;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function saveOriginalWebOutput(kind: 'search' | 'fetch' | 'extract', text: string) {
  const path = await saveFullOutput(kind, text);
  return { path, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'),
    coverage: 'full-web-tool-output' as const };
}
