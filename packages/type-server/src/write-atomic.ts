import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { whenFree } from '@openartifactsai/protocol';

/** Writes a file whole or not at all: another name first, then the file's own. */
export function writeAtomic(file: string, content: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, content, { flag: 'wx' });
  try {
    whenFree(() => fs.renameSync(temporary, file));
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}
