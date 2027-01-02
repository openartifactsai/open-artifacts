// An on-screen keyboard over an editor that a site serves from another origin than its app, in Chrome (#251).
//
// The site is the real Node host (`packages/host`) on a free port: the app at `http://localhost:<port>`, each artifact at
// `http://<id>.content.localhost:<port>`. A phone's keyboard makes only the outermost window's visual viewport shorter,
// and the editor cannot read that window from a frame of another origin. The keyboard itself is not here: the tests make
// the app window's viewport shorter, as a browser does. `docs.test.mjs` and `slides.test.mjs` check more of what each
// editor does above a keyboard, in a frame of the same origin.
//
// Screenshots go to `OA_E2E_SHOTS` when it is set.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch, screenshots } from './lib/browser.mjs';
import { cli } from './lib/cli.mjs';
import { clickInPage, inFramedPage, tabPoint } from './lib/host-page.mjs';
import { until } from './lib/http.mjs';
import { ownerSession } from './lib/mcp-host.mjs';
import { browserOff, install, removeTmp, repoRoot, tmpDir, typePath } from './lib/target.mjs';

const T = { timeout: 120000 };
const MAIN = path.join(repoRoot, 'packages', 'host', 'src', 'node', 'main.ts');
const IGNORE = [/favicon\.ico/];
const PHONE = [390, 844];
/** What shows of the app's window over the keyboard, px. */
const OVER_KEYBOARD = 460;
const shots = screenshots();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function skip() {
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  const missing = ['dist/daemon/shell/index.html', 'dist/server/editors/docs/index.html', 'dist/server/editors/slides/index.html', 'dist/server/support.js']
    .map(file => path.join(repoRoot, file))
    .concat(path.join(typePath('docs'), 'scripts/cli.mjs'))
    .filter(file => !fs.existsSync(file));
  return missing.length ? `not built (npm run build): no ${missing.join(', ')}` : false;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

describe('an on-screen keyboard over an editor of a site', { skip: skip() }, () => {
  const ctx = {};

  before(async () => {
    const tmp = tmpDir('host-keyboard');
    const doc = path.join(tmp, 'notes');
    const markdown = Array.from({ length: 40 }, (_, i) => `Intro paragraph ${i + 1}.`).join('\n\n');
    ctx.cli = cli(install(typePath('docs'), 'docs').dir, { OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(tmp, 'state'), HOME: tmpDir('host-keyboard-home'), OPEN_ARTIFACTS_USER: 'E2E' });
    await ctx.cli.json(['create', doc, JSON.stringify({ name: 'Notes', doc: { markdown } })]);
    await ctx.cli.run(['stop']);
    const deck = path.join(tmp, 'deck');
    fs.mkdirSync(path.join(deck, 'project/slides'), { recursive: true });
    fs.writeFileSync(path.join(deck, 'project/deck.json'), JSON.stringify({
      v: 5, lists: 'css', title: 'Boxes', order: ['boxes'], cover: 'boxes', createdOnFiles: { v: 1, at: '2026-11-15T00:00:00Z' }, sections: {}, faces: {}, designSystems: [],
    }));
    fs.writeFileSync(path.join(deck, 'project/slides/boxes.html'), '<section id="boxes" style="background:#ffffff">\n  <div style="position:absolute;left:200px;top:200px;width:400px;height:300px;background:#cc3333"></div>\n</section>\n');

    const port = await freePort();
    ctx.app = `http://localhost:${port}`;
    const key = randomBytes(32).toString('hex');
    const env = { ...process.env, OA_DATA_DIR: path.join(tmp, 'data'), OA_PORT: String(port), OA_BIND: '127.0.0.1', OA_APP_ORIGIN: ctx.app, OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}`, OA_OWNER_KEY: key };
    for (const name of ['OA_SIGNING_KEYS', 'OA_CONTENT_SAME_SITE', 'OA_GUESTS', 'OA_PUBLIC_ACCESS']) delete env[name];
    const imported = root => {
      const done = spawnSync(process.execPath, [MAIN, 'import', root], { env, encoding: 'utf8', timeout: 60000 });
      assert.equal(done.status, 0, `import failed: ${done.stderr}`);
      return /as (art_[0-9a-z]+)/.exec(done.stdout)[1];
    };
    ctx.ids = { docs: imported(doc), slides: imported(deck) };
    let log = '';
    ctx.host = spawn(process.execPath, [MAIN, 'serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    ctx.host.stdout.on('data', chunk => (log += chunk));
    ctx.host.stderr.on('data', chunk => (log += chunk));
    ctx.stopHost = () => ctx.host.exitCode === null && ctx.host.kill('SIGKILL');
    process.on('exit', ctx.stopHost);
    assert.ok(await until(() => /pages: +(?:on|off)/.test(log), 30000), `the host did not start:\n${log}`);
    ctx.browser = await launch({ width: 1280, height: 800 });
    const home = await ctx.browser.load(`${ctx.app}/auth/sign-in`, { ignore: [/./] });
    await home.cdp('Network.setCookie', { name: 'oa_session', value: await ownerSession(ctx.app, key), url: ctx.app, httpOnly: true, sameSite: 'Lax' });
    await home.close();
  });

  after(async () => {
    await ctx.browser?.close();
    if (ctx.host) {
      const exited = new Promise(resolve => (ctx.host.exitCode !== null ? resolve() : ctx.host.once('exit', resolve)));
      ctx.host.kill('SIGTERM');
      await Promise.race([exited, sleep(5000)]);
      ctx.stopHost();
      process.off('exit', ctx.stopHost);
    }
    await ctx.cli?.run(['stop']).catch(() => {});
    removeTmp();
  });

  /**
   * The keyboard comes up, leaving `height` px of the app's window, or goes (null); `moved`: how far the browser moved
   * the window up for the field being typed in. Returns where what shows starts and ends in the editor's own window.
   */
  const keyboard = (page, height, moved = 0) => page.evaluate(`(() => {
    const [now, top] = [${height === null ? 'innerHeight' : height}, ${moved}];
    Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => now });
    Object.defineProperty(visualViewport, 'pageTop', { configurable: true, get: () => scrollY + top });
    visualViewport.dispatchEvent(new Event('resize'));
    const frame = document.querySelector('iframe[name="open-artifacts-shell"]').getBoundingClientRect();
    return { top: Math.max(0, top - frame.top), bottom: Math.min(frame.height, top + now - frame.top) };
  })()`);
  const box = (page, element) => inFramedPage(page, `(r => r ? { top: r.top, bottom: r.bottom } : null)((${element})?.getBoundingClientRect())`);
  /** Waits until `element` ends at `bottom` in the editor's window; where it was last, when it does not. */
  const endsAt = async (page, element, bottom, what) => {
    let at = null;
    assert.ok(await until(async () => (at = await box(page, element)) && Math.abs(at.bottom - bottom) <= 1, 5000), `${what}: ${JSON.stringify({ expected: bottom, at })}`);
    return at;
  };

  describe('a doc on a phone', () => {
    const bar = `document.querySelector('[data-selbar]')`;
    const sheet = `document.querySelector('[role="dialog"][aria-label="New comment"]')`;
    const comment = `document.querySelector('[data-selbar] button[aria-label="Comment"]')`;
    const paragraph = n => `[...document.querySelectorAll('.doc-text p')].find(p => p.textContent === 'Intro paragraph ${n}.')`;

    const openDoc = async () => {
      const page = await ctx.browser.load(`${ctx.app}/a/${ctx.ids.docs}`, { ready: `document.querySelector('.doc-text p')`, ignore: IGNORE });
      await page.cdp('Emulation.setDeviceMetricsOverride', { width: PHONE[0], height: PHONE[1], deviceScaleFactor: 1, mobile: true });
      await page.cdpFrames('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      assert.ok(await until(() => inFramedPage(page, `matchMedia('(pointer: coarse)').matches && innerWidth === ${PHONE[0]}`), 10000), 'the editor is not on a touch screen');
      assert.ok(!(await page.evaluateAll('location.origin')).every(origin => origin === ctx.app), 'the editor is on the app\u2019s own origin');
      return page;
    };
    /** Selects the first word of a paragraph the way the system does: the page is only told the selection changed. */
    const select = async (page, n) => {
      await inFramedPage(page, `(() => {
        const text = ${paragraph(n)}.firstChild;
        text.parentElement.closest('[contenteditable]').focus({ preventScroll: true });
        getSelection().setBaseAndExtent(text, 0, text, 5);
        return true;
      })()`);
      assert.ok(await until(() => inFramedPage(page, `!!${bar} && getComputedStyle(${bar}).visibility === 'visible'`), 5000), 'no toolbar for the selected word');
    };
    const tap = async (page, element) => {
      const at = await inFramedPage(page, `(r => [r.x + r.width / 2, r.y + r.height / 2])(${element}.getBoundingClientRect())`);
      const [x, y] = await tabPoint(page, at);
      await page.cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await page.cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };

    // GitHub issue #251: both stayed at the foot of the frame, behind the keyboard.
    it('has the toolbar of selected words, then the new comment, above the keyboard, and back down without it', T, async () => {
      const page = await openDoc();
      try {
        const foot = await inFramedPage(page, 'innerHeight');
        await select(page, 5);
        await endsAt(page, bar, foot, 'without a keyboard the toolbar is not at the foot of the page');
        const room = await keyboard(page, OVER_KEYBOARD);
        await endsAt(page, bar, room.bottom, 'the toolbar does not sit on the keyboard');
        await shots(page, 'site-docs-keyboard-toolbar.png');
        // The page is moved up for words low on it: the keyboard then covers less of the frame's foot.
        const moved = await keyboard(page, OVER_KEYBOARD, 200);
        await endsAt(page, bar, moved.bottom, 'the toolbar does not follow a page that was moved up');
        await keyboard(page, null);
        await endsAt(page, bar, foot, 'the toolbar did not follow the keyboard down');
        await keyboard(page, OVER_KEYBOARD);
        await endsAt(page, bar, room.bottom, 'the toolbar does not sit on the keyboard the second time');
        await tap(page, comment);
        assert.ok(await until(() => inFramedPage(page, `!!${sheet}`), 5000), 'Comment did not open a new comment');
        const at = await endsAt(page, sheet, room.bottom, 'the new comment does not sit on the keyboard');
        assert.ok(at.top >= 0, `the new comment starts above the screen: ${JSON.stringify(at)}`);
        await shots(page, 'site-docs-keyboard-comment.png');
        await keyboard(page, null);
        await endsAt(page, sheet, foot, 'the new comment did not follow the keyboard down');
        assert.deepEqual(page.problems, []);
      } finally {
        await page.close();
      }
    });

    it('knows of a keyboard that was up before the editor loaded', T, async () => {
      const page = await openDoc();
      try {
        const room = await keyboard(page, OVER_KEYBOARD);
        await inFramedPage(page, `(window.beforeReload = true)`);
        await page.evaluate(`(f => { f.src = f.src; })(document.querySelector('iframe[name="open-artifacts-shell"]'))`);
        assert.ok(await until(() => inFramedPage(page, `!window.beforeReload && !!${paragraph(5)}`), 20000), 'the editor did not load again');
        await select(page, 5);
        await endsAt(page, bar, room.bottom, 'the toolbar does not sit on the keyboard');
        assert.deepEqual(page.problems, []);
      } finally {
        await page.close();
      }
    });
  });

  // Found with issue #251: the same in a deck, whose panels make room for the keyboard.
  it('leaves a deck the room over the keyboard while a field of its panel is typed in', T, async () => {
    const element = `document.querySelector('[data-open-artifacts-mode="edit"] [data-open-artifacts-path="0"]')`;
    const field = `document.querySelector('[data-open-artifacts-properties] input[aria-label="Rotation"]')`;
    const height = `document.querySelector('[data-slide-workspace]')?.clientHeight`;
    const page = await ctx.browser.load(`${ctx.app}/a/${ctx.ids.slides}`, { ready: element, ignore: IGNORE });
    try {
      await clickInPage(page, element, 'the box on the slide');
      assert.ok(await until(() => inFramedPage(page, `!!${field}`), 10000), 'no Rotation field for the box');
      await inFramedPage(page, `(${field}.focus(), true)`);
      const room = await keyboard(page, OVER_KEYBOARD);
      const tall = () => inFramedPage(page, height);
      assert.ok(await until(async () => Math.abs((await tall()) - room.bottom) <= 1, 5000), `the deck does not end at the keyboard: ${JSON.stringify({ room, deck: await tall() })}`);
      await shots(page, 'site-slides-keyboard.png');
      const at = await box(page, field);
      assert.ok(at.top >= 0 && at.bottom <= room.bottom, `the field being typed in is behind the keyboard: ${JSON.stringify({ room, at })}`);
      await keyboard(page, null);
      assert.ok(await until(async () => (await tall()) === (await inFramedPage(page, 'innerHeight')), 5000), 'the deck did not get its room back');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });
});
