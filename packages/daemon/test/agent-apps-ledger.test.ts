/**
 * `installs.json` written by actions that run side by side: each change holds the lock while it reads, changes and
 * writes, so none loses another's record; a lock left by a process that is gone is taken over; the lock goes when the
 * change throws. A file or folder that refuses for a moment (on Windows, while another program looks at it) is tried
 * again, and a ledger that cannot be read is never written over.
 */

import { world } from './agent-apps-helpers.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { readLedger, updateLedger, withLedgerLock, type LedgerApp } from '../src/agent-apps/ledger.ts';
import { withFileLock } from '../src/file-lock.ts';
import { agentInstallsOf } from '../src/paths.ts';

const LEDGER = new URL('../src/agent-apps/ledger.ts', import.meta.url).href;

/** A process that records the app `id` in the ledger of `home`, after holding the lock a little longer than needed: '' when it did, else what went wrong. */
function recordApp(home: string, id: string): Promise<string> {
  const script = `
    import { updateLedger } from ${JSON.stringify(LEDGER)};
    const ctx = { home: ${JSON.stringify(home)} };
    updateLedger(ctx, (ledger) => {
      const until = Date.now() + 15;
      while (Date.now() < until);
      ledger.apps[${JSON.stringify(id)}] = { version: '1.0.0', method: 'copy', path: '/x/${id}', at: new Date().toISOString() };
    });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.setEncoding('utf8').on('data', (text: string) => (said += text));
    child.on('error', reject);
    child.on('close', (code) => resolve(code === 0 ? '' : `exit ${code}: ${said}`));
  });
}

test('actions side by side: every one’s record is kept', async () => {
  const w = world();
  const ids = Array.from({ length: 8 }, (_, i) => `app-${i}`);
  const wrong = await Promise.all(ids.map((id) => recordApp(w.ctx.home, id)));
  assert.deepEqual(wrong.filter(Boolean), []);
  assert.deepEqual(Object.keys(readLedger(w.ctx).apps).sort(), ids);
  assert.equal(existsSync(`${agentInstallsOf(w.ctx.home)}.lock`), false, 'the lock was left');
});

test('a lock left by a process that is gone is taken over; the lock goes when the change throws', () => {
  const w = world();
  const lock = `${agentInstallsOf(w.ctx.home)}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  // No process has this pid (it is above every system's pid limit).
  writeFileSync(lock, '2147483646');
  updateLedger(w.ctx, (ledger) => void (ledger.apps.cursor = { version: '1.0.0', method: 'copy', path: '/x', at: '' }));
  assert.equal(readLedger(w.ctx).apps.cursor?.version, '1.0.0');
  assert.equal(existsSync(lock), false);
  assert.throws(() => withLedgerLock(agentInstallsOf(w.ctx.home), () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(existsSync(lock), false, 'the lock stayed after a throw');
});

const app = (version: string): LedgerApp => ({ version, method: 'copy', path: '/x', at: '' });
/** File modes that refuse: not on Windows, nor for root, whom they do not stop. */
const NO_MODES = process.platform === 'win32' || process.getuid?.() === 0 ? 'file modes refuse nothing here' : false;

test('a ledger that cannot be read is not written over', { skip: NO_MODES }, () => {
  const w = world();
  const file = agentInstallsOf(w.ctx.home);
  updateLedger(w.ctx, (ledger) => void (ledger.apps.cursor = app('1.0.0')));
  chmodSync(file, 0o000);
  assert.throws(() => updateLedger(w.ctx, (ledger) => void (ledger.apps.codex = app('1.0.0'))), { code: 'EACCES' });
  chmodSync(file, 0o600);
  assert.deepEqual(Object.keys(readLedger(w.ctx).apps), ['cursor'], 'another app’s record was lost');
  assert.equal(existsSync(`${file}.lock`), false, 'the lock was left');
});

test('on Windows a refusal that passes is waited out, and one that lasts is said', { skip: NO_MODES }, (t) => {
  const w = world();
  const file = agentInstallsOf(w.ctx.home);
  updateLedger(w.ctx, (ledger) => void (ledger.apps.cursor = app('1.0.0')));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    chmodSync(dirname(file), 0o700);
  });
  chmodSync(dirname(file), 0o500);
  // The folder takes files again in a moment: said by another process, as this one waits without giving up its thread.
  spawn('/bin/sh', ['-c', 'sleep 0.3; chmod 700 "$0"', dirname(file)], { stdio: 'ignore' });
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  updateLedger(w.ctx, (ledger) => void (ledger.apps.codex = app('1.0.0')));
  assert.deepEqual(Object.keys(readLedger(w.ctx).apps).sort(), ['codex', 'cursor']);
  chmodSync(dirname(file), 0o500);
  assert.throws(() => withFileLock(file, () => assert.fail('ran without the lock'), 100), { code: 'EACCES' });
});
