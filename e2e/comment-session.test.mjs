// Choosing who gets a comment, in the comment itself: a real daemon (in this process, from source, in a temporary home),
// the built Docs, Slides and Page types in the Shell, in Chrome, and three made-up apps connected to the daemon. Ada's
// session made every artifact; Bram has a session of his own; Cleo has none, and her app starts one (or fails to).
// Claude Desktop is "opened" by a script of this test, which writes down the address.
//
// For a doc, a deck and a page:
//  (a) the agent's name in the comment box opens the Shell's menu; closing it, or choosing the session that has the
//      artifact, changes nothing;
//  (b) another session chosen, the comment sent: that session has the artifact and gets the comment, once; the one
//      before gets nothing; only sending moves it.
// In a doc:
//  (c) a new session that does not start: the comment is not posted, the words stay, the artifact stays; another
//      choice then sends them, and the new session starts on the model that was picked;
//  (d) an app that opens for the person to send in: the comment waits, its thread says so and opens the app again, and
//      the session that takes the artifact over gets the comment, once;
//  (e) the button in an open comment's header: the thread goes to another session with nothing written;
//  (f) the same with the keyboard alone;
//  (g) dark, and a window as narrow as a phone: the menu and the comment stay inside it.
//
// OA_E2E_SHOTS=<folder> keeps pictures of each step.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { createHarness } from '@openartifactsai/harness-kit';
import { findChrome, launch, screenshots } from './lib/browser.mjs';
import { freePort } from './lib/docs-rig.mjs';
import { CARET_SET } from './lib/editor.mjs';
import { until } from './lib/http.mjs';
import { browserOff, removeTmp, repoRoot, skipFor, tmpDir } from './lib/target.mjs';

const T = { timeout: 90000 };
const shot = screenshots();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function skip() {
  if (process.platform === 'win32') return 'the app opener is a script';
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  const missing = skipFor('docs') || skipFor('slides');
  if (missing) return missing;
  const built = ['dist/daemon/shell/index.html', 'dist/daemon/frame-host/client/comments.js'];
  return built.every(f => fs.existsSync(path.join(repoRoot, f))) ? false : 'the Shell or the frame host is not built (npm run build)';
}

/** The artifact's page, its comment cards' shadow roots included: every element that fits, in a frame of the Shell. */
const deep = selector => `(() => {
  const found = [];
  const look = root => {
    found.push(...root.querySelectorAll(${JSON.stringify(selector)}));
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) look(el.shadowRoot);
  };
  if (window !== top) look(document);
  return found.filter(el => el.getClientRects().length);
})()`;
/** What the comment boxes are drawn with, in both looks (the kit's and the docs editor's). */
const FIELD = 'textarea';
const NAME = '[data-agent-target]';
const NOTE = '[data-agent-target-note]';
const MODEL = '[data-agent-target-model]';
const ACTION = '[data-agent-target-action]';
const WAITING = '[data-agent-target-waiting]';
const MENU = "document.querySelector('[data-testid=agent-target-menu]')";
/** A row of the menu: by its id, or `new:<app>` for the app that starts a session (its id is its connection's). */
const row = id => (id.startsWith('new:') ? `[...(${MENU}?.querySelectorAll('[data-target^="app:"]') ?? [])].find(el => el.textContent.includes('${id.slice(4)}'))` : `${MENU}?.querySelector('[data-target="${id}"]')`);

describe('choosing who gets a comment', { skip: skip() }, () => {
  const ctx = { woken: [], opened: null, starts: [], fails: true };
  let page;

  /** What `expression` is in the first frame that knows it. */
  const framed = async expression => (await page.evaluateAll(expression).catch(() => [])).find(v => v !== undefined && v !== null);
  const text = selector => framed(`${deep(selector)}[0]?.textContent`);
  const shows = (selector, ms = 8000) => page.waitFor(`${deep(selector)}.length > 0`, ms);
  const gone = (selector, ms = 8000) => until(async () => !(await framed(`${deep(selector)}.length || null`)), ms);
  /** The middle of what `selector` finds in the artifact's page, on the window. */
  const middle = async selector => {
    const at = await framed(`(() => {
      const el = ${deep(selector)}[0];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    })()`);
    const frame = await page.evaluate(`(() => { const r = document.querySelector('iframe[name="open-artifacts-shell"]').getBoundingClientRect(); return [r.x, r.y]; })()`);
    return at && [at[0] + frame[0], at[1] + frame[1]];
  };
  const press = async (selector, what = selector) => {
    let at = null;
    const still = async () => {
      const was = at;
      at = await middle(selector);
      return at && was && at[0] === was[0] && at[1] === was[1];
    };
    assert.ok(await until(still, 8000, 80), `nothing to press: ${what}`);
    await page.click(...at);
  };
  const pressRow = async id => {
    assert.ok(await page.waitFor(`!!${row(id)}`, 10000), `the menu has no ${id}: ${await page.evaluate(`${MENU}?.innerText ?? 'no menu'`)}`);
    let at = null;
    const still = async () => {
      const was = at;
      at = await page.evaluate(`(() => { const el = ${row(id)}; el?.scrollIntoView({ block: 'nearest' }); const r = el?.getBoundingClientRect(); return r ? [r.x + r.width / 2, r.y + r.height / 2] : null; })()`);
      return at && was && at[0] === was[0] && at[1] === was[1];
    };
    assert.ok(await until(still, 5000, 80), `${id} does not hold still`);
    await page.click(...at);
    assert.ok(await page.waitFor(`!${MENU}`, 5000), 'the menu stays open after a choice');
  };
  const typing = () => page.waitFor(`(() => { let el = document.activeElement; while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; return window !== top && document.hasFocus() && !!el?.matches('textarea'); })()`, 5000);
  const ownerOf = id => {
    const { owner } = ctx.daemon.store.require(id);
    return owner ? `${owner.harness}:${owner.session}` : null;
  };
  /** What a session was woken with for an artifact. */
  const got = (session, words) => ctx.woken.filter(w => w.session === session && w.text.includes(words)).length;

  const open = async (id, ready) => {
    page = await ctx.browser.load(`${ctx.daemon.origin}/a/${id}`, { ready: "!!document.querySelector('[data-comments-button] button[aria-pressed]:not([disabled])')", timeout: 40000, ignore: [/favicon\.ico/, /fonts\.g/] });
    assert.ok(await shows(ready, 20000), `the artifact does not show ${ready}`);
    await sleep(300);
  };
  const isMac = process.platform === 'darwin';
  /** Opens the composer for a new comment, as a person does in each type. */
  const begin = {
    docs: async (words = 'ferry') => {
      await framed(`(() => {
        const p = ${deep('.ProseMirror p')}.find(el => el.textContent.includes(${JSON.stringify(words)}));
        if (!p) return null;
        p.closest('.ProseMirror').focus();
        const node = document.createTreeWalker(p, NodeFilter.SHOW_TEXT).nextNode();
        getSelection().setBaseAndExtent(node, 0, node, node.length);
        ${CARET_SET};
        return true;
      })()`);
      await sleep(200);
      await page.press('m', { alt: true, ...(isMac ? { meta: true } : { ctrl: true }) });
    },
    pinned: async selector => {
      await page.evaluate(`document.querySelector('[data-comments-button] button[aria-pressed]').click()`);
      assert.ok(await page.waitFor(`document.querySelector('[data-comments-button] button[aria-pressed]').getAttribute('aria-pressed') === 'true'`, 5000), 'comment mode did not come on');
      await sleep(500);
      await page.click(...await middle(selector));
    },
  };

  before(async () => {
    const tmp = tmpDir('comment-session');
    ctx.tmp = tmp;
    ctx.home = path.join(tmp, 'home');
    ctx.work = path.join(tmp, 'work');
    ctx.opened = path.join(tmp, 'opened.txt');
    for (const dir of [ctx.home, ctx.work]) fs.mkdirSync(dir, { recursive: true });
    const opener = path.join(tmp, 'opener.sh');
    fs.writeFileSync(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${ctx.opened}"\n`, { mode: 0o755 });
    for (const name of ['OPEN_ARTIFACTS_EXTRA_TYPES', 'OPEN_ARTIFACTS_SHELL_DIR', 'OPEN_ARTIFACTS_HOME_DIR', 'OPEN_ARTIFACTS_REMOTE', 'OPEN_ARTIFACTS_REMOTE_TOKEN', 'OPEN_ARTIFACTS_HARNESS', 'OPEN_ARTIFACTS_SESSION', 'OPEN_ARTIFACTS_TRUST_PROJECTS']) delete process.env[name];
    const port = await freePort();
    Object.assign(process.env, {
      OPEN_ARTIFACTS_HOME: ctx.home,
      OPEN_ARTIFACTS_USER_TYPES: path.join(tmp, 'types'),
      OPEN_ARTIFACTS_INSTALLED_TYPES: path.join(tmp, 'installed-types'),
      OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(tmp, 'servers'),
      OPEN_ARTIFACTS_PORT: String(port),
      OPEN_ARTIFACTS_APP_LINKS: opener,
    });
    const { startDaemon } = await import('../packages/daemon/src/daemon.ts');
    ctx.daemon = await startDaemon({ port, idleMs: 0, quiet: true, browse: null });
    const wake = params => (ctx.woken.push({ session: params.session, text: JSON.stringify(params) }), 'delivered');
    const app = async (harness, agentName, more = {}) => {
      const host = await createHarness({ harness, agentName, home: ctx.home, autoStart: false, caps: { tools: 'native', library: 'own' }, profile: { title: `${agentName} App` }, wake, ...more });
      await host.ready();
      return host;
    };
    ctx.ada = await app('ada-app', 'Ada');
    ctx.bram = await app('bram-app', 'Bram');
    ctx.cleo = await app('cleo-app', 'Cleo', {
      startSession: async request => {
        if (ctx.fails) throw new Error('Cleo App has no free seat');
        ctx.starts.push(request);
        await ctx.cleo.attach({ session: 'cleo-1', workspace: ctx.work, title: 'A new chat', status: 'idle' });
        return { session: 'cleo-1', workspace: ctx.work };
      },
      sessionModels: () => ({ models: [{ id: 'small', label: 'Small' }, { id: 'large', label: 'Large', efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] }], default: { model: 'small' } }),
    });
    await ctx.ada.attach({ session: 'ada-1', workspace: ctx.work, title: 'The first chat', status: 'idle' });
    await ctx.bram.attach({ session: 'bram-1', workspace: ctx.work, title: 'The other chat', status: 'idle' });
    ctx.browser = await launch({ width: 1280, height: 860 });
  });

  after(async () => {
    await ctx.browser?.close();
    for (const host of [ctx.ada, ctx.bram, ctx.cleo]) host?.close();
    await ctx.daemon?.close();
    removeTmp();
  });

  afterEach(async t => {
    if (page?.problems.length && t.passed === false) console.error(`the page said: ${page.problems.join('\n').slice(0, 1500)}`);
    if (page && shot.dir && t.passed === false) await shot(page, `fail-${t.name.slice(0, 40).replace(/\W+/g, '-')}.png`);
    await page?.close();
    page = undefined;
  });

  let made = 0;
  const call = async (args, session = 'ada-1') => {
    const result = await ctx.ada.call('Artifact', args, { session, workspace: ctx.work });
    assert.equal(result.error, undefined, `${args.action}: ${JSON.stringify(result.error)}`);
    return result;
  };
  /** An artifact of Ada's session, from the files a type starts with here. */
  const artifact = async (type, write) => {
    const folder = path.join(ctx.work, `${type}-${++made}`);
    await write(folder);
    const said = JSON.stringify(await call({ action: 'adopt', folder, type_url: `open-artifacts://type/${type}`, title: `${type} ${made}` }));
    const id = /art_[0-9a-z]+/.exec(said)?.[0];
    assert.ok(id, said);
    assert.equal(ownerOf(id), 'ada-app:ada-1');
    return id;
  };
  const doc = () => artifact('docs', async folder => {
    const { birth } = await import('../packages/type-server/src/docs/calls.ts');
    const { docDirOf } = await import('../packages/type-server/src/docs/store.ts');
    fs.mkdirSync(folder, { recursive: true });
    const out = birth(docDirOf(folder), { name: 'Ferry times', doc: { markdown: '# Ferry times\n\nThe ferry leaves at nine every morning.\n\nThe last boat back is at six.\n' } }, { id: 'owner', name: 'Owner' });
    assert.equal(out.status, 200, JSON.stringify(out.body));
  });
  const deck = () => artifact('slides', async folder => {
    fs.mkdirSync(path.join(folder, 'project', 'slides'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'project', 'deck.json'), JSON.stringify({ v: 4, createdOnFiles: { v: 1, at: '2026-12-01T00:00:00Z' }, lists: 'css', title: 'Ferry', cover: 'cover', order: ['cover'], sections: {}, faces: {}, designSystems: [], attachments: {} }));
    fs.writeFileSync(path.join(folder, 'project', 'slides', 'cover.html'), '<section id="cover" style="background:#fff"><h1 style="position:absolute;left:300px;top:400px;width:1300px;font-size:96px;color:#111">The ferry leaves at nine</h1></section>');
  });
  const site = () => artifact('page', async folder => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'index.html'), '<!doctype html><meta charset="utf-8"><title>Ferry</title><body style="margin:80px;font:24px sans-serif"><h1>The ferry leaves at nine</h1><p>The last boat back is at six.</p></body>');
  });

  const KINDS = [
    { type: 'docs', make: doc, ready: '.ProseMirror p', begin: () => begin.docs() },
    { type: 'slides', make: deck, ready: '[data-open-artifacts-mode="edit"] h1', begin: () => begin.pinned('[data-open-artifacts-mode="edit"] h1') },
    { type: 'page', make: site, ready: 'h1', begin: () => begin.pinned('h1') },
  ];
  for (const kind of KINDS) {
    it(`${kind.type}: a comment goes to the session chosen in its box, once, and only when it is sent`, T, async () => {
      const id = await kind.make();
      await open(id, kind.ready);
      await kind.begin();
      assert.ok(await typing(), 'the composer does not have the keyboard');
      const words = `Move this up (${kind.type})`;
      await page.type(words);
      assert.match(await text(NAME), /Ada/, 'the box names who gets it');
      // Closed without a choice.
      await press(NAME);
      assert.ok(await page.waitFor(`!!${row('session:bram-app:bram-1')}`, 10000), 'Bram’s session is not in the menu');
      await sleep(200);
      await shot(page, `${kind.type}-1-menu.png`);
      assert.match(await page.evaluate(`${row('now')}.textContent`), /The first chat/);
      await page.press('Escape');
      assert.ok(await page.waitFor(`!${MENU}`, 5000));
      assert.ok(await typing(), 'the words do not have the keyboard back');
      assert.equal(await framed(`${deep(NAME)}[0]?.hasAttribute('data-chosen')`), false);
      // Another session, then the one that has it again.
      await press(NAME);
      await pressRow('session:bram-app:bram-1');
      assert.ok(await page.waitFor(`${deep(NAME)}[0]?.hasAttribute('data-chosen')`, 5000));
      assert.match(await text(NAME), /Bram.*The other chat/);
      assert.ok(await shows(NOTE), 'nothing says what sending does');
      assert.equal(await framed(`${deep('[data-send-to-agent] input')}[0]?.checked ?? ${deep('[data-cds=Checkbox]')}[0]?.hasAttribute('data-checked')`), true, 'choosing does not tick the box');
      await shot(page, `${kind.type}-2-chosen.png`);
      assert.equal(await framed(`(() => {
        const name = ${deep(NAME)}[0];
        const before = name.parentElement.querySelector('[data-send-to-agent], [data-cds=Checkbox], label');
        const words = document.createRange();
        words.selectNodeContents(before);
        return words.getBoundingClientRect().right <= name.getBoundingClientRect().left + 1;
      })()`), true, 'the name lies over the words before it');
      await press(NAME);
      await pressRow('now');
      assert.ok(await gone(NOTE), 'the choice was not taken back');
      assert.equal(ownerOf(id), 'ada-app:ada-1', 'choosing moved the artifact');
      // Chosen and sent.
      await press(NAME);
      await pressRow('session:bram-app:bram-1');
      assert.ok(await typing());
      assert.equal(ownerOf(id), 'ada-app:ada-1', 'the artifact moved before the comment was sent');
      await page.press('Enter');
      assert.ok(await until(() => got('bram-1', words) > 0, 15000), `Bram’s session never heard of it: ${JSON.stringify(ctx.woken).slice(0, 400)}`);
      assert.equal(ownerOf(id), 'bram-app:bram-1');
      await sleep(1500);
      assert.equal(got('bram-1', words), 1, 'it came more than once');
      assert.equal(got('ada-1', words), 0, 'the session before got it too');
      assert.ok(await shows(ACTION), 'its card has no button to hand it on');
      await shot(page, `${kind.type}-3-sent.png`);
      assert.deepEqual(page.problems, []);
    });
  }

  it('docs: a session that does not start leaves the words and the artifact, and the next choice sends them', T, async () => {
    const id = await doc();
    ctx.fails = true;
    await open(id, '.ProseMirror p');
    await begin.docs();
    assert.ok(await typing());
    await page.type('Say which pier');
    await press(NAME);
    await pressRow('new:Cleo App');
    assert.ok(await shows(`${MODEL}:not([disabled])`), 'no model to pick for a new session');
    assert.match(await text(MODEL), /Small/);
    await page.press('Enter');
    assert.ok(await shows(`${NOTE} [role=alert]`, 15000), 'nothing says why it was not sent');
    assert.match(await text(`${NOTE} [role=alert]`), /Cleo App did not start a session/);
    await shot(page, 'docs-4-failed.png');
    assert.equal(await framed(`${deep(FIELD)}[0]?.value`), 'Say which pier', 'the words are gone');
    assert.equal(ownerOf(id), 'ada-app:ada-1');
    assert.equal(ctx.woken.filter(w => w.text.includes('Say which pier')).length, 0);
    // The same app once it can, on another model.
    ctx.fails = false;
    await press(MODEL);
    const models = "document.querySelector('[data-testid=agent-target-models]')";
    assert.ok(await page.waitFor(`!!${models}?.querySelector('[data-model=large]')`, 5000), 'the models do not open');
    await sleep(200);
    await shot(page, 'docs-5-models.png');
    const large = await page.evaluate(`(() => { const r = ${models}.querySelector('[data-model=large]').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await page.click(...large);
    assert.ok(await page.waitFor(`${deep(MODEL)}[0]?.textContent.includes('Large')`, 5000));
    assert.ok(await typing());
    await page.press('Enter');
    assert.ok(await until(() => ownerOf(id) === 'cleo-app:cleo-1', 15000), `the new session does not have it: ${ownerOf(id)}`);
    assert.equal(ctx.starts.length, 1);
    assert.equal(ctx.starts[0].model, 'large');
    assert.ok(await until(() => got('cleo-1', 'Say which pier') > 0, 15000), 'the new session never got the comment');
    await sleep(1500);
    assert.equal(got('cleo-1', 'Say which pier'), 1);
    assert.equal(got('ada-1', 'Say which pier'), 0);
    // The refusal itself is the one thing the page reported.
    assert.deepEqual(page.problems.filter(p => !/^HTTP 502: .*artifacts\.start$/.test(p)), []);
  });

  it('docs: an app opened for the person to send in: the comment waits, says so, and reaches the session that takes over', T, async () => {
    const id = await doc();
    await open(id, '.ProseMirror p');
    await begin.docs();
    assert.ok(await typing());
    await page.type('Add the winter times');
    await press(NAME);
    await pressRow('app:link:claude-code:desktop');
    assert.match(await text(NOTE), /Claude Desktop/);
    await page.press('Enter');
    const addresses = () => (fs.existsSync(ctx.opened) ? fs.readFileSync(ctx.opened, 'utf8').trim().split('\n') : []);
    assert.ok(await until(() => addresses().length === 1, 15000), 'the app was not opened');
    assert.match(addresses()[0], /^claude:\/\/code\/new\?q=/);
    assert.ok(decodeURIComponent(addresses()[0]).includes(id), 'the message does not name the artifact');
    // The app opens first, then the session before lets go of the artifact.
    assert.ok(await until(() => ownerOf(id) === null, 10000), `no session has it until one takes it: ${ownerOf(id)}`);
    assert.ok(await shows(WAITING, 10000), 'the thread does not say what it waits for');
    assert.match(await text(WAITING), /Claude Desktop/);
    const says = words => page.evaluateAll('document.body.innerText').then(all => all.some(one => String(one).includes(words)));
    assert.ok(await until(async () => !(await says('Ask Ada')), 8000), 'the page still names the agent it left');
    await shot(page, 'docs-6-waiting.png');
    await press(`${WAITING} button`, 'open the app again');
    assert.ok(await until(() => addresses().length === 2, 10000), 'the app was not opened again');
    await sleep(1000);
    assert.equal(ctx.woken.filter(w => w.text.includes('Add the winter times')).length, 0, 'the session before got it');
    // The app's new session takes it over, as the message tells it to.
    await ctx.ada.attach({ session: 'desk-1', workspace: ctx.work, title: 'From the message', status: 'idle' });
    const taken = await call({ action: 'adopt', url: `open-artifacts://artifact/${id}` }, 'desk-1');
    // The editor asks for the agent's status every few seconds: meanwhile its thread does not say that nobody has it.
    for (const until = Date.now() + 4000; Date.now() < until; await sleep(100)) {
      assert.equal(await says('No session owns this'), false, 'the thread says that no session has it, after one took it over');
    }
    const told = () => (JSON.stringify(taken).includes('Add the winter times') ? 1 : 0) + got('desk-1', 'Add the winter times');
    assert.ok(await until(() => told() > 0, 15000), 'the session that took it over never got the comment');
    await sleep(1500);
    assert.equal(told(), 1, 'it came more than once');
    assert.equal(ownerOf(id), 'ada-app:desk-1');
    assert.ok(await gone(WAITING), 'the thread still says it waits');
    assert.deepEqual(page.problems, []);
  });

  it('docs: an open comment goes to another session from its header, with nothing written, by keyboard alone', T, async () => {
    const id = await doc();
    await open(id, '.ProseMirror p');
    await begin.docs('last boat');
    assert.ok(await typing());
    await page.type('Is this still true');
    await page.press('Enter');
    assert.ok(await shows(ACTION, 10000), 'the open comment has no button to hand it on');
    const before = ctx.woken.length;
    assert.equal(await framed(`(el => el.scrollWidth <= el.clientWidth)([...${deep('[data-comment-message] span')}].find(el => el.textContent === 'You'))`), true, 'the writer’s name is cut');
    await framed(`(${deep(ACTION)}[0]?.focus(), 1)`);
    await page.press('Enter');
    assert.ok(await page.waitFor(`!!${row('session:bram-app:bram-1')}`, 10000), 'Enter does not open the menu');
    assert.ok(await page.waitFor(`${MENU}.contains(document.activeElement) || document.activeElement.contains(${MENU})`, 5000), 'the menu does not have the keyboard');
    for (let n = 0; n < 12 && !(await page.evaluate(`document.activeElement === ${row('session:bram-app:bram-1')}`)); n++) await page.press('ArrowDown');
    await shot(page, 'docs-7-keyboard.png');
    await page.press('Enter');
    assert.ok(await page.waitFor(`!${MENU}`, 5000));
    assert.ok(await typing(), 'the reply box does not have the keyboard');
    assert.match(await text(NAME), /Bram/);
    await shot(page, 'docs-8-pass-on.png');
    await page.press('Enter');
    assert.ok(await until(() => ownerOf(id) === 'bram-app:bram-1' && got('bram-1', 'Is this still true') > 0, 15000), `it did not go: ${ownerOf(id)}, ${JSON.stringify(ctx.woken.slice(before)).slice(0, 300)}`);
    await sleep(1500);
    assert.equal(got('bram-1', 'Is this still true'), 1);
    assert.equal(await framed(`${deep('[data-comment-card] [data-message]')}.length || null`) ?? 1, 1, 'an empty reply was posted');
    assert.deepEqual(page.problems, []);
  });

  for (const type of ['docs', 'slides']) {
    it(`${type}: dark, and as narrow as a phone, the menu and the comment stay in the window`, T, async () => {
      const kind = KINDS.find(k => k.type === type);
      const id = await kind.make();
      await open(id, kind.ready);
      await page.colorScheme('dark');
      await kind.begin();
      assert.ok(await typing());
      await page.type('Shorter');
      await press(NAME);
      await pressRow('new:Cleo App');
      assert.ok(await shows(`${MODEL}:not([disabled])`));
      await press(NAME);
      assert.ok(await page.waitFor(`!!${row('new:Cleo App')}`, 5000));
      await sleep(250);
      await shot(page, `${type}-9-dark.png`);
      await page.press('Escape');
      assert.ok(await page.waitFor(`!${MENU}`, 5000));
      await page.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: false });
      await sleep(800);
      if (!(await framed(`${deep(NAME)}.length || null`))) return; // this type closes its composer in so narrow a window
      const inside = '((r, w, h) => r.left >= 0 && r.right <= w + 1 && r.top >= 0 && r.bottom <= h + 1)';
      assert.ok(await page.waitFor(`(el => el && ${inside}(el.getBoundingClientRect(), innerWidth, innerHeight))(${deep(NOTE)}[0])`, 5000), 'the note runs out of the window');
      await press(NAME);
      assert.ok(await page.waitFor(`!!${row('new:Cleo App')}`, 5000));
      await sleep(250);
      await shot(page, `${type}-9-narrow.png`);
      assert.ok(await page.evaluate(`${inside}(${MENU}.getBoundingClientRect(), innerWidth, innerHeight)`), 'the menu runs out of the window');
      assert.deepEqual(page.problems, []);
    });
  }
});
