/**
 * Test setup, imported first by every test file: a temporary `OPEN_ARTIFACTS_HOME`, no
 * user or installed types, a short wake merge window and no idle exit.
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { agentVariables } from '../src/agent-session.ts';

/** A fresh temporary folder. */
/** The folders {@link tempDir} made: removed when the test process ends, so runs do not pile them up. */
const made: string[] = [];
process.once('exit', () => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // still in use, or gone already
    }
  }
});

export function tempDir(prefix = 'open-artifacts-test-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

/** The temporary Open Artifacts home of this test process. */
export const TEST_HOME = tempDir('open-artifacts-home-');

// Our variables by their names before 0.23 (OPEN_ARTIFACT_*, from an older plugin's session or a shell profile): every
// process still reads them, so one would point a test at this computer's own home or daemon.
for (const name of Object.keys(process.env)) if (name.startsWith('OPEN_ARTIFACT_')) delete process.env[name];
process.env.OPEN_ARTIFACTS_HOME = TEST_HOME;
// The person's Open Artifacts folder (`homeWorkspace`), where a session's artifacts go by default: never the real one.
process.env.OPEN_ARTIFACTS_HOME_WORKSPACE = tempDir('open-artifacts-home-workspace-');
process.env.OPEN_ARTIFACTS_USER_TYPES = tempDir('open-artifacts-user-types-');
process.env.OPEN_ARTIFACTS_INSTALLED_TYPES = tempDir('open-artifacts-installed-types-');
process.env.OPEN_ARTIFACTS_WAKE_MERGE_MS = '40';
process.env.OPEN_ARTIFACTS_IDLE_MS = '0';
process.env.OPEN_ARTIFACTS_BROWSER = 'none';
process.env.OPEN_ARTIFACTS_DESKTOP_LAUNCH = 'off';
// Paseo's and Orca's command lines: a daemon under test never offers or starts a session in an app running here.
process.env.OPEN_ARTIFACTS_PASEO = 'off';
process.env.OPEN_ARTIFACTS_ORCA = 'off';
// Agent apps installed here (Claude, Codex) are never opened by their links; a test of them brings its own opener.
process.env.OPEN_ARTIFACTS_APP_LINKS = 'off';
// Runtime updates (runtime.ts) never reach the network or this computer's policy: a registry nothing listens on
// (tests that update start their own), no machine policy file, no user .npmrc.
process.env.OPEN_ARTIFACTS_REGISTRY = 'http://127.0.0.1:9/';
// The official site (`sites.ts`): an address nothing listens on, so reading what a site offers never reaches the web.
process.env.OPEN_ARTIFACTS_OFFICIAL_SITE_URL = 'http://127.0.0.1:9';
// GitHub, where the official marketplace is read (`marketplaces.ts`): addresses nothing listens on, so no test reads
// the real one. A test of marketplaces points them at a server of its own.
process.env.OPEN_ARTIFACTS_GITHUB_API = 'http://127.0.0.1:9';
process.env.OPEN_ARTIFACTS_GITHUB_RAW = 'http://127.0.0.1:9';
// Anonymous statistics (`statistics.ts`): off, so no test counts anything or reaches the service. A test of them takes
// this out and names a server of its own.
process.env.OPEN_ARTIFACTS_STATISTICS = 'off';
delete process.env.OPEN_ARTIFACTS_STATISTICS_ENDPOINT;
process.env.OPEN_ARTIFACTS_MACHINE_POLICY = join(TEST_HOME, 'no-machine-policy.json');
process.env.NPM_CONFIG_USERCONFIG = join(TEST_HOME, 'no-npmrc');
delete process.env.OPEN_ARTIFACTS_RUNTIME_UPDATE;
delete process.env.OPEN_ARTIFACTS_DAEMON_BIN;
delete process.env.OPEN_ARTIFACTS_EXTRA_TYPES;
delete process.env.OPEN_ARTIFACTS_BUILTIN_TYPES;
delete process.env.OPEN_ARTIFACTS_SHELL_DIR;
delete process.env.OPEN_ARTIFACTS_HOME_DIR;
// These tests may themselves run inside an agent's session (CLAUDECODE, CODEX_THREAD_ID, …): the command lines they
// start stand for a person's own terminal, where the publishing guard (`agent-session.ts`) lets everything through.
for (const variable of agentVariables([resolve(import.meta.dirname, '..', 'harnesses')]).keys()) delete process.env[variable];

/**
 * Polls `check` until it returns a truthy value or the time runs out. The time is for a busy computer, not a measure of
 * ours: macOS can take seconds to report a changed file.
 */
export async function until<T>(check: () => T | Promise<T>, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((done) => setTimeout(done, 20));
  }
}

/**
 * {@link until} for what a watched folder has to report: writes a new file into `dir` every second meanwhile, as macOS
 * may drop the one event a change makes, and nothing else would tell of it.
 */
export async function untilWatched<T>(dir: string, check: () => T | Promise<T>, timeoutMs = 20_000): Promise<NonNullable<T>> {
  let at = Date.now();
  let n = 0;
  return until(() => {
    if (Date.now() - at >= 1000) {
      at = Date.now();
      writeFileSync(join(dir, `.touched-${n++}`), '');
    }
    return check();
  }, timeoutMs);
}

/**
 * Awaits `work` while holding a handle of this process, for a promise whose own timer holds none: the daemon unrefs its
 * inbox waits and wake merge windows so it can exit when idle (and `AbortSignal.timeout` unrefs its timer too). Node
 * 24's test runner waits for a test's promise; Node 22's ends the process as soon as the event loop is empty, and the
 * test is reported cancelled instead of awaited.
 */
export async function held<T>(work: Promise<T>): Promise<T> {
  const timer = setInterval(() => undefined, 50);
  try {
    return await work;
  } finally {
    clearInterval(timer);
  }
}
