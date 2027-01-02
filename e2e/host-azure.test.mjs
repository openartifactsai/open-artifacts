// End-to-end test of a cloud host that keeps nothing on its own disk (`OA_ARTIFACTS_URL`, and `OA_DATABASE_URL` when a
// Postgres server is at hand), in Chrome: the setup for a container platform, where a container's disk goes with it.
//
// It all runs twice: with the artifacts in a stand-in for Azure Blob Storage in this process
// (`packages/host/test/blob-server.ts`), and in one for S3 (`s3-server.ts` there), or in a real service that speaks S3 when
// `OA_TEST_S3_URL` and the AWS SDK's variables name one. `import`
// puts a whiteboard there, and leaves nothing in the data folder. The owner opens it on a host that has never seen it,
// and writes a note on the page. The host is then killed, with no chance to save anything, and its data folder deleted; a
// new host takes its place, and the open tab, reloaded, shows the note.
//
// With `OA_TEST_DATABASE_URL` (a server where databases may be made) the catalog is in Postgres and the new host's data
// folder starts empty; and a third host is started while the second still runs, as a new revision is: it answers its
// health check while it waits, and serves the page once the second was told to stop. Without a server the catalog is
// SQLite, and its file is the one thing carried over.
//
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { openArtifactsStore, parseArtifactsEnv } from '../packages/host/src/node/artifacts-env.ts';
import { startBlobServer } from '../packages/host/test/blob-server.ts';
import { makeBucket } from '../packages/host/test/s3-bucket.ts';
import { startS3Server } from '../packages/host/test/s3-server.ts';
import { realDatabase } from '../packages/host/test/postgres-shim.ts';
import { findChrome, launch } from './lib/browser.mjs';
import { inFramedPage, writeNote } from './lib/host-page.mjs';
import { until } from './lib/http.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 120000 };
const MAIN = path.join(repoRoot, 'packages', 'host', 'src', 'node', 'main.ts');
const SAMPLE = path.join(repoRoot, 'test-artifacts', 'whiteboard', 'elements');
const DATABASE = process.env.OA_TEST_DATABASE_URL;
const S3 = process.env.OA_TEST_S3_URL;

/** Where the artifacts are: the host's settings for it, and how its log names it. */
const STORES = {
  'Azure Blob Storage': {
    async start() {
      const { env, stop } = await startBlobServer();
      return { env, stop, place: /artifacts: http:\/\/127\.0\.0\.1:\d+\/devstoreaccount1\/site/ };
    },
  },
  S3: {
    async start() {
      if (!S3) {
        const { env, stop } = await startS3Server();
        // The SDK reads its settings from the environment, in this process too.
        Object.assign(process.env, env);
        return { env, stop, place: /artifacts: http:\/\/127\.0\.0\.1:\d+\/acme-site/ };
      }
      await makeBucket(S3);
      const folder = `e2e-${randomBytes(4).toString('hex')}`;
      const env = { OA_ARTIFACTS_URL: `${S3.replace(/\/+$/, '')}/${folder}` };
      const stop = async () => {
        const store = await openArtifactsStore(parseArtifactsEnv(env));
        for await (const key of store.list('')) await store.delete(key);
      };
      return { env, stop, place: new RegExp(`artifacts: .*/${folder}`) };
    },
  },
};

function skip() {
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  const built = ['dist/daemon/shell/index.html', 'dist/server/editors/whiteboard/index.html', 'dist/server/support.js'];
  const missing = built.filter(f => !fs.existsSync(path.join(repoRoot, f)));
  return missing.length ? `the host's pages are not built (npm run build): no ${missing.join(', ')}` : false;
}

/** A TCP port nobody listens on now. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** The site's one address, as an ingress has it: connections go to the port of the host `ctx.host` is now. */
function startIngress(port, ctx) {
  const server = net.createServer(socket => {
    const upstream = net.connect(ctx.host.port, '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    for (const [one, other] of [[socket, upstream], [upstream, socket]]) one.on('error', () => other.destroy()).on('close', () => other.destroy());
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)));
}

const health = async port => {
  try {
    return await (await fetch(`http://127.0.0.1:${port}/__open-artifacts/health`)).json();
  } catch {
    return null;
  }
};

for (const [name, { start }] of Object.entries(STORES)) describe(`a cloud host with its artifacts in object storage: ${name}`, { skip: skip() }, () => {
  const ctx = { hosts: [], data: null };

  /** Starts a host with a data folder of its own; resolves once it answers its health check as `ready` says. */
  const startHost = async ready => {
    const port = await freePort();
    const data = path.join(tmpDir('host-azure'), 'data');
    if (!DATABASE && ctx.data) {
      // The catalog is a file here: all that goes along, as from a backup.
      fs.mkdirSync(data, { recursive: true });
      for (const name of fs.readdirSync(ctx.data)) if (name.startsWith('host.db')) fs.copyFileSync(path.join(ctx.data, name), path.join(data, name));
    }
    const host = { port, data, log: '' };
    host.child = spawn(process.execPath, [MAIN, 'serve'], { env: { ...ctx.env, OA_DATA_DIR: data, OA_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    host.exited = new Promise(resolve => host.child.once('exit', resolve));
    host.child.stdout.on('data', chunk => (host.log += chunk));
    host.child.stderr.on('data', chunk => (host.log += chunk));
    ctx.hosts.push(host);
    await until(async () => ready(await health(port)), 30000);
    assert.ok(ready(await health(port)), `the host is not up:\n${host.log}`);
    return host;
  };
  const active = answer => !!answer && !answer.standby;
  const stored = async () => JSON.parse(Buffer.from((await ctx.store.get(`artifacts/${ctx.id}/index.json`)).bytes).toString()).files;
  const noteOnPage = (page, id) => inFramedPage(page, `document.querySelector('[data-wb-id="${id}"]')?.textContent ?? null`);
  const open = async () => {
    const page = await ctx.browser.load(`${ctx.app}/a/${ctx.id}`, { ready: "!!document.querySelector('iframe')", ignore: [/./] });
    assert.ok(await until(async () => (await inFramedPage(page, "document.querySelectorAll('.wb-elements [data-wb-id]').length")) > 0, 30000), 'the board does not show');
    return page;
  };
  const killAll = () => ctx.hosts.forEach(host => host.child.exitCode === null && host.child.kill('SIGKILL'));

  before(async () => {
    process.on('exit', killAll);
    ctx.storage = await start();
    ctx.store = await openArtifactsStore(parseArtifactsEnv(ctx.storage.env));
    const port = await freePort();
    ctx.app = `http://localhost:${port}`;
    ctx.env = {
      ...process.env,
      ...ctx.storage.env,
      ...(DATABASE ? { OA_DATABASE_URL: await realDatabase(DATABASE) } : {}),
      OA_BIND: '127.0.0.1',
      OA_APP_ORIGIN: ctx.app,
      OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}`,
      // Every host of the site has the same: a new container finds none on its disk.
      OA_SIGNING_KEYS: 'e'.repeat(40),
      OA_OWNER_KEY: 'owner-key-for-the-azure-e2e-0123456789',
    };
    ctx.data = path.join(tmpDir('host-azure'), 'import');
    // Not `spawnSync`: the stand-in answers from this process.
    const importing = spawn(process.execPath, [MAIN, 'import', SAMPLE], { env: { ...ctx.env, OA_DATA_DIR: ctx.data }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    for (const stream of [importing.stdout, importing.stderr]) stream.on('data', chunk => (out += chunk));
    assert.equal(await new Promise(resolve => importing.once('exit', resolve)), 0, `import failed: ${out}`);
    ctx.id = /as (art_[0-9a-z]+)/.exec(out)?.[1];
    assert.ok(ctx.id, out);
    ctx.host = await startHost(active);
    ctx.ingress = await startIngress(port, ctx);
    ctx.browser = await launch({ width: 1280, height: 800 });
    ctx.page = await ctx.browser.load(`${ctx.app}/auth/sign-in#key=${ctx.env.OA_OWNER_KEY}`, { ready: "document.getElementById('key')?.value.length > 0", ignore: [/./] });
    await ctx.page.evaluate("document.querySelector('form[action=\"/auth/owner-key\"] button[type=submit]').click()");
    assert.ok(await ctx.page.waitFor(`location.href === '${ctx.app}/'`, 20000), 'the owner was not signed in');
  });

  after(async () => {
    await ctx.browser?.close();
    ctx.ingress?.close();
    killAll();
    await Promise.all(ctx.hosts.map(host => host.exited));
    process.off('exit', killAll);
    await ctx.storage?.stop();
    removeTmp();
  });

  it('opens an artifact this host has never had on its disk', T, async () => {
    assert.equal(fs.existsSync(path.join(ctx.data, 'artifacts', ctx.id)), false, 'import leaves no copy');
    assert.equal(fs.existsSync(path.join(ctx.host.data, 'artifacts', ctx.id)), false, 'nor has the host one before it is opened');
    ctx.page = await open();
    assert.ok(fs.existsSync(path.join(ctx.host.data, 'artifacts', ctx.id, 'db')));
    assert.match(ctx.host.log, ctx.storage.place);
  });

  it('a note written on the page survives the host, killed, and its disk', T, async () => {
    assert.equal(await writeNote(ctx.page, 'keep-me', 'Outlives the container'), 200);
    assert.ok(await until(async () => 'db/elements/keep-me.json' in (await stored()), 10000), 'the note did not reach the store');
    ctx.host.child.kill('SIGKILL');
    await ctx.host.exited;
    fs.rmSync(path.join(ctx.host.data, 'artifacts'), { recursive: true });
    ctx.data = ctx.host.data;
    ctx.host = await startHost(active);
    ctx.page = await open();
    assert.ok(await until(async () => /Outlives the container/.test((await noteOnPage(ctx.page, 'keep-me')) ?? ''), 15000), 'the note is not on the page');
  });

  it('a new host stands by while the old one serves, and takes over with what was just written', { ...T, skip: !DATABASE && 'OA_TEST_DATABASE_URL names no server' }, async () => {
    const old = ctx.host;
    const next = await startHost(answer => answer?.standby === true);
    assert.equal(await writeNote(ctx.page, 'last-minute', 'Written at the last minute', [300, 60]), 200, 'the old one still serves');
    // As an ingress does once the new one is healthy; the old one is told to stop after that.
    ctx.host = next;
    old.child.kill('SIGTERM');
    assert.equal(await old.exited, 0, old.log);
    ctx.page = await open();
    assert.ok(await until(async () => /last minute/.test((await noteOnPage(ctx.page, 'last-minute')) ?? ''), 15000), 'the last note is not on the page');
    assert.equal(active(await health(next.port)), true);
  });
});
