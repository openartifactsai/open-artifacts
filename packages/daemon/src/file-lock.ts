/**
 * A lock file beside a JSON file that several processes change (`installs.json`, the statistics files): whoever changes
 * the file reads, changes and writes it holding `<file>.lock`, so none of them loses another's change.
 */

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { isRefusal, whenFree } from '@openartifactsai/protocol';

/** How long a change waits for another's (they take milliseconds), and when a lock is left over from a crash. */
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

/** Waits `ms` without giving up the thread (these files are written synchronously). */
const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Whether the lock at `lock` was left by a process that is gone, or long ago. */
function staleLock(lock: string): boolean {
  try {
    if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) return true;
    const pid = Number(readFileSync(lock, 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // No such process (ESRCH) is stale; one of another user (EPERM) is alive. A lock gone meanwhile is not stale: it
    // was let go, and taking the next try is enough; removing it then could remove the lock another change has just
    // taken (two changes would write at once, one losing the other's record: seen on Windows).
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** What identifies one taking of the lock: its holder's pid and the time it was made; null when there is none. */
function lockStamp(lock: string): string | null {
  try {
    return `${readFileSync(lock, 'utf8')}@${statSync(lock).mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * Runs `run` holding `<file>.lock` (made with O_EXCL, holding this process's pid). A lock its holder left behind, or
 * held longer than `waitMs`, is taken over.
 */
export function withFileLock<T>(file: string, run: () => T, waitMs = LOCK_WAIT_MS): T {
  const lock = `${file}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (error) {
      // Refused on Windows: the lock is being removed while another process still reads it (a file pending deletion), or
      // another program looks at it. One that lasts past the wait is a folder that takes no file.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && (process.platform !== 'win32' || !isRefusal(error) || Date.now() > deadline)) throw error;
      // A lock nobody holds any more, or one held past all reason, is taken over: only when it is still the very lock
      // found so (same pid, same time). Its holder may have let it go and ended meanwhile, and another change taken
      // the lock again: removing that one would let two changes write at once (seen on Windows, actions side by side).
      const seen = lockStamp(lock);
      if (seen !== null && (staleLock(lock) || Date.now() > deadline) && lockStamp(lock) === seen) whenFree(() => rmSync(lock, { force: true }));
      else pause(20);
    }
  }
  try {
    return run();
  } finally {
    try {
      whenFree(() => rmSync(lock, { force: true }));
    } catch {
      // The change is made. The next one takes the lock over once this process has ended, or after a while.
    }
  }
}
