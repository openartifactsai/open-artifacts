/**
 * Reading and replacing files another program may have in its hands for a moment. On Windows a file that is being replaced, deleted
 * or looked through (a virus scanner, a sync app) can refuse even a question about it, and answers a little later.
 * Such a refusal says nothing about whether the file is there, so it is never to be read as "no such file".
 */

const PASSING = new Set(['EBUSY', 'EPERM', 'EACCES']);
/** How long to wait before each further try, ms. */
const WAITS_MS = [20, 60, 200];

/** Whether the file system refused (for now, or for good) rather than said that there is no such file. */
export const isRefusal = (error: unknown): boolean => PASSING.has((error as { code?: string } | null)?.code ?? '');

/**
 * Runs `look` again when a file refused; the last refusal is thrown. `look` starts afresh each time and leaves things as
 * they were when it throws: it only reads, or it replaces one file whole.
 */
export async function steadily<T>(look: () => T | Promise<T>): Promise<T> {
  for (const wait of WAITS_MS) {
    try {
      return await look();
    } catch (error) {
      if (!isRefusal(error)) throw error;
    }
    await new Promise((done) => setTimeout(done, wait));
  }
  return look();
}

/**
 * Does `act` (one read, one write, one removal), again a few times on Windows while another program holds the file, at
 * most a third of a second in all: for files written without giving up the thread. Elsewhere a refusal is an answer.
 */
export function whenFree<T>(act: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return act();
    } catch (error) {
      if (attempt >= 6 || globalThis.process?.platform !== 'win32' || !isRefusal(error)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
    }
  }
}
