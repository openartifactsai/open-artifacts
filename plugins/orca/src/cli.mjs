/**
 * Orca's own command line, which the worker runs to show a page in Orca's browser: the plugin host API has no call
 * that opens a browser tab, and `orca tab create` does.
 *
 * The worker keeps `ORCA_USER_DATA_PATH` in its environment, so the command reaches the Orca it runs in. It is run
 * with `execFile`, never through a shell: the page address is one argument, whatever it holds.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

/** The names the command line goes by on this platform. */
function names(platform) {
  if (platform === 'win32') return ['orca.exe'];
  if (platform === 'linux') return ['orca', 'orca-ide'];
  return ['orca'];
}

/**
 * The places to look, in order: the `cliPath` setting, `PATH`, the app the worker runs in (its `Resources/bin`),
 * the usual install places.
 */
export function cliCandidates({ setting = '', env = process.env, platform = process.platform, execPath = process.execPath, resourcesPath = process.resourcesPath, home = homedir() } = {}) {
  // Paths and `PATH` as `platform` writes them, whatever this runs on.
  const { delimiter, dirname, join } = platform === 'win32' ? win32 : posix;
  const list = [];
  const add = (path) => {
    if (path && !list.includes(path)) list.push(path);
  };
  if (typeof setting === 'string' && setting.trim()) add(setting.trim());
  for (const dir of String(env.PATH ?? env.Path ?? '').split(delimiter)) if (dir) for (const name of names(platform)) add(join(dir, name));
  // The worker's Node is Orca's own executable: <Orca.app>/Contents/MacOS/Orca on macOS.
  const app = typeof execPath === 'string' ? execPath.match(/^(.*?\.app)\/Contents\//) : null;
  if (app) add(join(app[1], 'Contents', 'Resources', 'bin', 'orca'));
  if (resourcesPath) for (const name of names(platform)) add(join(resourcesPath, 'bin', name));
  if (platform === 'darwin') {
    add('/Applications/Orca.app/Contents/Resources/bin/orca');
    add(join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'));
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA;
    if (local) add(join(local, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'));
  } else {
    if (execPath) add(join(dirname(execPath), 'resources', 'bin', 'orca'));
    add('/usr/local/bin/orca');
    add(join(home, '.local', 'bin', 'orca'));
  }
  return list;
}

/** The first candidate that exists, or `null`. */
export function findCli(options = {}) {
  const exists = options.exists ?? existsSync;
  return cliCandidates(options).find((path) => exists(path)) ?? null;
}

/**
 * Runs the command line with `--json` and answers its envelope, `{ ok: true, result }` or `{ ok: false, error }`.
 * A run that printed nothing it could read answers `{ ok: false, error: { code: 'failed', message } }`.
 */
export function runCli(bin, args, { env = process.env, timeoutMs = 20_000 } = {}) {
  return new Promise((done) => {
    execFile(bin, args, { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      for (const text of [stdout, stderr]) {
        const envelope = parseEnvelope(text);
        if (envelope) return done(envelope);
      }
      done({ ok: false, error: { code: 'failed', message: String(error?.message ?? stderr ?? 'no output').slice(0, 500) } });
    });
  });
}

/** The JSON envelope in a run's output, or `null`. */
export function parseEnvelope(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const value = JSON.parse(trimmed);
    if (value && typeof value === 'object' && typeof value.ok === 'boolean') return value;
  } catch {
    // not JSON
  }
  return null;
}

/** The artifact id in a Shell page address (`…/a/<id>…`), or `null`. */
export function artifactIdOf(url) {
  try {
    const match = new URL(url).pathname.match(/^\/a\/([^/]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

/** Whether two Shell addresses show the same artifact on the same daemon. */
export function samePage(a, b) {
  try {
    const left = new URL(a);
    const right = new URL(b);
    const id = artifactIdOf(a);
    return !!id && left.host === right.host && id === artifactIdOf(b);
  } catch {
    return false;
  }
}

/** A refusal that says the command line does not know `--focus` (an Orca older than the flag). */
const unknownFocus = (envelope) => !envelope.ok && /focus/i.test(String(envelope.error?.message ?? '')) && /unknown|not allowed|unexpected|invalid/i.test(String(envelope.error?.message ?? ''));

/**
 * Shows `url` in Orca's browser, in the workspace at `workspace` when one is given: switches to a tab that shows the
 * same artifact already, else opens a new one. Answers whether it was shown. `exact`: a tab that shows the artifact goes
 * to `url` itself (it names a panel to open); otherwise it stays as the person left it.
 */
export async function openTab(run, { url, workspace = null, exact = false }) {
  const scope = workspace ? ['--worktree', `path:${workspace}`] : [];
  const listed = await run(['tab', 'list', ...scope, '--json']);
  const tabs = listed.ok && Array.isArray(listed.result?.tabs) ? listed.result.tabs : [];
  const open = tabs.find((tab) => typeof tab?.url === 'string' && typeof tab.browserPageId === 'string' && samePage(tab.url, url));
  if (open) {
    const switched = await run(['tab', 'switch', '--page', open.browserPageId, ...scope, '--json', '--focus']);
    if (switched.ok) {
      // The tab is in front now, and `goto` moves the one that is.
      if (exact && open.url !== url) await run(['browser', 'goto', '--url', url, ...scope, '--json']);
      return true;
    }
  }
  const create = ['tab', 'create', '--url', url, ...scope, '--json'];
  let created = await run([...create, '--focus']);
  if (unknownFocus(created)) created = await run(create);
  return created.ok === true;
}
