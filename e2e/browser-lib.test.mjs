// The Chrome harness itself (`e2e/lib/browser.mjs`), against a page of its own on a local server: no artifact type, no
// daemon.
//
// `waitFor`, `evaluateAll` and `load`'s `ready` ask every frame of a tab. They must not ask a worker: Chrome 157 stops
// the renderer (a CHECK of its own, in `WorkerGlobalScope.location`) when `location` is read in a module worker whose
// script has not arrived yet, and the suites' usual question starts with `location.hostname…`. That was the
// `renderer crashed: iframe …/whiteboard/…` of the Cloudflare suites: the whiteboard starts a module worker
// (`whiteboard-looks`) while the test is still waiting for the board, and under `wrangler dev` its script takes long
// enough to arrive for the question to land in between, about one first load in four.
//
// Here the server sends the start of the worker's script and holds the rest back for as long as the test likes (the
// worker exists and has its context once the response has begun), so the question always lands in between.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch } from './lib/browser.mjs';
import { browserOff } from './lib/target.mjs';

const T = { timeout: 60000 };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const skip = browserOff || !findChrome() ? 'no browser (E2E_BROWSER=0 or no Chrome)' : false;

const PAGE = `<!doctype html><title>harness</title><div id="root"><p>Drawn</p></div>
<script type="module">
  const worker = new Worker('/worker.js', { type: 'module', name: 'held-back' });
  worker.addEventListener('message', event => { document.title = event.data; });
</script>`;

describe('the Chrome harness asks frames, not workers', { skip }, () => {
  const ctx = { release: null };

  before(async () => {
    ctx.held = new Promise(resolve => (ctx.release = resolve));
    ctx.server = http.createServer(async (req, res) => {
      if (req.url === '/worker.js') {
        // The worker has its context once the response begins; the rest of its script arrives when the test lets it.
        ctx.asked = true;
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.write('// The start of the script.\n');
        await ctx.held;
        res.end("postMessage('worker up: ' + self.name);");
      } else if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(PAGE);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
    ctx.url = `http://127.0.0.1:${ctx.server.address().port}/`;
    ctx.browser = await launch({ width: 800, height: 600 });
  });

  after(async () => {
    ctx.release?.();
    await ctx.browser?.close();
    ctx.server?.closeAllConnections?.();
    ctx.server?.close();
  });

  it('reads location while a module worker waits for its script, and the renderer lives', T, async () => {
    const page = await ctx.browser.load(ctx.url, { ready: "location.pathname === '/' && document.getElementById('root')?.childElementCount > 0", ignore: [/favicon/] });
    try {
      const start = Date.now();
      while (!ctx.asked && Date.now() - start < 10000) await sleep(20);
      assert.ok(ctx.asked, 'the page did not start its worker');
      // What the suites ask while a page loads, over and over, with the rest of the worker's script still on its way.
      await sleep(300);
      for (let i = 0; i < 40; i++) {
        const answers = await page.evaluateAll("location.hostname + ' ' + (typeof WorkerGlobalScope === 'undefined' ? 'frame' : 'worker')");
        assert.deepEqual(answers, ['127.0.0.1 frame'], 'only the page answers');
        await sleep(25);
      }
      assert.equal(await page.waitFor("location.hostname === '127.0.0.1' && document.querySelector('#root p')", 2000), true);
      assert.deepEqual(page.crashedFrames, []);
      assert.deepEqual(page.problems, []);
      // The worker was only waiting: once its script arrives it runs, and the page hears from it.
      ctx.release();
      assert.ok(await page.waitFor("document.title === 'worker up: held-back'", 10000), `the worker never ran: ${await page.evaluate('document.title')}`);
      assert.deepEqual(await page.evaluateAll("typeof WorkerGlobalScope === 'undefined' ? 'frame' : 'worker'"), ['frame'], 'a running worker is not asked either');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });
});

// A Sheet's chart is drawn by a worker in a sandboxed frame, which clears every name off its global object and refuses
// to run if one stays. The binding the harness gives the frames for crashes is such a name: given to workers too, it now
// and then arrived during the clearing and the chart showed "This chart can’t be shown", about one load in fifty on a
// slowed computer.
/** A worker that says, a second after it starts, which names of the harness are on its global object. */
const NAMING = `setTimeout(() => postMessage(Object.getOwnPropertyNames(globalThis).filter(name => name.startsWith('__openArtifacts'))), 1000);`;
const START = `const start = tell => { new Worker(URL.createObjectURL(new Blob([${JSON.stringify(NAMING)}]))).onmessage = event => tell(event.data); };`;
const NAMING_FRAME = `<script>${START} start(names => parent.postMessage(names, '*'));</script>`;
const WORKERS = `<!doctype html><title>workers</title><body>
<script>
  window.names = {};
  addEventListener('message', event => { window.names.ofFrameWorker = event.data; });
  ${START}
  start(names => { window.names.ofPageWorker = names; });
  const frame = document.createElement('iframe');
  frame.sandbox = 'allow-scripts';
  frame.srcdoc = ${JSON.stringify(NAMING_FRAME).replaceAll('</', '<\\/')};
  document.body.append(frame);
</script></body>`;

describe('the Chrome harness leaves a worker’s global object alone', { skip }, () => {
  const ctx = {};

  before(async () => {
    ctx.server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(WORKERS);
    });
    await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
    ctx.url = `http://127.0.0.1:${ctx.server.address().port}/`;
    ctx.browser = await launch({ width: 800, height: 600 });
  });

  after(async () => {
    await ctx.browser?.close();
    ctx.server?.closeAllConnections?.();
    ctx.server?.close();
  });

  it('gives its binding to the page and its frame, and nothing to their workers', T, async () => {
    const page = await ctx.browser.load(ctx.url, { ready: "document.title === 'workers'", ignore: [/favicon/] });
    try {
      assert.ok(await page.waitFor('window.names?.ofPageWorker && window.names.ofFrameWorker', 20000), 'a worker never answered');
      assert.deepEqual(await page.evaluate('window.names'), { ofPageWorker: [], ofFrameWorker: [] });
      assert.deepEqual(await page.evaluateAll('typeof globalThis.__openArtifactsE2ePageCrashed'), ['function', 'function']);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });
});

// The real mouse (`page.click`) and out-of-process frames. Chrome sends a mouse event to the frame whose region it is in
// as of the last frame the tab drew, not as the document stands. A Shell dialog or menu added over the artifact's frame
// (another site, so another process) and pressed at once, before the tab drew it, took the press into the frame under
// it; a tab brought to the front and pressed at once could miss its frame. About one press in fifteen did, more on a
// busy machine: the "page did not start a run" of the sample suites, and the Refresh the host-refresh suite never
// pressed. The harness now waits for the tab to draw before it presses (as a person only presses on what is drawn).
const OUTER = port => `<!doctype html><title>outer</title><body style="margin:0">
<iframe src="http://localhost:${port}/inner" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>
<script>
  window.pressed = 0;
  addEventListener('pointerdown', event => { if (event.target.id === 'over') window.pressed++; }, true);
  window.cover = () => { const d = document.createElement('div'); d.id = 'over'; d.style.cssText = 'position:fixed;left:100px;top:100px;width:300px;height:200px;background:#c96442;z-index:9'; document.body.append(d); return true; };
  window.uncover = () => (document.getElementById('over')?.remove(), true);
  // A small overlay that slides down as it shows (a menu opening): where it is when measured is not where it stays.
  window.slide = () => {
    const d = document.createElement('div'); d.id = 'over'; d.style.cssText = 'position:fixed;left:200px;top:100px;width:40px;height:40px;background:#c96442;z-index:9'; document.body.append(d);
    d.animate([{ transform: 'translateY(0)' }, { transform: 'translateY(160px)' }], { duration: 80, fill: 'forwards' });
    const box = d.getBoundingClientRect();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
</script></body>`;
const INNER = `<!doctype html><title>inner</title><body style="margin:0;height:100vh;background:#eee">
<script>window.pressed = 0; addEventListener('pointerdown', () => window.pressed++, true);</script></body>`;

describe('the Chrome harness presses on what the tab drew', { skip }, () => {
  const ctx = {};
  const ROUNDS = 40;

  before(async () => {
    ctx.server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.url === '/inner' ? INNER : OUTER(ctx.server.address().port));
    });
    await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
    // The page on 127.0.0.1, its frame on localhost: two sites, so the frame has a process of its own.
    ctx.url = `http://127.0.0.1:${ctx.server.address().port}/`;
    ctx.browser = await launch({ width: 800, height: 600 });
  });

  after(async () => {
    await ctx.browser?.close();
    ctx.server?.closeAllConnections?.();
    ctx.server?.close();
  });

  const open = () => ctx.browser.load(ctx.url, { ready: "location.pathname === '/inner'", ignore: [/favicon/] });
  /** `window.pressed` of the page (`outer`) and of its frame (`inner`). */
  const pressed = async page => {
    const [outer, inner] = await Promise.all([page.evaluate('window.pressed'), page.evaluateAll("location.pathname === '/inner' ? window.pressed : undefined")]);
    return { outer, inner: inner.find(v => v !== undefined) };
  };
  /** What was pressed once `all` presses have arrived, wherever they went: a frame of its own process counts its own a moment later. */
  const arrived = async (page, all) => {
    let now = await pressed(page);
    for (const end = Date.now() + 5000; now.outer + now.inner < all && Date.now() < end; now = await pressed(page)) await sleep(30);
    return now;
  };

  it('a press on an overlay added over an out-of-process frame reaches the overlay, every time', T, async () => {
    const page = await open();
    try {
      for (let i = 1; i <= ROUNDS; i++) {
        await page.evaluate('uncover()');
        await page.click(20, 20);
        await page.evaluate('cover()');
        await page.click(250, 200);
        assert.deepEqual(await arrived(page, 2 * i), { outer: i, inner: i }, `press ${i}: the first went to the frame, the second to the overlay`);
      }
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('a press on an overlay that moves while the tab draws it reaches the overlay where it went, every time', T, async () => {
    const page = await open();
    try {
      for (let i = 1; i <= ROUNDS; i++) {
        await page.evaluate('uncover()');
        await page.click(20, 20);
        await page.click(...(await page.evaluate('slide()')));
        assert.deepEqual(await arrived(page, 2 * i), { outer: i, inner: i }, `press ${i}: the first went to the frame, the second to the overlay`);
      }
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('a press in a tab just brought to the front reaches its out-of-process frame, every time', T, async () => {
    const [page, other] = [await open(), await open()];
    try {
      for (let i = 1; i <= ROUNDS; i++) {
        await other.cdp('Page.bringToFront', {});
        await other.click(20, 20);
        await page.cdp('Page.bringToFront', {});
        await page.click(250, 200);
        assert.equal((await arrived(page, i)).inner, i, `press ${i} reached the frame`);
      }
      assert.deepEqual([page.problems, other.problems], [[], []]);
    } finally {
      await page.close();
      await other.close();
    }
  });
});

// #201: the suites find buttons by their English names, and the Shell speaks the browser's language
// (`navigator.language`). Chrome on a computer set to Chinese started in Chinese, so `header button[aria-label="Share"]`
// was never there and a contributor's run failed all over. Here a Chrome that starts in Chinese by itself (a script
// that puts `--lang=zh-CN` before the harness's switches, as the computer's language would be) still speaks English; a
// case that asks for a language with its own `--lang` gets that one.
describe('the Chrome harness speaks English whatever Chrome speaks by itself', { skip: skip || (process.platform === 'win32' && 'a shell script stands in for Chrome') }, () => {
  const ctx = {};

  before(async () => {
    ctx.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-artifacts-e2e-lang-'));
    ctx.chrome = path.join(ctx.dir, 'chrome');
    fs.writeFileSync(ctx.chrome, `#!/bin/sh\nexec "${findChrome()}" --lang=zh-CN --accept-lang=zh-CN "$@"\n`, { mode: 0o755 });
    ctx.server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>lang</title><script>window.asked = ${JSON.stringify(String(req.headers['accept-language'] ?? ''))};</script>`);
    });
    await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
    ctx.url = `http://127.0.0.1:${ctx.server.address().port}/`;
  });

  after(() => {
    ctx.server?.closeAllConnections?.();
    ctx.server?.close();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  });

  const languages = async args => {
    const browser = await launch({ chrome: ctx.chrome, width: 400, height: 300, args });
    try {
      const page = await browser.load(ctx.url, { ready: "document.title === 'lang'", ignore: [/favicon/] });
      const seen = await page.evaluate('({ language: navigator.language, header: window.asked.split(",")[0] })');
      await page.close();
      return seen;
    } finally {
      await browser.close();
    }
  };

  it('a Chrome in Chinese runs the cases in English', T, async () => {
    assert.deepEqual(await languages([]), { language: 'en-US', header: 'en-US' });
  });

  it('a case that asks for a language gets it', T, async () => {
    assert.deepEqual(await languages(['--lang=pt-BR', '--accept-lang=pt-BR']), { language: 'pt-BR', header: 'pt-BR' });
  });
});
