/** Replacing a file whole (`write-atomic.ts`), also where another program reads it just then, as Windows minds. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ArtifactStore } from '../src/store.ts';
import { writeAtomic } from '../src/write-atomic.ts';

test('a file Windows does not let go of at once is replaced a moment later; one it keeps leaves nothing behind', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-atomic-'));
  const file = path.join(dir, 'doc', 'doc.json');
  writeAtomic(file, 'one');
  const own = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => {
    Object.defineProperty(process, 'platform', own);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  Object.defineProperty(process, 'platform', { ...own, value: 'win32' });
  const rename = fs.renameSync;
  let refusals = 2;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (refusals-- > 0) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    rename(from, to);
  });
  writeAtomic(file, 'two');
  assert.equal(fs.readFileSync(file, 'utf8'), 'two');
  refusals = Infinity;
  assert.throws(() => writeAtomic(file, 'three'), { code: 'EPERM' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['doc.json']);
});

test('a file is replaced while this same process reads it, over and over', async (t) => {
  // Windows does not replace an open file, and a write that waits without giving up the thread holds up the read it waits for.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'write-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'project', 'index.html');
  const text = (n: number): string => `<p>${n}</p>${'.'.repeat(200_000)}`;
  writeAtomic(file, text(0));
  const store = new ArtifactStore(root);
  let done = false;
  const reader = (async () => {
    let reads = 0;
    for (; !done; reads++) assert.match((await store.read('project/index.html')).bytes.toString(), /^<p>\d+<\/p>\.{200000}$/);
    return reads;
  })();
  for (let n = 1; n <= 100; n++) {
    writeAtomic(file, text(n));
    await new Promise((next) => setTimeout(next, n % 4));
  }
  done = true;
  assert.ok((await reader) > 0);
  assert.equal(fs.readFileSync(file, 'utf8'), text(100));
});
