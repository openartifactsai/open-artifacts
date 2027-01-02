// End-to-end test of the library page the Orca plugin puts on Orca's left rail (`placement: "page"`), in Chrome: the
// built plugin (`dist/plugins/orca`, built here) with its worker running in this process, a real daemon (from source, in
// a temporary home), and a stand-in for Orca's desktop app that holds to what the real one (1.4.330) allows: the page is
// served alone under Orca's Content-Security-Policy, so nothing but its own files loads and no request leaves it; its
// messages to the worker go through `plugins/orca/test/orca-host.mjs` (64 KiB in, 1 MiB out, 120 in 10 seconds); no
// clipboard API, no windows, no `alert`; the system browser only after a click. A script stands in for `orca`, Orca's
// command line, and writes down what it was asked.
//
// - `OA_E2E_SHOTS=<folder>`: the library in light and dark, Settings, Templates and the stopped state go there.
//
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, afterEach, before, describe, it } from 'node:test';
import { orcaHost } from '../plugins/orca/test/orca-host.mjs';
import { findChrome, launch, screenshots } from './lib/browser.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 60000 };
const PLUGIN = path.join(repoRoot, 'dist', 'plugins', 'orca');
/** What Orca's desktop app serves a plugin's page with. */
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
const TOKENS = {
  light: { background: '#ffffff', foreground: '#0a0a0a', muted: '#f5f5f5', 'muted-foreground': '#737373', popover: '#ffffff', border: '#e5e5e5', destructive: '#e7000b' },
  dark: { background: '#0a0a0a', foreground: '#fafafa', muted: '#262626', 'muted-foreground': '#a1a1a1', popover: '#171717', border: 'rgb(255 255 255 / 0.1)', destructive: '#ff6467' },
};
/** Draws a thumbnail as large as real ones are (some 50 KB), in a page of its own. */
const PICTURE = `(() => {
  const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 400 });
  const at = canvas.getContext('2d');
  for (let n = 0; n < 2600; n++) { at.fillStyle = 'hsl(' + ((n * 37) % 360) + ' 60% ' + (30 + (n % 50)) + '%)'; at.fillRect((n * 71) % 640, (n * 53) % 400, 14, 9); }
  return canvas.toDataURL('image/jpeg', 0.8);
})()`;
const MANY = 120;
const shots = screenshots();
/** The library with its cards. */
const LIST = "document.querySelectorAll('.oa-card').length > 0";

function skip() {
  if (process.platform === 'win32') return 'a shell script stands in for the command line';
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  return false;
}

/** The script Orca puts before the page's own: its API, here over this server, and what its frame does not allow. */
const frameApi = ({ locale, theme, shell }) => `(() => {
  const ask = window.fetch.bind(window);
  const say = (what) => navigator.sendBeacon ? ask('/orca/said', { method: 'POST', body: JSON.stringify(what) }) : null;
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  let language = navigator.language, pressed = 0;
  for (const type of ['pointerdown', 'keydown']) addEventListener(type, (event) => { if (event.isTrusted) pressed = Date.now(); }, true);
  const clicked = () => { if (Date.now() - pressed > 5000) throw Object.assign(new Error('needs a click'), { code: 'user_activation_required' }); };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new DOMException('denied', 'NotAllowedError'); } } });
  window.open = () => null;
  window.alert = window.confirm = window.prompt = () => undefined;
  // Loads a local address as the page would: nothing may leave its frame.
  addEventListener('securitypolicyviolation', (event) => (window.__violations ??= []).push(event.violatedDirective + ' ' + event.blockedURI));
  const listeners = new Set();
  const orca = {
    get locale() { return language; },
    host: { has: (method) => ${JSON.stringify(shell ? ['shell.openExternal', 'files.saveAs'] : [])}.includes(method) },
    on(event, listener) { if (event === 'theme') { listeners.add(listener); ready.then(() => listeners.has(listener) && listener({ colorScheme: document.documentElement.className })); } return { dispose: () => listeners.delete(listener) }; },
    plugin: {
      async request(name, input, options = {}) {
        await ready;
        const response = await ask('/orca/request', { method: 'POST', body: JSON.stringify({ name, input: input ?? null }), signal: options.signal });
        const answer = await response.json();
        if (answer.error) throw Object.assign(new Error(answer.error.message), answer.error);
        return answer.result;
      },
    },
    ${shell ? `shell: { async openExternal(url) { clicked(); await say({ external: url }); return { opened: true }; } },
    files: { async saveAs({ suggestedName, mimeType, data }) { clicked(); await say({ saved: suggestedName, mimeType, bytes: data.byteLength ?? data.length }); return { status: 'saved' }; } },` : ''}
  };
  const ready = wait(30).then(() => { language = ${JSON.stringify(locale)}; });
  window.orca = Object.freeze(Object.defineProperties({}, Object.getOwnPropertyDescriptors(orca)));
  // Orca's look changed: its colours and class first, then the event.
  window.__look = (scheme, tokens) => {
    document.documentElement.className = scheme;
    document.querySelector('#orca-design-tokens').textContent = tokens;
    for (const listener of listeners) listener({ colorScheme: scheme });
  };
})();`;
const tokenCss = (theme) => `:root{${Object.entries(TOKENS[theme]).map(([name, value]) => `--orca-${name}:${value}`).join(';')}}`;

/** Orca: serves the plugin's page, passes its messages on to the worker, and has the worker's `orca` object. */
async function startOrca({ cli, workspaces, context }) {
  const handlers = {};
  const calls = [];
  const said = [];
  const logs = [];
  const turnedAway = [];
  let host = orcaHost(handlers);
  const state = { locale: 'en', theme: 'light', shell: true, settings: { cliPath: cli }, context };
  const nothing = { dispose() {} };
  const orca = {
    log: (line) => logs.push(line),
    host: {
      has: () => true,
      async call(method, params) {
        calls.push([method, params]);
        if (method === 'settings.get') return { settings: state.settings };
        if (method === 'workspace.list') return { workspaces };
        if (method === 'agents.list') return { agents: [] };
        if (method === 'workspace.readContext') return state.context;
        if (method === 'workspace.open' || method === 'statusBar.update') return { ok: true };
        throw Object.assign(new Error(`unknown method ${method}`), { code: 'unknown_method' });
      },
    },
    events: { on: () => nothing },
    settings: { onDidChange: () => nothing },
    commands: { register: () => nothing },
    panels: { handle: (name, handler) => ((handlers[name] = handler), nothing), post() {} },
  };
  const entry = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'orca-plugin.json'), 'utf8')).contributes.panels.find((panel) => panel.placement === 'page').entry;
  const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.woff2': 'font/woff2' };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://frame.invalid');
    const json = (value) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (url.pathname === '/orca/said') return said.push(body), json({});
      const gone = new AbortController();
      response.on('close', () => gone.abort());
      try {
        const result = await host.request(body.name, body.input, { signal: gone.signal });
        // A route the page needs and the worker's table lacks: nothing else would show it.
        if (result?.failed === 'refused') turnedAway.push(result.message);
        return json({ result });
      } catch (error) {
        return json({ error: { code: error.code ?? 'internal_error', message: error.message, retryAfterMs: error.retryAfterMs } });
      }
    }
    const file = path.join(PLUGIN, decodeURIComponent(url.pathname));
    if (!file.startsWith(`${PLUGIN}${path.sep}`) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return response.writeHead(404).end();
    let body = fs.readFileSync(file);
    if (url.pathname === `/${entry}`) body = `<!doctype html><html class="${state.theme}"><head><meta charset="utf-8"><style id="orca-design-tokens">${tokenCss(state.theme)}</style><script>${frameApi(state)}</script></head>${body}`;
    response.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'content-security-policy': CSP }).end(body);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    orca,
    state,
    calls,
    said,
    logs,
    turnedAway,
    address: `http://127.0.0.1:${server.address().port}/${entry}?rev=1`,
    get host() {
      return host;
    },
    /** What is counted starts again: the limits are per 10 seconds, and each test opens the page anew. */
    fresh() {
      host = orcaHost(handlers);
      calls.length = said.length = turnedAway.length = 0;
    },
    close: () => (server.closeAllConnections(), new Promise((done) => server.close(done))),
  };
}

describe("the library on Orca's left rail", { skip: skip() }, () => {
  const ctx = {};

  /** The page, as Orca opens it. */
  async function open({ ready = LIST, ...state } = {}) {
    Object.assign(ctx.app.state, { locale: 'en', theme: 'light', shell: true, ...state });
    ctx.app.fresh();
    const page = (ctx.page = await ctx.browser.load(ctx.app.address, { ready, timeout: 30000 }));
    page.seen = async (what, ms = 15000) => assert.ok(await page.waitFor(what, ms), `not seen: ${what}`);
    page.press1 = async (find) => {
      const at = await page.evaluate(`(async () => { const el = ${find}; if (!el) return null; el.scrollIntoView({ block: 'center' }); await new Promise((done) => setTimeout(done, 60)); const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      assert.ok(at, `nothing to press: ${find}`);
      await page.click(...at);
    };
    return page;
  }
  /** The page kept to what Orca allows, all the way. */
  async function done(page, turnedAway = []) {
    assert.deepEqual(await page.evaluate('window.__violations ?? []'), [], 'nothing was asked of the network');
    assert.deepEqual(ctx.app.host.refused, [], 'Orca refused nothing');
    assert.deepEqual(ctx.app.turnedAway, turnedAway, 'the worker takes every call the page makes');
    await page.close();
    ctx.page = null;
  }
  const card = (title) => `[...document.querySelectorAll('.oa-card')].find((el) => el.querySelector('.oa-name')?.textContent === ${JSON.stringify(title)})`;
  const button = (text) => `[...document.querySelectorAll('button, a, [role=menuitem], [role=tab]')].find((el) => el.textContent.trim() === ${JSON.stringify(text)})`;
  const ran = () => (fs.existsSync(ctx.ran) ? fs.readFileSync(ctx.ran, 'utf8').trim().split('\n').filter(Boolean) : []);
  const until = async (check, what) => {
    for (let tries = 0; tries < 200; tries++) {
      if (await check()) return;
      await new Promise((next) => setTimeout(next, 50));
    }
    assert.fail(`timed out: ${what}`);
  };

  before(async () => {
    const built = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'build-plugins.mjs'), '--only', 'orca', '--no-skill'], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stdout + built.stderr);
    assert.deepEqual([fs.readdirSync(PLUGIN).sort(), fs.readdirSync(path.join(PLUGIN, 'panel'))], [['LICENSE', 'NOTICE', 'README.md', 'README.zh-CN.md', 'assets', 'dist', 'orca-plugin.json', 'panel'], ['index.tsx']], 'neither sources nor tests are in it');
    const tmp = (ctx.tmp = fs.realpathSync(tmpDir('orca-page')));
    const repo = (ctx.repo = path.join(tmp, 'work', 'my-app'));
    const home = path.join(tmp, 'home');
    for (const dir of [repo, home]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ homeWorkspace: path.join(tmp, 'home-workspace'), marketplaces: {} }));
    for (const name of Object.keys(process.env)) if (/^(?:OPEN_ARTIFACTS_|CLAUDECODE$|ORCA_)/.test(name)) delete process.env[name];
    Object.assign(process.env, {
      OPEN_ARTIFACTS_HOME: home,
      OPEN_ARTIFACTS_USER_TYPES: path.join(tmp, 'types'),
      OPEN_ARTIFACTS_INSTALLED_TYPES: path.join(tmp, 'installed-types'),
      OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(tmp, 'servers'),
      OPEN_ARTIFACTS_STATISTICS: 'off',
      // Nothing asks the network.
      OPEN_ARTIFACTS_OFFICIAL_SITE_URL: 'http://127.0.0.1:9',
      OPEN_ARTIFACTS_GITHUB_API: 'http://127.0.0.1:9',
      OPEN_ARTIFACTS_GITHUB_RAW: 'http://127.0.0.1:9',
    });
    const { startDaemon } = await import('../packages/daemon/src/daemon.ts');
    ctx.start = (port) => startDaemon({ port, idleMs: 0, quiet: true, browse: null, harnessCli: async () => [] });
    ctx.daemon = await ctx.start(0);
    const state = () => JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
    ctx.call = async (name, body, query = {}) => {
      const at = state();
      const url = new URL(`/api/open-artifacts.${name}`, at.url);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${at.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      assert.ok(response.ok, `${name}: ${response.status}`);
      return response.json();
    };
    ctx.token = state().token;

    // More cards than one answer holds pictures for, each with its thumbnail; the last three are the ones used here.
    ctx.browser = await launch({ width: 1280, height: 860 });
    const blank = await ctx.browser.load('about:blank');
    const picture = await blank.evaluate(PICTURE);
    await blank.close();
    assert.ok(picture.length > 30_000, `${picture.length} bytes`);
    ctx.ids = {};
    const titles = [...Array.from({ length: MANY }, (_, at) => `Draft ${at + 1}`), 'Field guide', 'Release board', 'Quarterly review'];
    const TYPES = { 'Field guide': 'docs', 'Release board': 'whiteboard', 'Quarterly review': 'slides' };
    for (const title of titles) {
      const folder = title === 'Release board' ? path.join(tmp, 'elsewhere', 'board') : path.join(repo, 'artifacts', title.toLowerCase().replaceAll(' ', '-'));
      const { id } = await ctx.call('artifacts.create', { type: TYPES[title] ?? 'docs', title, folder });
      ctx.ids[title] = id;
      // Chosen, as a captured one is not shown for an artifact with nothing in it yet.
      await ctx.call('artifacts.thumbnail.pick', { id, picture });
    }

    // Orca's command line: writes down what it is asked, and says it did it.
    const cli = path.join(tmp, 'orca');
    ctx.ran = path.join(tmp, 'ran.txt');
    fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${ctx.ran}'\nif [ "$2" = list ]; then echo '{"ok":true,"result":{"tabs":[]}}'; else echo '{"ok":true,"result":{"browserPageId":"page-1"}}'; fi\n`, { mode: 0o755 });
    ctx.app = await startOrca({ cli, workspaces: [{ id: 'w1', kind: 'worktree', name: 'my-app', path: repo, branch: 'main', hostId: 'local' }], context: null });
    const plugin = await import(pathToFileURL(path.join(PLUGIN, 'dist', 'main.mjs')).href);
    await plugin.default(ctx.app.orca);
    ctx.deactivate = plugin.deactivate;
  });

  // A test that failed leaves its page: the next one's messages are its own.
  afterEach(async () => {
    await ctx.page?.close();
    ctx.page = null;
  });

  after(async () => {
    await ctx.browser?.close();
    await ctx.deactivate?.();
    await ctx.app?.close();
    await ctx.daemon?.close();
    if (ctx.tmp) removeTmp(ctx.tmp);
  });

  it('shows the whole library with its pictures, within what Orca lets a page ask, and never holds the token', T, async () => {
    const page = await open();
    await page.seen(`[...document.querySelectorAll('.oa-card img')].filter((img) => img.naturalWidth > 0).length >= 8`);
    // Down to the end, as a person scrolls: each card's picture comes as it nears the view.
    await page.evaluate(`(async () => { const box = [...document.querySelectorAll('*')].find((el) => el.scrollHeight > el.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(el).overflowY)) ?? document.scrollingElement; for (let y = 0; y <= box.scrollHeight; y += 700) { box.scrollTop = y; await new Promise((done) => setTimeout(done, 60)); } })()`);
    const shown = await page.evaluate(`document.querySelectorAll('.oa-card').length`);
    assert.ok(shown >= 40, `${shown} cards`);
    await page.seen(`[...document.querySelectorAll('.oa-card')].every((el) => [...el.querySelectorAll('img')].some((img) => img.naturalWidth > 0))`);
    assert.ok(ctx.app.host.seen.length < 60, `${ctx.app.host.seen.length} messages`);
    const held = await page.evaluate(`JSON.stringify([document.documentElement.outerHTML, { ...localStorage }, { ...sessionStorage }])`);
    assert.ok(!held.includes(ctx.token));
    assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'nothing sticks out sideways');
    await page.evaluate(`document.querySelectorAll('*').forEach((el) => (el.scrollTop = 0))`);
    await shots(page, 'orca-page-light.png');
    await done(page);
  });

  it('an artifact opens as a tab in its workspace, which comes to the front; without one, in the system browser', T, async () => {
    const page = await open();
    fs.rmSync(ctx.ran, { force: true });
    await page.press1(card('Field guide'));
    await until(() => ctx.app.calls.some(([method]) => method === 'workspace.open'), 'the workspace was not shown');
    const view = `http://127.0.0.1:${new URL(ctx.daemon.origin).port}/a/${ctx.ids['Field guide']}`;
    assert.equal(ran().at(-1), `tab create --url ${view} --worktree path:${ctx.repo} --json --focus`);
    assert.deepEqual(ctx.app.calls.filter(([method]) => method === 'workspace.open').map(([, params]) => params), [{ workspaceId: 'w1' }]);
    // Made outside every workspace, with none in front.
    const before = ran().length;
    await page.press1(card('Release board'));
    await until(() => ctx.app.said.length === 1, 'the system browser was not asked');
    assert.deepEqual(ctx.app.said, [{ external: view.replace(ctx.ids['Field guide'], ctx.ids['Release board']) }]);
    assert.equal(ran().length, before);
    await done(page);
  });

  it('New makes the artifact and opens it; its name changes from the page, and a change made elsewhere shows up', T, async () => {
    ctx.app.state.context = { workspaceId: 'w1', branch: 'main', displayName: 'my-app', terminals: [] };
    const page = await open();
    const was = (await ctx.call('artifacts')).artifacts.length;
    fs.rmSync(ctx.ran, { force: true });
    await page.press1(button('New'));
    await page.seen(`!!document.querySelector('[role=menuitem][data-type=slides]')`);
    await page.press1(`document.querySelector('[role=menuitem][data-type=slides]')`);
    await until(() => ran().some((line) => line.startsWith('tab create')), 'the new artifact was not opened');
    const { artifacts } = await ctx.call('artifacts');
    assert.equal(artifacts.length, was + 1);
    const made = artifacts.find((one) => !Object.values(ctx.ids).includes(one.id));
    assert.match(ran().at(-1), new RegExp(`/a/${made.id}`));
    ctx.app.state.context = null;

    // The daemon's events reach the page through the worker.
    await ctx.call('artifacts.update', { id: made.id, title: 'Renamed by an agent' });
    await page.seen(`!!${card('Renamed by an agent')}`);
    await ctx.call('artifacts.delete', { id: made.id });
    await page.seen(`!${card('Renamed by an agent')}`);
    await done(page);
  });

  it('copies a link without a clipboard API; a link out goes to the system browser after a click', T, async () => {
    const page = await open();
    await page.evaluate(`document.addEventListener('copy', () => (window.__copied = document.activeElement.value), true)`);
    await page.press1(`${card('Field guide')}.parentElement.querySelector('[aria-haspopup=menu]')`);
    // Its shortcut follows its name.
    const copy = `[...document.querySelectorAll('[role=menuitem]')].find((el) => el.textContent.startsWith('Copy link'))`;
    await page.seen(`!!${copy}`);
    await page.press1(copy);
    await page.seen(`!!window.__copied`, 5000);
    assert.equal(await page.evaluate('__copied'), `${ctx.daemon.origin.replace('localhost', '127.0.0.1')}/a/${ctx.ids['Field guide']}`);

    await page.press1(button('Settings'));
    await page.seen(`!!${button('Statistics')}`);
    await page.press1(button('Statistics'));
    await page.seen(`!!document.querySelector('[data-testid=statistics-docs]')`);
    await page.press1(`document.querySelector('[data-testid=statistics-docs]')`);
    await until(() => ctx.app.said.some((one) => one.external), 'the link was not opened');
    assert.match(ctx.app.said.find((one) => one.external).external, /^https:\/\/.*statistics/);
    assert.equal(await page.evaluate(`location.href.split('#')[0]`), ctx.app.address, 'the page stayed');
    await done(page);
  });

  it('a file goes up through the worker in parts and arrives whole', T, async () => {
    const page = await open();
    const size = 1_500_000;
    const status = await page.evaluate(`(async () => {
      const bytes = new Uint8Array(${size}).map((_, at) => (at * 31) % 256);
      const response = await fetch('/api/open-artifacts.artifacts.source?' + new URLSearchParams({ id: ${JSON.stringify(ctx.ids['Field guide'])}, name: 'notes.bin' }), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob([bytes]) });
      return response.status + ' ' + (await response.text()).slice(0, 300);
    })()`);
    assert.match(status, /^200 /);
    const kept = fs.readFileSync(path.join(ctx.repo, 'artifacts', 'field-guide', 'sources', 'notes.bin'));
    assert.ok(kept.equals(Buffer.from(new Uint8Array(size).map((_, at) => (at * 31) % 256))));
    // What is not the page's to call stays with the worker.
    assert.match(await page.evaluate(`fetch('/api/open-artifacts.tools.call', { method: 'POST', body: '{}' }).then((r) => 'answered ' + r.status, (error) => error.message)`), /does not call POST tools\.call/);
    await done(page, ['The library page does not call POST tools.call.']);
  });

  it("the rest of a card's menu, a folder, and every section of Settings go through the worker", T, async () => {
    const page = await open();
    const at = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
    const item = (text) => `[...document.querySelectorAll('.oa-menu [role=menuitem]')].find((el) => el.textContent.startsWith(${JSON.stringify(text)}))`;
    const menu = async (title, text) => {
      await page.press1(`${card(title)}.parentElement.querySelector('[aria-haspopup=menu]')`);
      await page.seen(`!!${item(text)}`);
      await page.press1(item(text));
    };
    const titles = async () => (await ctx.call('artifacts')).artifacts.map((one) => one.title);

    // A copy (of a doc with something in it), deleted, and put back.
    await ctx.call('artifacts.blank', { id: ctx.ids['Field guide'] });
    await menu('Field guide', 'Duplicate');
    await until(async () => (await titles()).filter((title) => title.includes('Field guide')).length === 2, 'no copy');
    const copy = (await titles()).find((title) => title.includes('Field guide') && title !== 'Field guide');
    await page.seen(`!!${card(copy)}`);
    await menu(copy, 'Delete');
    await page.seen(`!!${at('[role=dialog] [data-danger=true]')}`);
    await page.press1(at('[role=dialog] [data-danger=true]'));
    await page.seen(`!${card(copy)} && !!${at('.oa-toast-undo')}`);
    assert.ok(!(await titles()).includes(copy));
    await page.press1(button('Undo'));
    await page.seen(`!!${card(copy)}`);

    // Share opens the artifact with its panel.
    fs.rmSync(ctx.ran, { force: true });
    await menu('Field guide', 'Share');
    await until(() => ran().some((line) => line.startsWith('tab create')), 'Share opened nothing');
    assert.match(ran().at(-1), new RegExp(`/a/${ctx.ids['Field guide']}\\?panel=share`));

    await menu('Field guide', 'Save as template');
    await page.seen(`!!${at('[data-testid=save-template-id]')}`);
    await page.evaluate(`${at('[data-testid=save-template-id]')}.select()`);
    await page.type('field-guide');
    await page.press1(at('[data-testid=save-template-submit]'));
    await page.seen(`!!${at('[data-testid=save-template-done]')}`);
    await page.press1(`${at('[data-testid=save-template-dialog]')}.querySelector('[data-primary=true]')`);

    // A folder, and the artifact moved into it.
    await page.press1(button('New'));
    await page.seen(`!!${at('.oa-menu [data-testid=new-folder]')}`);
    await page.press1(at('.oa-menu [data-testid=new-folder]'));
    await page.seen(`!!${at('[data-testid=folder-name-dialog] input')}`);
    await page.type('Research');
    await page.press1(`${at('[data-testid=folder-name-dialog]')}.querySelector('[data-primary=true]')`);
    await until(async () => (await ctx.call('folders')).folders.some((folder) => folder.name === 'Research'), 'no folder');
    const folder = (await ctx.call('folders')).folders.find((one) => one.name === 'Research').id;
    await menu(copy, 'Move to');
    await page.seen(`!!${at(`.oa-move-item[data-folder-id="${folder}"]`)}`);
    await page.press1(at(`.oa-move-item[data-folder-id="${folder}"]`));
    await until(async () => (await ctx.call('artifacts')).artifacts.find((one) => one.title === copy).folderId === folder, 'not moved');

    await page.press1(button('Settings'));
    await page.seen(`document.querySelectorAll('.oa-set-nav-item').length > 4`);
    const sections = await page.evaluate(`[...document.querySelectorAll('.oa-set-nav-item')].map((el) => el.dataset.section)`);
    for (const section of sections) {
      await page.press1(at(`.oa-set-nav-item[data-section="${section}"]`));
      await page.seen(`!!${at(`[data-settings-section="${section}"]`)}`);
      // What the section reads is asked for.
      await new Promise((next) => setTimeout(next, 250));
    }
    await page.press1(button('Templates'));
    await page.seen(`${at('[data-testid=gallery-cards]')}?.textContent.includes('Field guide')`);
    await done(page);
  });

  it("speaks Orca's language and wears its colours, also when they change; Settings and Templates are there", T, async () => {
    const page = await open({ locale: 'zh', theme: 'dark' });
    await page.seen(`!!${button('作品')} && !!${button('新建')}`);
    const look = () => page.evaluate(`[document.documentElement.lang, getComputedStyle(document.body).backgroundColor, getComputedStyle(document.body).color, getComputedStyle(document.documentElement).colorScheme]`);
    assert.deepEqual(await look(), ['zh-CN', 'rgb(10, 10, 10)', 'rgb(250, 250, 250)', 'dark']);
    await shots(page, 'orca-page-dark.png');
    await page.evaluate(`__look('light', ${JSON.stringify(tokenCss('light'))})`);
    await page.seen(`getComputedStyle(document.documentElement).colorScheme === 'light'`);
    assert.deepEqual((await look()).slice(1, 3), ['rgb(255, 255, 255)', 'rgb(10, 10, 10)']);
    await page.press1(button('设置'));
    await page.seen(`document.body.innerText.includes('共享') || document.body.innerText.includes('分享')`);
    await shots(page, 'orca-page-settings.png');
    await page.press1(button('模板库'));
    await page.seen(`!!document.querySelector('input')`);
    await shots(page, 'orca-page-templates.png');
    await done(page);
  });

  it('a daemon that restarts is found again; one that stays away is said, with a button that starts it', T, async () => {
    const page = await open();
    const port = Number(new URL(ctx.daemon.origin).port);
    await ctx.daemon.close();
    await new Promise((next) => setTimeout(next, 400));
    ctx.daemon = await ctx.start(port);
    await ctx.call('artifacts.update', { id: ctx.ids['Quarterly review'], title: 'Yearly review' });
    await page.seen(`!!${card('Yearly review')}`, 20000);
    assert.equal(await page.evaluate(`!!document.querySelector('[data-testid=orca-stopped]')`), false);

    await ctx.daemon.close();
    await page.seen(`!!document.querySelector('[data-testid=orca-stopped]')`, 30000);
    await shots(page, 'orca-page-stopped.png');
    // It runs again by the time the person presses: the button finds it.
    ctx.daemon = await ctx.start(port);
    await page.press1(`document.querySelector('[data-testid=orca-start]')`);
    await page.seen(`!!${card('Yearly review')}`, 20000);
    await done(page);
  });

  it('in a browser client of Orca it only says where the library is, and asks the worker nothing', T, async () => {
    const page = await open({ shell: false, ready: `getComputedStyle(document.querySelector('#note')).opacity === '1'` });
    assert.match(await page.evaluate('document.body.innerText'), /^The Open Artifacts library opens in the Orca desktop app\.$/);
    assert.deepEqual(ctx.app.host.seen, []);
    await done(page);
  });
});
