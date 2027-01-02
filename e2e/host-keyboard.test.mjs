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
import { clickInPage, clickOn, COMMENTS_BUTTON, inFramedPage, inFrameLayer, tabPoint } from './lib/host-page.mjs';
import { until } from './lib/http.mjs';
import { ownerSession } from './lib/mcp-host.mjs';
import { browserOff, install, removeTmp, repoRoot, tmpDir, typePath } from './lib/target.mjs';

const T = { timeout: 120000 };
const MAIN = path.join(repoRoot, 'packages', 'host', 'src', 'node', 'main.ts');
const IGNORE = [/favicon\.ico/];
const PHONE = [390, 844];
const TABLET = [820, 1180];
/** What shows of the app's window over the keyboard, px. */
const OVER_KEYBOARD = 460;
const shots = screenshots();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function skip() {
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  const editors = ['docs', 'slides', 'whiteboard', 'motion'].map(type => `dist/server/editors/${type}/index.html`);
  const missing = ['dist/daemon/shell/index.html', ...editors, 'dist/server/support.js']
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
    const makeBoard = (name, files) => {
      const board = path.join(tmp, name);
      for (const [file, data] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(board, 'db', file)), { recursive: true });
        fs.writeFileSync(path.join(board, 'db', `${file}.json`), JSON.stringify(data));
      }
      return board;
    };
    const board = makeBoard('board', {
      'board/meta': { v: 1, title: 'Board', order: ['line', 'words'] },
      'elements/line': { type: 'stroke', x: 100, y: 100, points: [0, 0, 40, 30, 80, 10, 120, 60], color: 'purple', width: 4 },
      'elements/words': { type: 'text', x: 100, y: 320, w: 260, text: 'Words to link', size: 'body' },
    });
    const pages = makeBoard('pages', {
      'board/meta': { v: 1, title: 'Pages', order: ['words'] },
      'board/pages': { pages: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`p${i + 1}`, { name: `Page ${i + 1}`, at: i + 1 }])) },
      'elements/words': { type: 'text', x: 100, y: 320, w: 260, text: 'See', size: 'body' },
    });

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
    ctx.ids = { docs: imported(doc), slides: imported(deck), whiteboard: imported(board), pages: imported(pages), motion: imported(path.join(repoRoot, 'test-artifacts/motion/entrances')) };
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
  /**
   * The same as Safari does it: it scrolls the page up by `moved` px, and takes that off the window's `innerHeight`, which
   * then is hardly more than what shows. The Shell's page is not long enough to scroll here, so its frame is moved.
   */
  const safariMoves = (page, height, moved) => page.evaluate(`(() => {
    const tall = document.documentElement.clientHeight - ${moved};
    window.beforeSafari ??= ['innerHeight', 'scrollY'].map(name => [name, Object.getOwnPropertyDescriptor(window, name)]);
    for (const [on, name, value] of [[window, 'innerHeight', tall], [window, 'scrollY', ${moved}], [visualViewport, 'pageTop', ${moved}], [visualViewport, 'height', ${height}]])
      Object.defineProperty(on, name, { configurable: true, get: () => value });
    const shown = document.querySelector('iframe[name="open-artifacts-shell"]');
    shown.style.translate = '0 ${-moved}px';
    visualViewport.dispatchEvent(new Event('resize'));
    const frame = shown.getBoundingClientRect();
    return { top: Math.max(0, -frame.top), bottom: Math.min(frame.height, ${height} - frame.top) };
  })()`);
  /** Undoes `safariMoves`; the keyboard stays. */
  const safariMovesBack = page => page.evaluate(`(() => {
    for (const [name, was] of window.beforeSafari) Object.defineProperty(window, name, was);
    document.querySelector('iframe[name="open-artifacts-shell"]').style.translate = '';
  })()`);
  const box = (page, element) => inFramedPage(page, `(r => r ? { top: r.top, bottom: r.bottom } : null)((${element})?.getBoundingClientRect())`);
  /** Waits until `element` ends at `bottom` in the editor's window; where it was last, when it does not. */
  const endsAt = async (page, element, bottom, what) => {
    let at = null;
    assert.ok(await until(async () => (at = await box(page, element)) && Math.abs(at.bottom - bottom) <= 1, 5000), `${what}: ${JSON.stringify({ expected: bottom, at })}`);
    return at;
  };

  /** Waits until `read` answers with a box inside `room`; where it was last, when it does not. */
  const isWithin = async (read, room, what) => {
    let at = null;
    const inside = async () => (at = await read()) && at.top >= room.top && at.bottom <= room.bottom;
    assert.ok(await until(inside, 5000), `${what}: ${JSON.stringify({ room, at })}`);
    return at;
  };
  /** Where `read` finds a box once it has come to rest (a dialog grows as it opens). */
  const atRest = async read => {
    let at = null;
    const same = async () => {
      const was = at;
      await sleep(150);
      at = await read();
      return at && was && at.top === was.top && at.bottom === was.bottom;
    };
    assert.ok(await until(same, 5000), 'it does not come to rest');
    return at;
  };
  /** An editor on a touch screen of `size`. */
  const openTouch = async (id, ready, size) => {
    const page = await ctx.browser.load('about:blank', { ignore: IGNORE });
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: size[0], height: size[1], deviceScaleFactor: 1, mobile: true });
    await page.cdp('Page.navigate', { url: `${ctx.app}/a/${id}` });
    assert.ok(await until(() => inFramedPage(page, `!!(${ready})`), 30000), `the editor did not load: ${ready}`);
    await page.cdpFrames('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    assert.ok(await until(() => inFramedPage(page, `matchMedia('(pointer: coarse)').matches && innerWidth === ${size[0]}`), 10000), 'the editor is not on a touch screen');
    // As `load` does, for what settles after the page shows (the board's first fit).
    await sleep(500);
    return page;
  };

  describe('a doc on a phone', () => {
    const bar = `document.querySelector('[data-selbar]')`;
    const sheet = `document.querySelector('[role="dialog"][aria-label="New comment"]')`;
    const comment = `document.querySelector('[data-selbar] button[aria-label="Comment"]')`;
    const paragraph = n => `[...document.querySelectorAll('.doc-text p')].find(p => p.textContent === 'Intro paragraph ${n}.')`;

    const openDoc = async () => {
      const page = await openTouch(ctx.ids.docs, `document.querySelector('.doc-text p')`, PHONE);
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

  // Found with issue #251: the rest of what makes room for a keyboard read the editor's own window too.
  it('has the whole box of a comment written low on a board above the keyboard', T, async () => {
    const page = await openTouch(ctx.ids.whiteboard, `document.querySelector('#wb-line')`, PHONE);
    try {
      await clickOn(page, COMMENTS_BUTTON, 'Comments');
      await page.click(...(await tabPoint(page, [190, 600])));
      const card = () => inFrameLayer(page, `(r => r ? { top: r.top, bottom: r.bottom } : null)(layer.querySelector('[data-comment-card]')?.getBoundingClientRect())`);
      assert.ok(await until(async () => (await card())?.top > 400, 10000), `no comment box low on the board: ${JSON.stringify(await card())}`);
      const resting = await atRest(card);
      await isWithin(card, await keyboard(page, OVER_KEYBOARD), 'the comment box is behind the keyboard');
      await shots(page, 'site-board-keyboard-comment.png');
      await isWithin(card, await safariMoves(page, OVER_KEYBOARD, PHONE[1] - OVER_KEYBOARD - 10), 'the comment box is not in what Safari shows');
      await safariMovesBack(page);
      await keyboard(page, null);
      assert.ok(await until(async () => Math.abs((await card()).top - resting.top) <= 1, 5000), `the comment box did not go back: ${JSON.stringify({ resting, now: await card() })}`);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('has a popover with a field above the keyboard', T, async () => {
    const page = await openTouch(ctx.ids.whiteboard, `document.querySelector('#wb-line')`, PHONE);
    try {
      const at = await inFramedPage(page, `(() => { const hit = document.querySelector('#wb-line .wb-hit'); const p = hit.getPointAtLength(hit.getTotalLength() / 2); const m = hit.getScreenCTM(); return [p.x * m.a + p.y * m.c + m.e, p.x * m.b + p.y * m.d + m.f]; })()`);
      await page.click(...(await tabPoint(page, at)));
      await clickInPage(page, `document.querySelector('[data-wb-bar="selection"] button[aria-label="Line thickness"]')`, 'Line thickness');
      const field = `document.querySelector('input[aria-label="Line thickness"]')`;
      assert.ok(await until(() => inFramedPage(page, `(${field}?.focus(), document.activeElement === ${field})`), 5000), 'no field for the thickness');
      const popover = () => box(page, `${field}.closest('[role="dialog"]')`);
      const resting = await atRest(popover);
      const frameTop = PHONE[1] - (await inFramedPage(page, 'innerHeight'));
      await isWithin(popover, await keyboard(page, frameTop + Math.round(resting.bottom) - 20), 'the keyboard covers the popover');
      await keyboard(page, null);
      assert.ok(await until(async () => Math.abs((await popover()).top - resting.top) <= 1, 5000), 'the popover did not go back');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  /** Types in the text on a board: a double click on it. */
  const typeOnBoard = async page => {
    const at = await tabPoint(page, await inFramedPage(page, `(r => [r.x + r.width / 2, r.y + r.height / 2])(document.querySelector('#wb-words').getBoundingClientRect())`));
    for (const clickCount of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await page.cdp('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount });
    const text = `document.querySelector('[contenteditable="true"]')`;
    assert.ok(await until(() => inFramedPage(page, `!!${text} && document.activeElement === ${text}`), 5000), 'the text is not being typed in');
    return text;
  };

  it('has the list of pages for an @ on a board in what shows over the keyboard', T, async () => {
    const page = await openTouch(ctx.ids.pages, `document.querySelector('#wb-words')`, PHONE);
    try {
      const text = await typeOnBoard(page);
      const { bottom } = await box(page, text);
      const frameTop = PHONE[1] - (await inFramedPage(page, 'innerHeight'));
      const room = await keyboard(page, frameTop + Math.round(bottom) + 40);
      await inFramedPage(page, `(getSelection().selectAllChildren(${text}), getSelection().collapseToEnd(), true)`);
      await page.type(' @');
      await isWithin(() => box(page, `document.querySelector('.wb-mentions')`), room, 'the list of pages is behind the keyboard');
      await shots(page, 'site-board-keyboard-pages.png');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('has the bar of a text on a board above the keyboard while a link is typed in it', T, async () => {
    const page = await openTouch(ctx.ids.whiteboard, `document.querySelector('#wb-words')`, TABLET);
    try {
      const text = await typeOnBoard(page);
      await inFramedPage(page, `(words => { getSelection().setBaseAndExtent(words, 0, words, 5); return true; })(document.createTreeWalker(${text}, NodeFilter.SHOW_TEXT).nextNode())`);
      await sleep(300);
      await clickInPage(page, `document.querySelector('[data-wb-format-bar] button[aria-label="Link"]')`, 'Link');
      const field = `document.querySelector('input[aria-label="Link address"]')`;
      assert.ok(await until(() => inFramedPage(page, `!!${field} && document.activeElement === ${field}`), 5000), 'no field for the link');
      const bar = () => box(page, `${field}?.closest('[data-wb-format-bar]')`);
      const resting = await atRest(bar);
      const frameTop = TABLET[1] - (await inFramedPage(page, 'innerHeight'));
      const room = await keyboard(page, frameTop + Math.round(resting.bottom) - 30);
      await isWithin(bar, room, 'the keyboard covers the bar with the link field');
      await shots(page, 'site-board-keyboard-link.png');
      await page.type('no link');
      await page.press('Enter');
      assert.ok(await until(async () => inFramedPage(page, `${field}?.getAttribute('aria-invalid') === 'true'`), 5000), 'the address is not refused');
      await isWithin(bar, room, 'the keyboard covers what is wrong with the address');
      await keyboard(page, null);
      assert.ok(await until(async () => Math.abs((await bar()).bottom - resting.bottom) <= 1, 5000), 'the bar did not go back');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('has the menu of a typed slash, and the fixes of a typo, in what shows over the keyboard', T, async () => {
    const page = await openTouch(ctx.ids.docs, `document.querySelector('.doc-text p')`, PHONE);
    try {
      const room = await keyboard(page, OVER_KEYBOARD);
      const menu = `document.querySelector('[role="listbox"][aria-label="Insert block"]')`;
      const typeEnd = async (n, typed) => {
        await inFramedPage(page, `(() => {
          const text = [...document.querySelectorAll('.doc-text p')].find(p => p.textContent.startsWith('Intro paragraph ${n}.')).firstChild;
          text.parentElement.closest('[contenteditable]').focus({ preventScroll: true });
          getSelection().collapse(text, text.length);
          return true;
        })()`);
        await sleep(100);
        await page.type(typed);
      };
      const typeAfter = async n => {
        await typeEnd(n, ' /');
        await isWithin(() => box(page, menu), room, `the menu is behind the keyboard after paragraph ${n}`);
        assert.ok((await box(page, menu)).bottom - (await box(page, menu)).top > 90, 'hardly any of the menu shows');
      };
      // Low over the keyboard, where the menu stands above the line, and in the middle, where neither side has room for all of it.
      const low = await inFramedPage(page, `[...document.querySelectorAll('.doc-text p')].findLast(p => p.getBoundingClientRect().bottom < ${room.bottom} - 8).textContent.match(/\\d+/)[0]`);
      await typeAfter(Number(low));
      await shots(page, 'site-docs-keyboard-slash.png');
      await page.press('Escape');
      await typeAfter(Number(low) - 4);
      await page.press('Escape');
      // The fixes of a word typed wrong, low over the keyboard.
      await typeEnd(Number(low) - 1, ' Teh team.');
      const typo = `document.querySelector('.doc-text [data-spelling-issue]')`;
      assert.ok(await until(() => inFramedPage(page, `!!${typo}`), 5000), 'the typo is not marked');
      await clickInPage(page, typo, 'the typo');
      await isWithin(() => box(page, `document.querySelector('[data-testid="spelling-fix-card"]')`), room, 'the spelling fixes are behind the keyboard');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('has the insert tools of a doc on a tablet stand on the keyboard, under the line being typed', T, async () => {
    const page = await openTouch(ctx.ids.docs, `document.querySelector('.doc-text p')`, TABLET);
    try {
      const tools = `document.querySelector('[data-doc-foot] [role="group"][aria-label="Insert"]')`;
      const line = n => `[...document.querySelectorAll('.doc-text p')].find(p => p.textContent.startsWith('Intro paragraph ${n}.'))`;
      assert.ok(await until(() => inFramedPage(page, `!!${tools}`), 5000), 'no insert tools');
      const resting = await atRest(() => box(page, tools));
      const shows = Math.round(TABLET[1] / 2);
      const room = await keyboard(page, shows);
      await isWithin(() => box(page, tools), room, 'the insert tools are behind the keyboard');
      await keyboard(page, null);
      await endsAt(page, tools, resting.bottom, 'the insert tools did not follow the keyboard down');
      // Written in first, then the keyboard: the lowest line over it is where the tools go.
      const low = Number(await inFramedPage(page, `[...document.querySelectorAll('.doc-text p')].findLast(p => p.getBoundingClientRect().bottom < ${room.bottom} - 4).textContent.match(/\\d+/)[0]`));
      await inFramedPage(page, `(() => {
        const text = ${line(low)}.firstChild;
        text.parentElement.closest('[contenteditable]').focus({ preventScroll: true });
        getSelection().collapse(text, text.length);
        return true;
      })()`);
      const clear = async what => {
        const at = await atRest(() => box(page, line(low)));
        const over = await isWithin(() => box(page, tools), room, 'the insert tools are behind the keyboard');
        assert.ok(at.bottom <= over.top && at.top >= room.top, `${what}: ${JSON.stringify({ line: at, tools: over })}`);
      };
      await keyboard(page, shows);
      await clear('the insert tools cover the line the caret is in');
      await page.type(' And more.');
      await clear('the insert tools cover the line being typed');
      await shots(page, 'site-docs-keyboard-insert.png');
      // Hardly anything shows: they do not take the last of it.
      const little = TABLET[1] - (await inFramedPage(page, 'innerHeight')) + 150;
      await keyboard(page, little);
      await endsAt(page, tools, resting.bottom, 'the insert tools hide the little that shows');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('has a whole dialog above the keyboard while its field is typed in', T, async () => {
    const page = await openTouch(ctx.ids.docs, `document.querySelector('.doc-text p')`, TABLET);
    try {
      await clickInPage(page, `document.querySelector('button[aria-label="Media"]')`, 'Media');
      await clickInPage(page, `[...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.trim() === 'Embed a video link')`, 'Embed a video link');
      const field = `document.querySelector('[role="dialog"] input[aria-label="Video link"]')`;
      assert.ok(await until(() => inFramedPage(page, `(${field}?.focus(), document.activeElement === ${field})`), 5000), 'no field for the link');
      const dialog = () => box(page, `${field}.closest('[role="dialog"]')`);
      const resting = await atRest(dialog);
      const frameTop = TABLET[1] - (await inFramedPage(page, 'innerHeight'));
      await isWithin(dialog, await keyboard(page, frameTop + Math.round(resting.bottom) - 60), 'the keyboard covers the foot of the dialog');
      await shots(page, 'site-docs-keyboard-dialog.png');
      await keyboard(page, null);
      assert.ok(await until(async () => Math.abs((await dialog()).top - resting.top) <= 1, 5000), `the dialog did not go back: ${JSON.stringify({ resting, now: await dialog() })}`);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('has the side panel of a film on a narrow window stand on the keyboard', T, async () => {
    const page = await openTouch(ctx.ids.motion, `document.querySelector('[data-video-transport]')`, [600, 844]);
    try {
      const sheet = `document.querySelector('[data-video-panel-sheet]')`;
      if (!(await inFramedPage(page, `!!${sheet}`))) await clickInPage(page, `document.querySelector('button[aria-label="Properties"]')`, 'Properties');
      const field = `${sheet}?.querySelector('input[aria-label="Name"]')`;
      assert.ok(await until(() => inFramedPage(page, `(f => f ? (f.focus(), true) : false)(${field})`), 15000), 'no Name field for the scene');
      const foot = await inFramedPage(page, 'innerHeight');
      await endsAt(page, sheet, foot, 'the panel does not end at the foot of the page');
      const room = await keyboard(page, OVER_KEYBOARD);
      await endsAt(page, sheet, room.bottom, 'the panel is behind the keyboard');
      await isWithin(() => box(page, field), room, 'the field being typed in is behind the keyboard');
      await shots(page, 'site-motion-keyboard-panel.png');
      await keyboard(page, null);
      await endsAt(page, sheet, foot, 'the panel did not follow the keyboard down');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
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
