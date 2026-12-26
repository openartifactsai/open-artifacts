/**
 * Type servers in worker threads (`OPEN_ARTIFACTS_NODE_CHILDREN=threads`, packages/daemon/src/node-children.ts): what an
 * Electron host whose RunAsNode fuse is off gets, run here under plain Node. A real daemon (`open-artifacts daemon run`,
 * from source) in a temporary OPEN_ARTIFACTS_HOME on a free port, with copies of the built Slides and Docs types as its
 * built-in types, and a host connected through @openartifactsai/harness-kit.
 *
 *  (a) The daemon says threads in its health answer, `open-artifacts doctor` reports it with why, and the daemon log
 *      says it once.
 *  (b) Slides: create a deck, write a slide (publish), open it: its server comes up in a thread of the daemon (no
 *      process of its own), serves the page, and its `check` action runs there.
 *  (c) Docs: create a doc and write it through its server (the `create` call), read it back; the file is on disk.
 *  (d) The Docs type changes: its server is stopped (it ends by its own shutdown, exit 0) and the next call starts a
 *      new one in another thread.
 *  (e) The daemon stops (SIGTERM): it waits for its threads to finish (each server log ends with `--- exit 0`), exits
 *      0, removes daemon.json and its lock, says in its log that it stopped and why, and nothing listens on the
 *      servers' ports or runs from the home.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer as createNetServer, connect, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHarness, readDaemon, type Harness } from '@openartifactsai/harness-kit';
import { runCli } from '../src/bin/cli-main.ts';

const T = { timeout: 120_000 };
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI = path.join(REPO, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts');
const typePath = (type: string) => path.join(REPO, 'artifact-types', type);
const missingBuiltType = ['slides', 'docs'].find(
  (type) => !fs.existsSync(path.join(typePath(type), 'scripts', 'cli.mjs')) || !fs.existsSync(path.join(typePath(type), 'scripts', 'support.js')),
);
const skip = missingBuiltType ? `${missingBuiltType} is not built (npm run build)` : false;

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return Boolean(await check());
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** Whether something accepts connections on the port. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

interface Ctx {
  root?: string;
  home?: string;
  builtin?: string;
  workspace?: string;
  env?: Record<string, string | undefined>;
  port?: number;
  daemonOut: string;
  daemon?: ChildProcess;
  exited?: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  kill?: () => void;
  host?: Harness;
  deck?: { url: string; root: string };
  doc?: { url: string; root: string };
  slidesPort?: number;
  docsPort?: number;
}

describe('type servers in worker threads of a real daemon', { skip }, () => {
  const ctx: Ctx = { daemonOut: '' };
  const log = () => fs.readFileSync(path.join(ctx.home!, 'logs', 'daemon.log'), 'utf8');
  const serverLog = (type: string) => fs.readFileSync(path.join(ctx.home!, 'logs', 'servers', `${type}.log`), 'utf8');
  const caller = () => ({ session: 'threads-1', workspace: ctx.workspace! });
  const call = async (args: Record<string, unknown>) => {
    const result = (await ctx.host!.call('Artifact', args, caller())) as Record<string, unknown>;
    assert.equal(result.error, undefined, `${String(args.action)} ${String(args.name ?? '')}: ${JSON.stringify(result.error)}`);
    return result;
  };
  /** The type's server as the type list shows it. */
  const status = async (type: string) => {
    const state = (await readDaemon(ctx.home!))!;
    const listed = (await (
      await fetch(`${state.url}/api/open-artifacts.types`, { headers: { authorization: `Bearer ${state.token}` } })
    ).json()) as { types: Array<{ id: string; server?: { state: string; pid?: number; url?: string } }> };
    return listed.types.find((t) => t.id === type)?.server ?? null;
  };

  before(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-node-threads-'));
    ctx.root = root;
    ctx.home = path.join(root, 'home');
    ctx.builtin = path.join(root, 'builtin');
    ctx.workspace = path.join(root, 'work');
    const user = path.join(root, 'user');
    for (const dir of [ctx.builtin, ctx.workspace, user]) fs.mkdirSync(dir, { recursive: true });
    for (const type of ['slides', 'docs']) fs.cpSync(typePath(type), path.join(ctx.builtin, type), { recursive: true });
    ctx.env = {
      ...process.env,
      OPEN_ARTIFACTS_HOME: ctx.home,
      OPEN_ARTIFACTS_USER_TYPES: user,
      OPEN_ARTIFACTS_BUILTIN_TYPES: ctx.builtin,
      OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(root, 'type-servers'),
      OPEN_ARTIFACTS_BROWSER: 'none',
      OPEN_ARTIFACTS_IDLE_MS: '0',
      OPEN_ARTIFACTS_NODE_CHILDREN: 'threads',
      OPEN_ARTIFACTS_OFFICIAL_SITE_URL: 'http://127.0.0.1:9',
      OPEN_ARTIFACTS_REGISTRY: 'http://127.0.0.1:9/',
      OPEN_ARTIFACTS_GITHUB_API: 'http://127.0.0.1:9',
      OPEN_ARTIFACTS_GITHUB_RAW: 'http://127.0.0.1:9',
      OPEN_ARTIFACTS_STATISTICS: 'off',
    };
    for (const name of [
      'OPEN_ARTIFACTS_EXTRA_TYPES',
      'OPEN_ARTIFACTS_SHELL_DIR',
      'OPEN_ARTIFACTS_HOME_DIR',
      'OPEN_ARTIFACTS_REMOTE',
      'OPEN_ARTIFACTS_REMOTE_TOKEN',
      'OPEN_ARTIFACTS_HARNESS',
      'OPEN_ARTIFACTS_SESSION',
      'OPEN_ARTIFACTS_DAEMON_BIN',
      'OPEN_ARTIFACT_HOME',
    ]) {
      delete ctx.env[name];
    }
    const spawnEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(ctx.env)) {
      if (v !== undefined) spawnEnv[k] = v;
    }
    ctx.port = await freePort();
    ctx.daemon = spawn(process.execPath, [CLI, 'daemon', 'run', '--port', String(ctx.port)], {
      env: spawnEnv,
      cwd: ctx.workspace,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    ctx.daemon.stdout?.on('data', (chunk) => (ctx.daemonOut += String(chunk)));
    ctx.daemon.stderr?.on('data', (chunk) => (ctx.daemonOut += String(chunk)));
    ctx.exited = new Promise((resolve) => ctx.daemon!.once('exit', (code, signal) => resolve({ code, signal })));
    ctx.kill = () => {
      if (ctx.daemon?.exitCode === null) ctx.daemon.kill('SIGKILL');
    };
    process.on('exit', ctx.kill);
    assert.ok(await until(() => fs.existsSync(path.join(ctx.home!, 'daemon.json')), 30_000), `the daemon did not start:\n${ctx.daemonOut}`);
    ctx.host = await createHarness({
      harness: 'threads-e2e',
      agentName: 'Threads',
      home: ctx.home,
      autoStart: false,
      caps: { tools: 'native', library: 'own' },
      wake: () => 'queued',
    });
    await ctx.host.ready();
    await ctx.host.attach({ ...caller(), title: 'Threads chat', status: 'idle' });
  }, T);

  after(async () => {
    ctx.host?.close();
    if (ctx.daemon && ctx.daemon.exitCode === null) {
      ctx.daemon.kill('SIGTERM');
      await Promise.race([ctx.exited, new Promise((r) => setTimeout(r, 10_000))]);
    }
    ctx.kill?.();
    if (ctx.kill) process.off('exit', ctx.kill);
    if (ctx.root) fs.rmSync(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('(a) the daemon says threads: its health, doctor, and its log once', T, async () => {
    const state = (await readDaemon(ctx.home!))!;
    const health = (await (await fetch(`${state.url}/__open-artifacts/health`)).json()) as { nodeChildren: unknown };
    assert.deepEqual(health.nodeChildren, { mode: 'threads', reason: 'env', detail: 'OPEN_ARTIFACTS_NODE_CHILDREN=threads' });
    const envOverlay: Record<string, string | undefined> = {};
    for (const key of Object.keys(process.env)) {
      if (!(key in ctx.env!)) envOverlay[key] = undefined;
    }
    Object.assign(envOverlay, ctx.env);
    const run = await runCli(['doctor', '--json'], { env: envOverlay, cwd: ctx.workspace! });
    const report = JSON.parse(run.stdout) as { findings: Array<{ id: string; status: string; message: string }> };
    const finding = report.findings.find((f) => f.id === 'node-children');
    assert.equal(finding?.status, 'ok', run.stdout);
    assert.match(finding!.message, /worker threads of the daemon \(set by OPEN_ARTIFACTS_NODE_CHILDREN/);
  });

  it('(b) Slides: the server runs in a thread, serves the page, and runs check', T, async () => {
    const made = (await call({ action: 'publish', type_url: 'open-artifacts://type/slides', title: 'Threaded deck', open: 'never' })) as {
      url: string;
      root: string;
    };
    ctx.deck = made;
    const opened = (await call({ action: 'open', url: made.url })) as { view_url?: string };
    assert.ok(opened.view_url, JSON.stringify(opened));
    assert.ok(await until(() => /server slides: ready at http:\/\/127\.0\.0\.1:\d+\/ \(thread \d+\)/.test(log()), 30_000), log());
    // The server made the empty deck as it opened it: the agent's first write adds a slide.
    const deckFile = path.join(made.root, 'project', 'deck.json');
    assert.ok(await until(() => fs.existsSync(deckFile), 10_000), 'the server scaffolds the deck');
    const deck = JSON.parse(fs.readFileSync(deckFile, 'utf8')) as Record<string, unknown>;
    const slide = '<section class="slide"><h1>Made in a thread</h1></section>\n';
    await call({
      action: 'publish',
      url: made.url,
      files: { 'project/slides/s1.html': slide, 'project/deck.json': JSON.stringify({ ...deck, order: ['s1'] }, null, 2) },
    });
    assert.equal(fs.readFileSync(path.join(made.root, 'project', 'slides', 's1.html'), 'utf8'), slide);
    assert.equal(log().match(/type servers run in worker threads of the daemon/g)?.length, 1, 'said once');
    const server = await status('slides');
    assert.equal(server?.state, 'running', JSON.stringify(server));
    assert.equal(server?.pid, undefined, 'no process of its own');
    ctx.slidesPort = Number(new URL(server!.url!).port);
    const page = await fetch(opened.view_url!);
    assert.equal(page.status, 200);
    const checked = await call({ action: 'call', url: made.url, name: 'check' });
    assert.equal(JSON.stringify(checked).includes('"problems"'), true, JSON.stringify(checked).slice(0, 500));
  });

  it('(c) Docs: a write through its server lands, and reads back', T, async () => {
    const made = (await call({ action: 'publish', type_url: 'open-artifacts://type/docs', title: 'Threaded notes', open: 'never' })) as {
      url: string;
      root: string;
    };
    ctx.doc = made;
    const created = (await call({
      action: 'call',
      url: made.url,
      name: 'create',
      args: { call: { name: 'Threaded notes', doc: { markdown: '# Threaded notes\n\nWritten by a server in a worker thread.' } } },
    })) as { ok?: boolean; xml?: string };
    assert.equal(created.ok, true, JSON.stringify(created).slice(0, 500));
    assert.match(created.xml ?? '', /Written by a server in a worker thread\./);
    const read = (await call({ action: 'call', url: made.url, name: 'read', args: { call: {} } })) as { name?: string };
    assert.equal(read.name, 'Threaded notes');
    assert.ok(fs.readdirSync(made.root, { recursive: true }).length > 1, 'the doc is on disk');
    assert.ok(/server docs: ready at .* \(thread \d+\)/.test(log()), log());
    ctx.docsPort = Number(new URL((await status('docs'))!.url!).port);
  });

  it('(d) the Docs type changes: its server stops by its own shutdown, and the next call starts a new thread', T, async () => {
    const threads = () => [...log().matchAll(/server docs: ready at .* \(thread (\d+)\)/g)].map((m) => m[1]);
    const beforeThreads = threads();
    const manifest = path.join(ctx.builtin!, 'docs', 'artifact-type.json');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(manifest, later, later);
    // The roots are watched: a new entry in the root says something changed.
    // Said again every second: macOS may drop the one event a change makes.
    let n = 0;
    const said = setInterval(() => fs.writeFileSync(path.join(ctx.builtin!, `.changed-${n++}`), ''), 1000);
    fs.writeFileSync(path.join(ctx.builtin!, '.changed'), '');
    assert.ok(await until(() => /server docs: its type changed; stopping it/.test(log()), 20_000).finally(() => clearInterval(said)), log());
    assert.ok(await until(() => /--- exit 0\n$/.test(serverLog('docs')), 10_000), serverLog('docs'));
    const read = (await call({ action: 'call', url: ctx.doc!.url, name: 'read', args: { call: {} } })) as { name?: string };
    assert.equal(read.name, 'Threaded notes');
    const afterThreads = threads();
    assert.equal(afterThreads.length, beforeThreads.length + 1, log());
    assert.notEqual(afterThreads.at(-1), beforeThreads.at(-1));
    ctx.docsPort = Number(new URL((await status('docs'))!.url!).port);
  });

  it('(e) the daemon stops: its threads finish first, and nothing is left behind', T, async (t) => {
    if (process.platform === 'win32') return t.skip('Windows does not deliver SIGTERM to child processes');
    ctx.host!.close();
    ctx.daemon!.kill('SIGTERM');
    const { code, signal } = await Promise.race([
      ctx.exited!,
      new Promise<{ code: string; signal: null }>((r) => setTimeout(() => r({ code: 'timeout', signal: null }), 15_000)),
    ]);
    assert.deepEqual({ code, signal }, { code: 0, signal: null }, ctx.daemonOut);
    for (const type of ['slides', 'docs']) {
      assert.match(serverLog(type), /--- exit 0\n$/, `${type}: ${serverLog(type).slice(-500)}`);
    }
    // The daemon log says it stopped and why, once.
    assert.equal(log().match(/^\[[^\]]+\] daemon \S+ stopped \(SIGTERM\)$/gm)?.length, 1, log().slice(-600));
    assert.equal(fs.existsSync(path.join(ctx.home!, 'daemon.json')), false);
    assert.equal(fs.existsSync(path.join(ctx.home!, 'daemon.lock')), false);
    for (const port of [ctx.port!, ctx.slidesPort!, ctx.docsPort!]) {
      assert.equal(await listening(port), false, `port ${port} still listens`);
    }
    const ps = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const left = ps.split('\n').filter((line) => line.includes(ctx.home!) || line.includes(ctx.builtin!));
    assert.deepEqual(left, []);
  });
});
