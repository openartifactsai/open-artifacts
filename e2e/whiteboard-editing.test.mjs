import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch, useBrowserPool } from './lib/browser.mjs';
useBrowserPool();
import { cli } from './lib/cli.mjs';
import { boardShown, clickInside, clickOn } from './lib/editor.mjs';
import { until } from './lib/http.mjs';
import { browserOff, install, removeTmp, skipFor, tmpDir, typePath } from './lib/target.mjs';

const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
const mac = process.platform === 'darwin';
const mod = mac ? { meta: true } : { ctrl: true };
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

describe('whiteboard handles: arrow grips, locked ratios and keys while resizing', { skip: skipFor('whiteboard') || browserOff || !findChrome(), timeout: 180000 }, () => {
  const rect = { type: 'shape', kind: 'rect', color: 'white' };
  const items = {
    plain: { type: 'arrow', from: [0, 0], to: [300, 0], bow: 0, head: 'end', color: 'ink' },
    left: { ...rect, x: 0, y: 80, w: 100, h: 60, text: 'Left' },
    right: { ...rect, x: 320, y: 200, w: 100, h: 60, text: 'Right' },
    joined: { type: 'arrow', from: 'left', to: 'right', head: 'end', color: 'ink' },
    box: { ...rect, x: 0, y: 300, w: 100, h: 60 },
    kept: { ...rect, x: 160, y: 300, w: 100, h: 60 },
    grid: { type: 'table', x: 460, y: 0, head: true, color: 'white', cols: { a: { at: 1, w: 120 }, b: { at: 2, w: 120 } }, rows: { one: { at: 1, a: 'A', b: 'B' }, two: { at: 2, a: 'C', b: 'D' } } },
  };
  let browser, run, board, page, stored;

  before(async () => {
    const { dir } = install(typePath('whiteboard'));
    run = cli(dir, { HOME: tmpDir('wb-handles-home'), OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('wb-handles-state') });
    board = tmpDir('wb-handles');
    const put = (key, value) => {
      const file = path.join(board, 'db', key + '.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    put('board/meta', { v: 1, title: 'Handles', order: [...Object.keys(items), 'other'] });
    put('board/pages', { pages: { p1: { name: 'One', at: 1 }, p2: { name: 'Two', at: 2 } } });
    for (const [id, item] of Object.entries(items)) put('elements/' + id, item);
    put('elements/other', { type: 'note', x: 0, y: 0, w: 220, h: 160, color: 'yellow', tilt: 0, text: 'Second page', page: 'p2' });
    stored = id => JSON.parse(fs.readFileSync(path.join(board, 'db/elements', id + '.json'), 'utf8'));
    browser = await launch({ width: 1200, height: 800 });
    const { url } = await run.json(['open', board, '--type', 'whiteboard', '--json']);
    const entry = new URL(url);
    entry.searchParams.set('open_artifacts_bench', '1');
    page = await browser.load(entry.href, { ready: boardShown(query('#wb-plain')) });
  });
  after(async () => {
    await page?.close();
    await browser?.close();
    await run?.run(['stop', board]);
    removeTmp();
  });

  const mouse = (type, [x, y], buttons, modifiers = 0) => page.cdp('Input.dispatchMouseEvent', { type, x, y, button: buttons || type === 'mouseReleased' ? 'left' : 'none', buttons, clickCount: type === 'mouseMoved' ? 0 : 1, modifiers });
  const centerOf = element => page.evaluate(`(r => [r.x + r.width / 2, r.y + r.height / 2])(${element}.getBoundingClientRect())`);
  const frame = () => page.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(1))))');
  const pull = async (from, to, modifiers = 0) => {
    for (let n = 1; n <= 8; n++) {
      await mouse('mouseMoved', [from[0] + ((to[0] - from[0]) * n) / 8, from[1] + ((to[1] - from[1]) * n) / 8], 1, modifiers);
      await frame();
    }
  };
  /** A point on an arrow, in the page's pixels: a quarter of the way along, or at `part` of its length. */
  const alongArrow = (id, part = 0.25) => page.evaluate(`(path => { const at = path.getPointAtLength(path.getTotalLength() * ${part}).matrixTransform(path.getScreenCTM()); return [at.x, at.y]; })(${query(`#wb-${id} g > path`)})`);
  const nothingPicked = async () => {
    await page.press('Escape');
    assert.ok(await page.waitFor(`window === top && !${query('.wb-handle, .wb-arrow-end')}`, 3000));
  };
  const halos = `document.querySelectorAll('.wb-sel-arrow-halo').length`;

  it('gives a straight arrow three round grips and no halo, an elbow one pills, and two arrows only their halos', async () => {
    await page.click(...await alongArrow('plain'));
    assert.ok(await page.waitFor(`document.querySelectorAll('.wb-arrow-end').length === 2 && document.querySelectorAll('.wb-arrow-leg[data-round]').length === 1`, 4000), 'two ends and the middle');
    assert.equal(await page.evaluate(halos), 0, 'the grips say it is picked');
    assert.deepEqual(await page.evaluate(`['.wb-arrow-end', '.wb-arrow-leg'].map(name => (s => [s.width, s.height, s.borderRadius, s.cursor])(getComputedStyle(document.querySelector(name))))`), [['10px', '10px', '50%', 'move'], ['10px', '10px', '50%', 'move']]);

    await page.click(...await alongArrow('joined'));
    assert.ok(await page.waitFor(`${query('.wb-arrow-leg')} && !${query('.wb-arrow-leg[data-round]')}`, 4000), 'the legs of an elbow arrow keep their pills');
    assert.equal(await page.evaluate(halos), 0);

    await page.click(...await alongArrow('plain'), { shift: true });
    assert.ok(await page.waitFor(`${halos} === 2 && !${query('.wb-arrow-end')}`, 4000), 'two arrows have halos and no grips');
    await nothingPicked();
  });

  it('keeps the grips in sight while an end is dragged, and the middle one follows', async () => {
    await page.click(...await alongArrow('plain', 0.75));
    const end = query('.wb-arrow-end[data-end="to"]');
    const middle = query('.wb-arrow-leg[data-round]');
    assert.ok(await page.waitFor(`${end} && ${middle}`, 4000));
    const from = await centerOf(end);
    const middleBefore = await centerOf(middle);
    const to = [from[0], from[1] - 60];
    await mouse('mouseMoved', from, 0);
    await mouse('mousePressed', from, 1);
    await pull(from, to);
    assert.deepEqual(await page.evaluate(`[${end}, ${middle}].map(grip => getComputedStyle(grip).opacity)`), ['1', '1']);
    const [x, y] = await centerOf(end);
    assert.ok(Math.abs(x - to[0]) <= 2 && Math.abs(y - to[1]) <= 2, `the end is under the pointer: ${[x, y]}`);
    const [atX, atY] = await centerOf(middle);
    const tail = [from[0] - 300, from[1]];
    assert.ok(atY < middleBefore[1] - 15 && Math.abs(atY - (tail[1] - (60 * (atX - tail[0])) / 300)) <= 2, `the middle grip stays on the line: ${[atX, atY]}`);
    await mouse('mouseReleased', to, 0);
    assert.ok(await until(() => stored('plain').to[1] < 0), 'the end is saved where it was let go');
    await nothingPicked();
  });

  it('takes Shift pressed while the pointer rests in a resize', async () => {
    await clickOn(page, query('#wb-box'));
    const corner = query('.wb-handle[data-handle="se"]');
    assert.ok(await page.waitFor(corner, 4000));
    const from = await centerOf(corner);
    const to = [from[0] + 80, from[1]];
    await mouse('mouseMoved', from, 0);
    await mouse('mousePressed', from, 1);
    await pull(from, to);
    const height = () => page.evaluate(`${query('#wb-box')}.getBoundingClientRect().height`);
    const free = await height();
    const shift = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 };
    await page.cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...shift, modifiers: 8 });
    assert.ok(await until(async () => await height() > free + 10), 'the shape keeps its proportions as soon as Shift goes down');
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...shift, modifiers: 0 });
    assert.ok(await until(async () => Math.abs(await height() - free) < 1), 'and is free again when it comes up');
    await page.cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...shift, modifiers: 8 });
    await mouse('mouseReleased', to, 0, 8);
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...shift, modifiers: 0 });
    assert.ok(await until(() => stored('box').w > 110 && Math.abs(stored('box').w / stored('box').h - 100 / 60) < 0.05), `saved: ${stored('box').w} by ${stored('box').h}`);
    await nothingPicked();
  });

  it('leaves the other pages alone when a resize is over in one quick move', async () => {
    const pages = `${query('[data-wb-pages-button]')}?.getAttribute('aria-label')`;
    const before = await page.evaluate(pages);
    assert.match(before, /2/, 'the board has two pages');
    const { w, h } = stored('kept');
    await clickOn(page, query('#wb-kept'));
    const corner = query('.wb-handle[data-handle="se"]');
    assert.ok(await page.waitFor(corner, 4000));
    const from = await centerOf(corner);
    await page.dragMouse(from, [from[0] + 60, from[1]]);
    assert.ok(await until(() => stored('kept').w > w + 40), 'the shape is wider');
    await new Promise(done => setTimeout(done, 800));
    assert.equal(await page.evaluate(pages), before);
    assert.equal(stored('other').text, 'Second page');
    assert.ok(JSON.parse(fs.readFileSync(path.join(board, 'db/board/meta.json'), 'utf8')).order.includes('other'));
    await page.press('z', mod);
    assert.ok(await until(() => stored('kept').w === w && stored('kept').h === h), 'undone in one step');
    await nothingPicked();
  });

  it('ends a resize where it is let go, also when the handle goes while it is held', async () => {
    const size = () => { const { w, h } = stored('left'); return [Math.round(w), Math.round(h)]; };
    await clickOn(page, query('#wb-left'));
    const corner = query('.wb-handle[data-handle="se"]');
    assert.ok(await page.waitFor(corner, 4000));
    const from = await centerOf(corner);
    const nudged = [from[0] + 2, from[1] + 2];
    await page.dragMouse(from, nudged);
    await frame();
    assert.deepEqual(size(), [100, 60], 'a press that only trembles changes nothing');
    const to = [from[0] + 60, from[1] + 30];
    await mouse('mouseMoved', from, 0);
    await mouse('mousePressed', from, 1);
    await pull(from, to, mac ? 4 : 2);
    await page.press('l', { ...mod, shift: true });
    assert.ok(await page.waitFor(`window === top && !${corner}`, 3000), 'a locked shape has no handles');
    await mouse('mouseReleased', to, 0);
    assert.ok(await until(() => stored('left').locked === true && size()[0] > 150), `saved: ${size()}`);
    const kept = size();
    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: to[0] + 40, y: to[1] + 40, deltaX: 0, deltaY: 120 });
    await mouse('mouseMoved', [to[0] + 90, to[1] + 70], 0);
    await frame();
    assert.deepEqual(size(), kept, 'neither the view nor the pointer sizes it any more');
    await page.press('l', { ...mod, shift: true });
    assert.ok(await until(() => !stored('left').locked));
    await page.press('z', mod);
    await page.press('z', mod);
    await page.press('z', mod);
    assert.ok(await until(() => size()[0] === 100), `undone: ${size()}`);
    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: to[0] + 40, y: to[1] + 40, deltaX: 0, deltaY: -120 });
    await nothingPicked();
  });

  it('locks a shape\u2019s ratio from its size fields, for typed sizes and for a corner', async () => {
    await clickOn(page, query('#wb-kept'));
    assert.ok(await page.waitFor(query('.wb-handle[data-handle="se"]'), 4000));
    for (const type of ['rawKeyDown', 'keyUp']) await page.cdp('Input.dispatchKeyEvent', { type, key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 });
    const row = `[...document.querySelectorAll('[role^="menuitem"]')].find(item => item.textContent.startsWith('Resize and rotate'))`;
    assert.ok(await page.waitFor(row, 4000));
    await clickOn(page, row);
    const width = query('[data-wb-size-fields] input[aria-label="Width"]');
    const lock = query('[data-wb-size-fields] [role="switch"][aria-label="Lock ratio"]');
    assert.ok(await page.waitFor(`${width} && ${lock}?.getAttribute('aria-checked') === 'false'`, 4000));
    await clickOn(page, lock);
    assert.ok(await page.waitFor(`${lock}.getAttribute('aria-checked') === 'true'`, 3000));
    assert.ok(await until(() => stored('kept').keepRatio === true));
    await page.evaluate(`${width}.focus(); ${width}.select(); 1`);
    await page.type('200');
    await page.press('Enter');
    assert.ok(await until(() => stored('kept').w === 200 && stored('kept').h === 120), `the height goes along: ${stored('kept').w} by ${stored('kept').h}`);

    const corner = query('.wb-handle[data-handle="se"]');
    assert.ok(await page.waitFor(corner, 4000));
    const from = await centerOf(corner);
    await page.dragMouse(from, [from[0] + 60, from[1]]);
    assert.ok(await until(() => stored('kept').w > 205 && Math.abs(stored('kept').w / stored('kept').h - 100 / 60) < 0.05), `a corner keeps it too: ${stored('kept').w} by ${stored('kept').h}`);
    await nothingPicked();
  });

  it('keeps the width a column was dragged to when its controls go, as one step to undo', async () => {
    await clickOn(page, query('#wb-grid [data-wb-row="two"][data-wb-col="a"]'));
    const edge = query('#wb-grid .wb-table-edge');
    assert.ok(await page.waitFor(edge, 4000));
    const from = await centerOf(edge);
    await mouse('mouseMoved', from, 0);
    await mouse('mousePressed', from, 1);
    await pull(from, [from[0] + 60, from[1]]);
    await page.press('Escape');
    assert.ok(await page.waitFor(`window === top && !${edge}`, 3000), 'the controls are gone');
    await mouse('mouseReleased', [from[0] + 60, from[1]], 0);
    assert.ok(await until(() => stored('grid').cols.a.w > 130), `the width stays: ${stored('grid').cols.a.w}`);
    await page.press('z', mod);
    assert.ok(await until(() => stored('grid').cols.a.w === 120), `one undo takes it back: ${stored('grid').cols.a.w}`);
  });

  it('does not let a pinch behind a menu or a dialog enlarge the page', async () => {
    await clickOn(page, query('[data-wb-pages-button]'));
    const rowMenu = query('[data-wb-page-row="p2"] [data-wb-page-menu]');
    assert.ok(await page.waitFor(rowMenu, 3000));
    await page.evaluate(`${rowMenu}.click(); 1`);
    const remove = `[...document.querySelectorAll('[role^="menuitem"]')].find(item => item.textContent.trim() === 'Delete page')`;
    assert.ok(await page.waitFor(remove, 3000));
    assert.equal(await page.evaluate(`getComputedStyle(${query('[data-base-ui-inert][role="presentation"]')}).touchAction`), 'pan-x pan-y', 'nor behind a menu');
    await clickOn(page, remove);
    const dialog = query('[data-base-ui-portal] > [data-modal-dialog]');
    assert.ok(await page.waitFor(dialog, 3000));
    assert.deepEqual(await page.evaluate(`[...new Set([...${dialog}.parentElement.children].filter(node => node !== ${dialog}).map(node => getComputedStyle(node).touchAction))]`), ['pan-x pan-y']);
    assert.equal(await page.evaluate(`getComputedStyle(${dialog}).touchAction`), 'auto');
    await page.press('Escape');
    assert.deepEqual(page.problems, []);
  });
});

describe('whiteboard text: clearing formatting, the font size panel and numbered lists', { skip: skipFor('whiteboard') || browserOff || !findChrome(), timeout: 120000 }, () => {
  const note = { type: 'note', y: 0, w: 220, h: 180, color: 'yellow', tilt: 0 };
  const items = {
    typed: { ...note, x: 0, text: 'some **bold** and `code` in ~~old~~ words' },
    whole: { ...note, x: 240, text: '**whole** ~~note~~' },
    sized: { ...note, x: 480, text: 'sized words' },
    picked: { ...note, x: 0, y: 220, text: 'picked words' },
    listed: { ...note, x: 240, y: 220, text: '1. One\n2. Two\nThree' },
  };
  const editor = `document.activeElement?.closest('.wb-edit')`;
  const sizeButton = query('[data-wb-bar="selection"] button[aria-label^="Text style: "]');
  const pixels = `${sizeButton}?.querySelector('[data-text-size-number]')`;
  const fontSizes = query('[role="dialog"][aria-label="Font size"]');
  const styles = query('[role="dialog"][aria-label="Text size"]');
  const menuItem = name => `[...document.querySelectorAll('[role^="menuitem"]')].find(el => el.textContent.trim() === ${JSON.stringify(name)})`;
  let browser, run, board, page;
  const saved = id => JSON.parse(fs.readFileSync(path.join(board, 'db/elements', id + '.json'), 'utf8'));

  before(async () => {
    const { dir } = install(typePath('whiteboard'));
    run = cli(dir, { HOME: tmpDir('wb-text-home'), OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('wb-text-state') });
    board = tmpDir('wb-text');
    fs.mkdirSync(path.join(board, 'db/elements'), { recursive: true });
    fs.mkdirSync(path.join(board, 'db/board'), { recursive: true });
    for (const [id, item] of Object.entries(items)) fs.writeFileSync(path.join(board, 'db/elements', id + '.json'), JSON.stringify(item));
    fs.writeFileSync(path.join(board, 'db/board/meta.json'), JSON.stringify({ v: 1, title: 'Text', order: Object.keys(items) }));
    const { url } = await run.json(['open', board, '--type', 'whiteboard', '--json']);
    const entry = new URL(url);
    entry.searchParams.set('open_artifacts_bench', '1');
    browser = await launch({ width: 1200, height: 800 });
    page = await browser.load(entry.href, { ready: boardShown(query('#wb-listed')) });
  });
  after(async () => {
    await page?.close();
    await browser?.close();
    if (board) await run.run(['stop', board]);
    removeTmp();
  });

  const select = async id => {
    await clickOn(page, query('#wb-' + id));
    assert.ok(await page.waitFor(`${sizeButton} && document.activeElement?.classList.contains('wb-surface')`, 5000), `${id} is selected`);
  };
  const startTyping = async id => {
    await select(id);
    await page.press('Enter');
    assert.ok(await page.waitFor(`!!${editor}`, 5000), `${id} opens for typing`);
  };
  const leave = async () => {
    await page.press('Escape');
    await page.press('Escape');
    assert.ok(await page.waitFor(`window === top && !${query('[data-wb-bar="selection"]')}`, 5000), 'nothing stays selected');
  };

  it('clears the formatting of the words selected while typing, and keeps them selected', async () => {
    await startTyping('typed');
    await page.press('a', { ...mod, commands: ['selectAll'] });
    await clickOn(page, query('[data-wb-lines="text-lines-menu"]'));
    assert.ok(await page.waitFor(menuItem('Clear formatting'), 5000));
    await clickOn(page, menuItem('Clear formatting'));
    assert.ok(await page.waitFor(`window === top && !!${editor} && !${editor}.querySelector('b, strong, s, strike')`, 5000));
    assert.equal(await page.evaluate('document.getSelection().toString()'), 'some bold and code in old words');
    await leave();
    assert.ok(await until(() => saved('typed').text === 'some bold and `code` in old words'), saved('typed').text);
  });

  it('clears the formatting of a selected note without opening it, in one undo step', async () => {
    await select('whole');
    await clickOn(page, query('[data-wb-lines="whole-lines-menu"]'));
    assert.ok(await page.waitFor(menuItem('Clear formatting'), 5000));
    await clickOn(page, menuItem('Clear formatting'));
    assert.ok(await until(() => saved('whole').text === 'whole note'), saved('whole').text);
    assert.equal(await page.evaluate(`!!${editor}`), false);
    await page.press('z', mod);
    assert.ok(await until(() => saved('whole').text === '**whole** ~~note~~'), saved('whole').text);
    await leave();
  });

  it('opens the font sizes from the pixels, and gives the typed text its selection back on Return', async () => {
    await startTyping('sized');
    await page.press('a', { ...mod, commands: ['selectAll'] });
    await clickOn(page, pixels);
    assert.ok(await page.waitFor(`${fontSizes}?.querySelector('input') === document.activeElement`, 5000), 'the field has the focus');
    await page.press('a', { ...mod, commands: ['selectAll'] });
    await page.type('37');
    await page.press('Enter');
    assert.ok(await until(() => saved('sized').size === 37), String(saved('sized').size));
    assert.ok(await page.waitFor(`window === top && !${fontSizes} && !!${editor}`, 5000), 'back in the text');
    assert.equal(await page.evaluate('document.getSelection().toString()'), 'sized words');
    await leave();
    assert.equal(saved('sized').text, 'sized words', 'Return typed nothing');
  });

  it('picks a common size, and opens the whole style panel from the keyboard and the rest of the button', async () => {
    await select('picked');
    await clickOn(page, pixels);
    const size = n => `[...${fontSizes}?.querySelectorAll('[aria-label="Common sizes"] button') ?? []].find(el => el.textContent.trim() === '${n}')`;
    assert.ok(await page.waitFor(size(40), 5000));
    await page.evaluate(`${size(40)}.scrollIntoView({ block: 'center' })`);
    await clickOn(page, size(40));
    assert.ok(await until(() => saved('picked').size === 40), String(saved('picked').size));
    assert.ok(await page.waitFor(`window === top && !${fontSizes}`, 5000));
    await clickInside(page, sizeButton, `${pixels}.previousElementSibling`);
    assert.ok(await page.waitFor(`!!${styles} && !${fontSizes}`, 5000), 'the style name opens the style panel');
    await page.press('Escape');
    assert.ok(await page.waitFor(`window === top && !${styles}`, 5000));
    await page.evaluate(`${sizeButton}.focus()`);
    await page.press('Enter');
    assert.ok(await page.waitFor(`!!${styles} && !${fontSizes}`, 5000), 'so does Return');
    await page.press('Escape');
    assert.ok(await page.waitFor(`window === top && !${styles}`, 5000));
    await leave();
  });

  it('starts a list at the number typed when it does not carry on the list above', async () => {
    await startTyping('listed');
    await page.evaluate(`(() => {
      const words = document.createTreeWalker(${editor}, NodeFilter.SHOW_TEXT);
      while (words.nextNode()) if (words.currentNode.data === 'Three') return document.getSelection().collapse(words.currentNode, 0);
    })()`);
    await page.type('5. ');
    await leave();
    assert.ok(await until(() => saved('listed').text === '1. One\n2. Two\n5. Three'), saved('listed').text);
  });
});

describe('whiteboard cards that show a page', { skip: skipFor('whiteboard') || browserOff || !findChrome(), timeout: 180000 }, () => {
  const env = {
    OPEN_ARTIFACTS_HOME: tmpDir('wb-cards-host'), OPEN_ARTIFACTS_USER_TYPES: tmpDir('wb-cards-types'),
    OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('wb-cards-servers'), OPEN_ARTIFACTS_BROWSER: 'none',
  };
  const held = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const pageOf = body => `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${body}</body></html>`;
  const readsNotes = `<p id="seen">nothing</p><script>
const link = new MessageChannel();
link.port1.onmessage = ({ data }) => {
  if ('copy' in data) document.getElementById('seen').textContent = data.copy === null ? 'nothing' : JSON.parse(data.copy).items.length + ' items';
};
parent.postMessage({ boardEmbed: 'port', want: true }, '*', [link.port2]);
</script>`;
  let daemon, browser;

  before(async () => {
    Object.assign(process.env, env);
    const { startDaemon } = await import('../packages/daemon/src/daemon.ts');
    daemon = await startDaemon({ port: 0, idleMs: 0, quiet: true, browse: null, builtinTypesDir: path.dirname(typePath('whiteboard')) });
    browser = await launch({ width: 1300, height: 900 });
  });
  after(async () => {
    await browser?.close();
    await daemon?.close();
    for (const [key, value] of Object.entries(held)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const caller = { harness: 'e2e', session: 'board-cards', workspace: tmpDir('wb-cards-client') };
  async function publish(type, title, more = {}) {
    const made = await daemon.tools.call('Artifact', { action: 'publish', type_url: 'open-artifacts://type/' + type, title, open: 'never', ...more }, caller);
    assert.equal(made.error, undefined, JSON.stringify(made.error));
    return daemon.store.require(made.url);
  }

  /** A board with one card that shows the page `body`, open in a tab. */
  async function openCard(t, body, { preview = {}, capabilities, sharing } = {}) {
    const shown = await publish('page', 'Tally', capabilities ? { capabilities } : {});
    fs.writeFileSync(path.join(shown.root, 'index.html'), pageOf(body));
    const board = await publish('whiteboard', 'Plans');
    const write = (key, value) => {
      const file = path.join(board.root, 'db', key + '.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    write('board/meta', { v: 1, title: 'Plans', order: ['tally', 'idea'] });
    write('elements/tally', { type: 'link', x: 0, y: 0, title: 'Tally', href: 'open-artifacts://artifact/' + shown.id, preview: { w: 560, h: 360, ...preview } });
    write('elements/idea', { type: 'note', x: 900, y: 0, w: 160, h: 160, color: 'yellow', text: 'Idea' });
    if (sharing) fs.writeFileSync(path.join(board.root, '.sharing.json'), JSON.stringify(sharing), { mode: 0o600 });
    const p = await browser.load(`${daemon.origin}/a/${board.id}`, { ready: query('#wb-tally iframe'), settle: 300 });
    t.after(() => p.close());
    const every = async expression => (await p.evaluateAll(expression)).filter(value => value !== null && value !== undefined && value !== false);
    const check = async (condition, message) => assert.ok(await until(async () => (await every(condition)).some(Boolean), 15000), message);
    /** The middle of an element of the board, in the tab. */
    const middle = async selector => {
      await check(`!!${query(selector)}`, selector);
      const [spot] = await every(`(() => { const r = ${query(selector)}?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`);
      const [left, top] = await p.evaluate(`(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.left, r.top]; })()`);
      return [spot[0] + left, spot[1] + top];
    };
    const click = async selector => p.click(...await middle(selector));
    const saved = () => JSON.parse(fs.readFileSync(path.join(board.root, 'db/elements/tally.json'))).preview;
    return { p, page: shown, every, check, middle, click, saved };
  }

  it('shows a page at its own size, and keeps what is pressed in it', async t => {
    const vote = `<button id="vote" type="button" style="position:absolute;left:0;top:0;width:100%;height:100%">Vote <span id="votes">?</span></button><script type="module">
const db = await window.openArtifacts.use('db');
const votes = db.collection('votes');
votes.onSnapshot(({ docs }) => { document.getElementById('votes').textContent = String(docs.length); });
document.getElementById('vote').onclick = () => votes.add({ at: 1 }).catch(error => { document.getElementById('votes').textContent = error.message; });
</script>`;
    const { p, page, every, check, middle, click } = await openCard(t, vote, { capabilities: { db: true } });
    await check(`document.getElementById('votes')?.textContent === '0'`, 'the page is ready');
    const [frame] = await every(`(() => { const f = ${query('#wb-tally iframe')}; return f ? [f.offsetWidth, getComputedStyle(f).transform] : null; })()`);
    assert.deepEqual(frame, [560, 'none'], 'not scaled');
    await click('[data-wb-enter-page]');
    await check(`${query('#wb-tally .wb-linked-preview')}?.hasAttribute('data-entered')`, 'entered');
    await p.click(...await middle('#wb-tally iframe'));
    await check(`document.getElementById('votes')?.textContent === '1'`, 'the vote is counted');
    const votes = path.join(page.root, 'db/votes');
    assert.ok(await until(() => fs.existsSync(votes) && fs.readdirSync(votes).length === 1), 'and saved with the page');
  });

  it('goes into a page with Return and back to its card with Escape', async t => {
    const { p, every, check, click } = await openCard(t, '<button id="inside" type="button">Inside</button>');
    const focused = `!!${query('[data-wb-bar="selection"]')} && document.activeElement?.classList.contains('wb-surface')`;
    const entered = `${query('#wb-tally .wb-linked-preview')}?.hasAttribute('data-entered')`;
    await click('#wb-tally .al-title');
    await check(focused, 'the card has the keyboard');
    await p.press('Enter');
    await check(entered, 'Return goes in');
    await check(`document.activeElement === ${query('#wb-tally iframe')}`, 'with the keyboard');
    await p.press('Tab');
    await check(`document.activeElement?.id === 'inside'`, 'Tab moves in the page');
    await p.press('Escape');
    await check(`!!${query('#wb-tally')} && !${entered}`, 'Escape comes out');
    await check(focused, 'back on the card');
    assert.equal((await every(`${query('#wb-tally iframe')}?.inert`)).length, 1, 'the page is out of reach again');
  });

  it('goes to the question over a page that asks to be connected', async t => {
    const { p, check, click, saved } = await openCard(t, readsNotes);
    await check(`!!${query('[data-wb-connect]')}`, 'it asks');
    await click('#wb-tally .al-title');
    await p.press('Enter');
    await check(`document.activeElement?.hasAttribute('data-wb-connect-not-now')`, 'Return goes to the question');
    await p.press('Tab');
    await check(`document.activeElement?.hasAttribute('data-wb-connect')`, 'and Tab to its other answer');
    await p.press('Enter');
    assert.ok(await until(() => saved()?.page === true), 'connected');
    await check(`document.getElementById('seen')?.textContent === '2 items'`, 'the page reads the board');
    await check(`${query('[data-wb-connected]')}?.textContent === 'Connected to this board'`, 'and the card says so');
  });

  it('keeps a connected page apart from a board that has content from people outside', async t => {
    const off = n => ({ token: `e2e-unused-link-token-000${n}`, on: false });
    const { check, click, every } = await openCard(t, readsNotes, {
      preview: { page: true },
      sharing: { lan: false, links: { editor: off(1), commenter: off(2), viewer: off(3) }, guests: [], guestsWrote: true },
    });
    await check(`${query('[data-wb-connected="apart"]')}?.textContent === 'Can\u2019t connect here'`, 'the card says it cannot connect');
    await check(`document.getElementById('seen')?.textContent === 'nothing'`, 'the page reads nothing');
    await click('[data-wb-connected-why]');
    await check(`[...document.querySelectorAll('[role=dialog]')].some(el => el.textContent.includes('open to people from outside'))`, 'and why');
    await click('#wb-tally .al-title');
    await check(`!!${query('[data-wb-card-switch]')}`, 'its bar is shown');
    assert.deepEqual(await every(`!!${query('[data-wb-card-connect]')}`), [], 'with no Connect to board');
  });

  it('shows another board in a card, whose own cards stay cards', async t => {
    const [plans, week] = [await publish('whiteboard', 'Plans'), await publish('whiteboard', 'Week')];
    const fill = (board, id, other, note) => {
      for (const [key, value] of Object.entries({
        'board/meta': { v: 1, title: board === plans ? 'Plans' : 'Week', order: [id, note] },
        ['elements/' + id]: { type: 'link', x: 0, y: 0, title: 'The other', href: 'open-artifacts://artifact/' + other.id, preview: { w: 760, h: 520 } },
        ['elements/' + note]: { type: 'note', x: 820, y: 0, w: 220, h: 160, color: 'yellow', text: note },
      })) {
        const file = path.join(board.root, 'db', key + '.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(value));
      }
    };
    fill(plans, 'week', week, 'launch');
    fill(week, 'plans', plans, 'monday');
    const p = await browser.load(`${daemon.origin}/a/${plans.id}`, { ready: query('#wb-week iframe'), settle: 300 });
    t.after(() => p.close());
    const every = async expression => (await p.evaluateAll(expression)).filter(value => value !== null && value !== undefined && value !== false);
    const check = async (condition, message) => assert.ok(await until(async () => (await every(condition)).some(Boolean), 15000), message);
    const click = async selector => {
      await check(`!!${query(selector)}`, selector);
      const [spot] = await every(`(() => { const r = ${query(selector)}?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`);
      const [left, top] = await p.evaluate(`(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.left, r.top]; })()`);
      await p.click(spot[0] + left, spot[1] + top);
    };
    const inner = `!!${query('#wb-monday')} && !!${query('#wb-plans')}`;
    await check(`${inner} && !!${query('.wb-inline')}`, 'the other board shows as its small view');
    assert.deepEqual(await every(`!!${query('#wb-plans iframe')}`), [], 'the card back to this board stays a card');
    await click('#wb-week .al-title');
    await click('[data-wb-card-edit]');
    await check(`${inner} && !${query('.wb-inline')} && !!${query('.wb-foot')}`, 'its whole editor once edits are allowed');
    assert.deepEqual(await every(`!!${query('#wb-plans iframe')}`), [], 'and still no board in a board in a board');
    assert.equal((await every(`!!${query('#wb-launch')}`)).length, 1, 'this board is shown once');
  });
});

describe('whiteboard drawings: a new look over the old one, thumbnails and cropping', { skip: skipFor('whiteboard') || browserOff || !findChrome(), timeout: 180000 }, () => {
  const hill = color => 'data:image/svg+xml;base64,' + Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120" stroke="currentColor" fill="none" stroke-width="2.5">' +
    `<g id="sky"><rect width="200" height="60" fill="#bfdbfe"/></g><g id="hill"><path d="M0 120 Q100 30 200 120Z" fill="${color}"/></g></svg>`).toString('base64');
  const drawing = { type: 'image', w: 300, h: 180, by: 'agent', alt: 'A hill', src: hill('#16a34a') };
  const items = {
    painted: { ...drawing, x: 0, y: 0, style: 'watercolor' },
    plain: { ...drawing, x: 360, y: 0, style: 'plain' },
    unreadable: { ...drawing, x: 0, y: 240, style: 'plain', src: 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><unheard-of/></svg>').toString('base64') },
  };
  let browser, run, board, page, stored;

  before(async () => {
    const { dir } = install(typePath('whiteboard'));
    run = cli(dir, { HOME: tmpDir('wb-drawings-home'), OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('wb-drawings-state') });
    board = tmpDir('wb-drawings');
    const put = (key, value) => {
      const file = path.join(board, 'db', key + '.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    put('board/meta', { v: 1, title: 'Drawings', order: Object.keys(items) });
    for (const [id, item] of Object.entries(items)) put('elements/' + id, item);
    stored = id => JSON.parse(fs.readFileSync(path.join(board, 'db/elements', id + '.json'), 'utf8'));
    browser = await launch({ width: 1200, height: 800 });
    const { url } = await run.json(['open', board, '--type', 'whiteboard', '--json']);
    const entry = new URL(url);
    entry.searchParams.set('open_artifacts_bench', '1');
    page = await browser.load(entry.href, { ready: boardShown(query('#wb-painted')) });
  });
  after(async () => {
    await page?.close();
    await browser?.close();
    await run?.run(['stop', board]);
    removeTmp();
  });

  const pictures = id => `[...document.querySelectorAll('#wb-${id} .wb-image-clip > img')]`;
  const isPainted = id => `${pictures(id)}.length === 1 && ${pictures(id)}[0].naturalWidth > 0 && ${pictures(id)}[0].src.startsWith('blob:')`;
  /** Notes what the clip of a drawing shows from now on: the source of its picture and what each `<img>` does in a wipe. */
  const follow = id => page.evaluate(`(() => {
    const clip = document.querySelector('#wb-${id} .wb-image-clip');
    window.__shown = [];
    window.__watch?.disconnect();
    window.__watch = new MutationObserver(() => window.__shown.push([...clip.querySelectorAll(':scope > img')].map(img => [img.src.slice(0, 5), img.dataset.wbWipe ?? ''])));
    window.__watch.observe(clip, { subtree: true, childList: true, attributes: true });
    return true;
  })()`);
  const shown = () => page.evaluate('window.__shown');
  const wiped = steps => steps.some(step => step.length === 2 && step[0][1] === 'in' && step[1][1] === 'out');
  const change = (id, data) => run.json(['write-db', board, JSON.stringify([{ op: 'set', path: 'elements/' + id, data }])]);
  const motion = value => page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  const pickStyle = async (id, from, to) => {
    await clickOn(page, query('#wb-' + id));
    const button = query(`button[aria-label="Style: ${from}"]`);
    assert.ok(await page.waitFor(button, 4000), `${id} is in ${from}`);
    await clickOn(page, button);
    const cell = query(`[data-wb-style="${to}"]`);
    assert.ok(await page.waitFor(cell, 4000));
    await clickOn(page, cell);
    assert.ok(await until(() => stored(id).style === to), `${to} is saved`);
  };
  /** Escape first gives the keyboard back to the board from a bar, a menu or the crop frame, then lets go of the item. */
  const nothingPicked = async () => {
    const picked = () => page.evaluate(`!!${query('.wb-handle, .wb-crop-ghost, [data-wb-bar="selection"]')}`);
    for (let n = 0; n < 3 && await picked(); n++) {
      await page.press('Escape');
      await new Promise(done => setTimeout(done, 200));
    }
    assert.equal(await picked(), false, 'nothing stays selected');
  };

  it('keeps the painting of a drawing whose shapes change until the next one is ready', async () => {
    assert.ok(await page.waitFor(isPainted('painted'), 20000), 'painted');
    const before = await page.evaluate(`${pictures('painted')}[0].src`);
    await follow('painted');
    await change('painted', { ...items.painted, src: hill('#dc2626') });
    assert.ok(await page.waitFor(`${isPainted('painted')} && ${pictures('painted')}[0].src !== ${JSON.stringify(before)}`, 20000), 'the new shapes are painted');
    const steps = await shown();
    assert.ok(steps.length > 0 && steps.every(step => step[0][0] === 'blob:'), `never the plain drawing in between: ${JSON.stringify(steps)}`);
    assert.ok(!wiped(steps), 'and no wipe in the same style');
  });

  it('wipes to another style over the old picture, and not when motion is reduced', async () => {
    await follow('plain');
    await pickStyle('plain', 'Plain', 'watercolor');
    assert.ok(await page.waitFor(`window.__shown.some(step => step.length === 2) && ${isPainted('plain')}`, 20000), 'one picture is left at the end');
    const steps = await shown();
    assert.ok(wiped(steps), `the new picture is wiped in over the old one: ${JSON.stringify(steps)}`);
    assert.equal(await page.evaluate(`${query('#wb-plain [data-wb-wipe]')} === null`), true);
    await nothingPicked();

    await motion('reduce');
    await page.evaluate(`document.addEventListener('animationstart', event => { if (event.target.dataset?.wbWipe) window.__easing = getComputedStyle(event.target).animationTimingFunction; }, true); 1`);
    await pickStyle('plain', 'Watercolor', 'plain');
    assert.ok(await page.waitFor(`${pictures('plain')}.length === 1 && ${pictures('plain')}[0].src.startsWith('data:')`, 20000));
    assert.match(await page.evaluate(`window.__easing ?? 'steps(1, start)'`), /^step/, 'the new picture is there at once');
    await motion('no-preference');
    await nothingPicked();
  });

  it('shows each layer as its place in the painting, 20 pixels wide', async () => {
    assert.ok(await page.waitFor(isPainted('painted'), 20000));
    await clickOn(page, query('#wb-painted'));
    const layers = query('[data-wb-layers]');
    assert.ok(await page.waitFor(layers, 4000));
    await clickOn(page, layers);
    const thumbs = `[...document.querySelectorAll('[role^="menuitem"] img')]`;
    // Wait past the menu's opening scale animation before measuring the rendered thumbnail width.
    assert.ok(
      await page.waitFor(`${thumbs}.length === 2 && ${thumbs}.every(img => img.parentElement.parentElement.getBoundingClientRect().width === 20)`, 4000),
      'one for the sky, one for the hill, 20 pixels wide',
    );
    const painting = await page.evaluate(`${pictures('painted')}[0].src`);
    assert.deepEqual(await page.evaluate(`${thumbs}.map(img => [img.src, img.parentElement.parentElement.getBoundingClientRect().width])`), [[painting, 20], [painting, 20]]);
    await page.press('Escape');
    await nothingPicked();
  });

  it('refuses to crop a drawing it cannot read, and follows the drawing\u2019s colors while cropping', async () => {
    await clickOn(page, query('#wb-unreadable'));
    const crop = query('button[aria-label="Crop"]');
    assert.ok(await page.waitFor(`${crop}?.matches(':disabled, [aria-disabled="true"]')`, 4000), 'there is nothing to crop in a grey box');
    await nothingPicked();

    await clickOn(page, query('#wb-plain'));
    assert.ok(await page.waitFor(`${crop} && !${crop}.disabled`, 4000));
    await clickOn(page, crop);
    const ghost = query('.wb-crop-ghost img');
    const same = `${ghost}?.src === ${pictures('plain')}[0].src`;
    assert.ok(await page.waitFor(same, 4000));
    const light = await page.evaluate(`${ghost}.src`);
    const scheme = value => page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
    await scheme('dark');
    assert.ok(await page.waitFor(`${same} && ${ghost}.src !== ${JSON.stringify(light)}`, 5000), 'the picture under the crop frame is the one on the board');
    await scheme('light');
    await nothingPicked();
    assert.deepEqual(page.problems, []);
  });
});

describe('whiteboard find bar over menus and dialogs, and the typing bar on Android', { skip: skipFor('whiteboard') || browserOff || !findChrome(), timeout: 180000 }, () => {
  const note = { type: 'note', w: 220, h: 160, color: 'yellow', tilt: 0 };
  const items = {
    one: { ...note, x: 0, y: 0, text: 'Red plum' },
    two: { ...note, x: 260, y: 0, text: 'Plum and plum' },
    shut: { ...note, x: 520, y: 0, text: 'Plum tree', locked: true },
    low: { type: 'text', x: 0, y: 420, w: 300, text: 'Words to pick' },
  };
  let browser, run, board, href, stored;

  before(async () => {
    const { dir } = install(typePath('whiteboard'));
    run = cli(dir, { HOME: tmpDir('wb-find-home'), OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('wb-find-state') });
    board = tmpDir('wb-find');
    const put = (key, value) => {
      const file = path.join(board, 'db', key + '.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    put('board/meta', { v: 1, title: 'Find', order: Object.keys(items) });
    for (const [id, item] of Object.entries(items)) put('elements/' + id, item);
    stored = id => JSON.parse(fs.readFileSync(path.join(board, 'db/elements', id + '.json'), 'utf8'));
    browser = await launch({ width: 1200, height: 800 });
    const { url } = await run.json(['open', board, '--type', 'whiteboard', '--json']);
    const entry = new URL(url);
    entry.searchParams.set('open_artifacts_bench', '1');
    href = entry.href;
  });
  after(async () => {
    await browser?.close();
    await run?.run(['stop', board]);
    removeTmp();
  });

  const field = query('.wb-find-bar input');
  const inField = `${field} && document.activeElement === ${field}`;
  const replaceField = query('.wb-find-bar [aria-label="Replace with"]');
  const inBar = name => `[...document.querySelectorAll('.wb-find-bar button')].find(el => el.textContent.trim() === ${JSON.stringify(name)})`;
  const undoReplace = `[...document.querySelectorAll('[data-toast] button')].find(el => el.textContent.trim() === 'Undo')`;
  const said = `[...document.querySelectorAll('[data-toast]')].map(el => el.innerText).join(' ')`;
  const load = (t, options = {}) => browser.load(href, { ready: boardShown(query('#wb-one')), ...options }).then(page => (t.after(() => page.close()), page));

  it('closes an open menu first, and stays shut under a dialog', async t => {
    const page = await load(t);
    await clickOn(page, query('button[aria-label^="Zoom "]'));
    assert.ok(await page.waitFor(`${query('[role="menu"][data-open]')}?.contains(document.activeElement)`, 4000), 'the zoom menu is open with the focus in it');
    await page.press('f', mod);
    assert.ok(await page.waitFor(inField, 4000), 'the field has the keyboard');
    await page.evaluate('new Promise(done => setTimeout(done, 400))');
    assert.ok(await page.evaluate(`!${query('[role="menu"]')} && ${inField}`), 'the menu is gone and did not take the keyboard back');
    await page.press('Escape');
    assert.ok(await page.waitFor(`window === top && !${field}`, 3000));

    await page.press('/', mod);
    assert.ok(await page.waitFor(query('[data-modal-dialog][data-open]'), 4000), 'the shortcuts are up');
    await page.press('f', mod);
    await page.evaluate('new Promise(done => setTimeout(done, 700))');
    assert.ok(await page.evaluate(`!${field} && !!${query('[data-modal-dialog][data-open]')}`), 'the dialog keeps the bar shut');
    await page.press('Escape');
    assert.ok(await page.waitFor(`window === top && !${query('[data-modal-dialog]')}`, 3000));
    assert.deepEqual(page.problems, []);
  });

  it('opens on a step key with nothing selected', async t => {
    const page = await load(t);
    await page.press('g', mod);
    assert.ok(await page.waitFor(inField, 4000));
    assert.deepEqual(page.problems, []);
  });

  it('says what "Replace all" did, with Undo until the board changes, and nothing for one match', async t => {
    const page = await load(t);
    await page.press('h', mac ? { meta: true, shift: true } : mod);
    assert.ok(await page.waitFor(inField, 4000));
    await page.type('plum');
    await clickOn(page, replaceField);
    await page.type('fig');
    assert.ok(await page.waitFor(`${inBar('Replace')}?.disabled === false`, 4500));
    await clickOn(page, inBar('Replace'));
    assert.ok(await until(() => stored('one').text === 'Red fig'));
    assert.equal(await page.evaluate(said), '');

    assert.ok(await page.waitFor(`${inBar('Replace all')}?.disabled === false`, 4500));
    await clickOn(page, inBar('Replace all'));
    assert.ok(await page.waitFor(undoReplace, 4000));
    const words = await page.evaluate(said);
    assert.ok(words.includes('Replaced 2 matches. 1 match can\u2019t be changed here.'), words);
    assert.ok(await until(() => !/plum/i.test(stored('two').text)));
    await clickOn(page, undoReplace);
    assert.ok(await until(() => stored('two').text === 'Plum and plum'));
    assert.ok(await page.waitFor(`window === top && !${undoReplace} && document.activeElement === ${replaceField}`, 4000), 'the keyboard is back in the bar');

    assert.ok(await page.waitFor(`${inBar('Replace all')}?.disabled === false`, 4500));
    await clickOn(page, inBar('Replace all'));
    assert.ok(await page.waitFor(undoReplace, 4000));
    await page.press('Escape');
    await page.press('z', mod);
    assert.ok(await until(() => stored('two').text === 'Plum and plum'));
    assert.ok(await page.waitFor(`window === top && !${undoReplace}`, 4000), 'the offer goes once the board is something else');
    assert.deepEqual(page.problems, []);
  });

  it('leaves room over selected words for the menu Android puts there', async t => {
    const page = await load(t, { userAgent: ANDROID });
    await page.cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await clickOn(page, query('#wb-low'));
    const bar = query('[data-wb-bar="selection"]');
    assert.ok(await page.waitFor(bar, 4000));
    await page.press('Enter');
    const editor = query('#wb-low .wb-edit');
    assert.ok(await page.waitFor(`document.activeElement === ${editor}`, 4000));
    await page.evaluate('getSelection().collapseToEnd()');
    const top = `${bar}.getBoundingClientRect().top`;
    const before = await page.evaluate(top);
    await page.evaluate(`getSelection().selectAllChildren(${editor})`);
    const clear = `(b => { const w = getSelection().getRangeAt(0).getBoundingClientRect(); return b.bottom <= w.top - 64 || b.top >= w.bottom + 28; })(${bar}.getBoundingClientRect())`;
    assert.ok(await page.waitFor(clear, 3000), 'the bar is clear of the words');
    await clickOn(page, `${bar}.querySelector('[aria-haspopup]')`);
    assert.ok(await page.waitFor('[...document.querySelectorAll("[aria-haspopup][aria-expanded=true]")].length > 0', 3000));
    await page.evaluate('new Promise(done => setTimeout(done, 300))');
    assert.equal(await page.evaluate('getSelection().toString().trim()'), 'Words to pick');
    await page.press('Escape');
    await page.evaluate(`${editor}.focus(); getSelection().collapse(${editor}, 0)`);
    assert.ok(await page.waitFor(`Math.abs(${top} - ${before}) < 1`, 3000), 'and goes back with nothing selected');
    assert.deepEqual(page.problems, []);
  });
});

describe('whiteboard places brought into view: what the agent shows, and a comment picked from the list', { skip: skipFor('whiteboard') || browserOff || !findChrome(), timeout: 120000 }, () => {
  const note = { type: 'note', w: 220, h: 160, color: 'yellow', tilt: 0 };
  const items = {
    near: { ...note, x: 0, y: 0, text: 'Kick-off' },
    far: { ...note, x: 4200, y: 3000, text: 'Call the printer' },
    later: { ...note, x: 0, y: 0, text: 'Print run', page: 'p2' },
  };
  const env = {
    OPEN_ARTIFACTS_HOME: tmpDir('wb-places-host'), OPEN_ARTIFACTS_USER_TYPES: tmpDir('wb-places-types'),
    OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('wb-places-servers'), OPEN_ARTIFACTS_BROWSER: 'none',
  };
  const held = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  let browser, daemon, run;

  before(async () => {
    const { dir } = install(typePath('whiteboard'));
    run = cli(dir, { HOME: tmpDir('wb-places-home'), OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('wb-places-state') });
    Object.assign(process.env, env);
    const { startDaemon } = await import('../packages/daemon/src/daemon.ts');
    daemon = await startDaemon({ port: 0, idleMs: 0, quiet: true, browse: null, builtinTypesDir: path.dirname(typePath('whiteboard')) });
    browser = await launch({ width: 1200, height: 800 });
  });
  after(async () => {
    await browser?.close();
    await daemon?.close();
    for (const [key, value] of Object.entries(held)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeTmp();
  });

  const write = (folder, elements) => {
    const put = (key, value) => {
      const file = path.join(folder, 'db', key + '.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    put('board/meta', { v: 1, title: 'Print plan', order: Object.keys(elements) });
    put('board/pages', { pages: { p1: { name: 'Plan', at: 1 }, p2: { name: 'Later', at: 2 } } });
    for (const [id, item] of Object.entries(elements)) put('elements/' + id, item);
  };
  /** Whether an item is whole in the window, near its middle. */
  const centered = id => `(el => {
    if (!el) return false;
    const box = el.getBoundingClientRect();
    return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && Math.abs(box.left + box.width / 2 - innerWidth / 2) < 60;
  })(${query(`.wb-elements [data-wb-id="${id}"]`)})`;

  it('goes to the words, and to the page, that the agent shows; a page opened later stays where it was', async () => {
    const folder = tmpDir('wb-places');
    write(folder, items);
    const { url } = await run.json(['open', folder, '--type', 'whiteboard', '--json']);
    const near = query('.wb-elements [data-wb-id="near"]');
    const ready = boardShown(near);
    const page = await browser.load(url, { ready });
    let other;
    try {
      const shown = await run.json(['show', folder, '--text', 'the printer']);
      assert.ok(shown.pages >= 1, 'the open page heard it');
      assert.deepEqual(shown.shows.text, ['the printer']);
      assert.ok(await page.waitFor(centered('far'), 8000), 'the view goes to the note with the words');
      await run.json(['show', folder, '--page', 'Later']);
      assert.ok(await page.waitFor(centered('later'), 8000), 'the view turns to the page');
      assert.deepEqual(page.problems, []);
      other = await launch({ width: 1200, height: 800 });
      const later = await other.load(url, { ready });
      await new Promise(done => setTimeout(done, 1500));
      assert.equal(await later.evaluate(`${near} !== null`), true, 'a page opened afterwards does not go there');
      await later.close();
      assert.equal((await run.json(['show', folder, '--done'])).shows, null);
      assert.notEqual((await run.run(['show', folder, '--present'])).code, 0, 'a board has nothing to present');
    } finally {
      await other?.close();
      await page.close();
      await run.run(['stop', folder]);
    }
  });

  it('keeps the item of a comment picked from the list clear of the list and of the comment\u2019s card', async () => {
    const folder = tmpDir('wb-places-comments');
    write(folder, { left: { ...note, x: 0, y: 0, text: 'Left' }, right: { ...note, x: 900, y: 0, text: 'Right' } });
    const entry = daemon.store.create({ harness: 'e2e', type: 'whiteboard', title: 'Print plan', root: folder });
    const page = await browser.load(daemon.viewUrl(entry.id), { ready: query('iframe') });
    try {
      const inBoard = async expression => (await page.evaluateAll(`document.querySelector('.wb-surface') ? (${expression}) : null`)).find(value => value !== null && value !== undefined);
      const item = query('.wb-elements [data-wb-id="right"]');
      assert.ok(await page.waitFor(`!!${item}`, 10000));
      const frame = await page.evaluate(`(r => [r.left, r.top])(${query('iframe')}.getBoundingClientRect())`);
      const toggle = query('[data-comments-button] button[aria-pressed]');
      await page.evaluate(toggle + '.click()');
      assert.ok(await page.waitFor(query('.wb-surface.wb-commenting'), 5000));
      const at = await inBoard(`(r => [r.x + r.width / 2, r.y + r.height / 2])(${item}.getBoundingClientRect())`);
      await page.click(frame[0] + at[0], frame[1] + at[1]);
      const layer = `${query('[data-comment-layer]')}?.shadowRoot`;
      assert.ok(await page.waitFor(`${layer}?.querySelector('textarea')`, 5000));
      await page.type('About the right one');
      await page.press('Enter');
      assert.ok(await until(() => fs.existsSync(path.join(folder, 'comments.json')) && fs.readFileSync(path.join(folder, 'comments.json'), 'utf8').includes('About the right one')));
      await page.evaluate(toggle + '.click()');
      assert.ok(await page.waitFor(`!!${query('.wb-surface')} && !${query('.wb-surface.wb-commenting')}`, 5000));
      await page.evaluate(`${query('button[aria-label="More comment options"]')}.click()`);
      const all = "[...document.querySelectorAll('[role=menuitem]')].find(e => e.textContent.includes('Show all comments'))";
      assert.ok(await page.waitFor(all, 5000));
      await page.evaluate(all + '.click()');
      const panel = `${query('[data-comments-panel-layer]')}?.shadowRoot`;
      const row = `[...(${panel}?.querySelectorAll('article') ?? [])].find(e => e.textContent.includes('About the right one'))`;
      assert.ok(await page.waitFor(`!!${row}`, 5000), 'the list shows the comment');
      const press = await inBoard(`(r => [r.x + r.width / 2, r.y + 12])((${row}).getBoundingClientRect())`);
      await page.click(frame[0] + press[0], frame[1] + press[1]);
      const card = `${layer}?.querySelector('[data-comment-card]')`;
      assert.ok(await page.waitFor(card, 5000), 'the comment opens on the board');
      assert.ok(await page.waitFor(`(() => {
        const list = (${row})?.getBoundingClientRect(), open = (${card})?.getBoundingClientRect(), shown = ${item}?.getBoundingClientRect();
        return !!list && !!open && !!shown && shown.left >= 0 && shown.right <= list.left && open.right <= list.left + 1;
      })()`, 5000), `the note and its card are beside the list: ${JSON.stringify(await inBoard(`[${row}, ${card}, ${item}].map(el => (r => r && [r.left, r.right])(el?.getBoundingClientRect()))`))}`);
      assert.deepEqual(page.problems, []);
    } finally { await page.close(); }
  });
});

describe('whiteboard resizing: beside a timer, and with a finger', { skip: skipFor('whiteboard') || browserOff || !findChrome(), timeout: 120000 }, () => {
  let browser, run, board, page, stored;

  before(async () => {
    const { dir } = install(typePath('whiteboard'));
    run = cli(dir, { HOME: tmpDir('wb-resize-home'), OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('wb-resize-state') });
    board = tmpDir('wb-resize');
    const put = (key, value) => {
      const file = path.join(board, 'db', key + '.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    put('board/meta', { v: 1, title: 'Resizing', order: ['box', 'clock'] });
    put('elements/box', { type: 'shape', kind: 'rect', color: 'white', x: 0, y: 0, w: 240, h: 180 });
    put('elements/clock', { type: 'timer', x: 320, y: 0, durationMs: 300000, endsAt: null, remainingMs: 300000 });
    stored = id => JSON.parse(fs.readFileSync(path.join(board, 'db/elements', id + '.json'), 'utf8'));
    browser = await launch({ width: 1200, height: 800 });
    const { url } = await run.json(['open', board, '--type', 'whiteboard', '--json']);
    const entry = new URL(url);
    entry.searchParams.set('open_artifacts_bench', '1');
    page = await browser.load(entry.href, { ready: boardShown(query('#wb-clock')) });
  });
  after(async () => {
    await page?.close();
    await browser?.close();
    await run?.run(['stop', board]);
    removeTmp();
  });

  const rectOf = selector => page.evaluate(`(({ x, y, width, height }) => ({ x, y, width, height }))(${query(selector)}.getBoundingClientRect())`);
  const middle = ({ x, y, width, height }) => [x + width / 2, y + height / 2];
  const handles = `[...document.querySelectorAll('.wb-handle')].map(handle => handle.dataset.handle).join()`;

  it('gives a shape and a timer their handles, and leaves the timer its size', async () => {
    await clickOn(page, query('#wb-box'));
    await page.press('a', mod);
    assert.ok(await page.waitFor(`${handles}.split(',').length === 8`, 4000), 'the shape can be sized');
    const before = { clock: await rectOf('#wb-clock'), x: stored('clock').x };
    const corner = middle(await rectOf('.wb-handle[data-handle="se"]'));
    await page.dragMouse(corner, [corner[0] + 80, corner[1] + 60]);
    assert.ok(await until(() => stored('box').w > 250 && stored('clock').x > before.x), 'the shape grows and the timer moves along');
    const clock = await rectOf('#wb-clock');
    assert.ok(Math.abs(clock.width - before.clock.width) < 1 && Math.abs(clock.height - before.clock.height) < 1, `the timer is as large as before: ${JSON.stringify(clock)}`);
    await page.press('Escape');
  });

  it('leaves a small box one handle for a finger, and keeps the drag that makes it small', async () => {
    try {
      await page.cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      assert.ok(await page.waitFor(`matchMedia('(pointer: coarse)').matches`, 4000));
      await clickOn(page, query('#wb-box'));
      assert.ok(await page.waitFor(`${handles}.split(',').length === 8`, 4000), 'a large box has them all');
      const box = await rectOf('#wb-box');
      const from = middle(await rectOf('.wb-handle[data-handle="se"]'));
      const touch = (type, y) => page.cdp('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: from[0], y }] });
      const height = async () => (await rectOf('#wb-box')).height;
      const slide = async (start, end) => {
        for (let n = 1; n <= 8; n++) await touch('touchMove', start + ((end - start) * n) / 8);
      };
      const small = from[1] - box.height + 50;
      await touch('touchStart', from[1]);
      await slide(from[1], small);
      assert.ok(await until(async () => await height() < 75), 'small enough for one handle');
      await slide(small, from[1] + 40);
      assert.ok(await until(async () => await height() > box.height + 20), 'and the finger still has it');
      await slide(from[1] + 40, small);
      assert.ok(await until(async () => await height() < 75));
      await touch('touchEnd');
      assert.ok(await page.waitFor(`${handles} === 'se'`, 4000), 'one handle is left');
    } finally {
      await page.cdp('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
    }
    assert.deepEqual(page.problems, []);
  });
});
