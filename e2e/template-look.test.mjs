// End-to-end test of looking at templates quickly on the daemon's home page, in Chrome: a real daemon (in this process,
// from source, in a temporary home) whose one marketplace is a folder on this computer, so nothing is asked of the
// network. It has two templates with their example page by page (`gallery.pages`: four pages and three), one with
// previews only, and one with no picture at all.
//
// A card's picture turns to the page under the pointer, from the first at its left to the last at its right, and goes
// back to the card's own when the pointer leaves; Quick look at its corner opens the pages large; ← and → turn them
// round the ends, ↑ and ↓ go through the templates listed (a search narrows them; the one with no picture is left
// out and has no Quick look); its buttons do the same; About this template opens the details, whose pictures are the
// same pages; Escape closes it and the keyboard goes back to the card; Use starts the template as its card does. On a narrow
// page it takes the whole page.
//
// - `OA_E2E_SHOTS=<folder>`: the card under the pointer, Quick look, and it on a narrow page go there.
//
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { findChrome, launch, screenshots } from './lib/browser.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 120000 };
const IGNORE = [/favicon\.ico/];
const BIN = path.join(repoRoot, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts');
const shots = screenshots();

/** A 160×90 PNG of one colour: a page that can be told from the others. */
function png([r, g, b]) {
  const [w, h] = [160, 90];
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: w }, () => Buffer.from([r, g, b])))]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

function skip() {
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  if (!fs.existsSync(path.join(repoRoot, 'dist', 'daemon', 'home', 'library', 'index.html'))) return 'the home page is not built (npm run build)';
  return false;
}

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

/** A template with `count` pictures, listed as its pages (`as: 'pages'`, the first its preview too) or its previews. */
function writeTemplate(dir, { slug, name, count = 0, as = 'pages' }) {
  fs.mkdirSync(path.join(dir, 'preview'), { recursive: true });
  const files = Array.from({ length: count }, (_, i) => `preview/${i + 1}.png`);
  files.forEach((file, i) => fs.writeFileSync(path.join(dir, file), png([40 + 50 * i, 90, slug.length * 9])));
  const gallery = { category: 'presentations', ...(count ? (as === 'pages' ? { preview: files.slice(0, 1), pages: files } : { preview: files }) : {}) };
  const description = `${name}: a template for slides.`;
  fs.writeFileSync(
    path.join(dir, 'artifact-type.json'),
    JSON.stringify({ slug, uid: randomUUID(), name, description, version: '1.0.0', skill: 'SKILL.md', base: 'slides', when: 'The person asks for it.', summary: `${name}, in short.`, engines: { openArtifacts: '>=1' }, inputs: [{ id: 'topic', label: 'Topic', type: 'text', required: true }], gallery }, null, 2),
  );
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: >-\n  ${description}\n---\n\n# ${name}\n\nOnly what it adds.\n`);
}

describe("the daemon's home page: a quick look at templates", { skip: skip() }, () => {
  const ctx = {};
  const CARDS = '[data-testid=template-card]';
  const card = slug => `[data-gallery-card="${slug}@decks"]`;
  const at = (page, selector, fx = 0.5, fy = 0.5) =>
    page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width * ${fx}, r.y + r.height * ${fy}]; })()`);
  const click = async (page, selector) => {
    assert.ok(await page.waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 10000), `nothing matches ${selector}`);
    await page.click(...(await at(page, selector)));
  };
  /** What Quick look shows: the template and its page, once the picture shown is that page's. */
  const LOOK = "(() => { const d = document.querySelector('[data-look]'); return d ? `${d.dataset.look.split('@')[0]} ${d.querySelector('[data-at]').dataset.at}` : null; })()";
  const looks = async (page, said) => {
    assert.ok(await page.waitFor(`${LOOK} === ${JSON.stringify(said)}`, 5000), `Quick look shows ${await page.evaluate(LOOK)}, not ${said}`);
    const file = encodeURIComponent(`preview/${Number(said.split(' ')[1]) + 1}.png`);
    assert.ok(await page.waitFor(`(() => { const i = document.querySelector('[data-look] img.oa-gshow-img'); return !!i && i.src.includes(${JSON.stringify(file)}) && i.complete && i.naturalWidth === 160; })()`, 5000), `${said}: its picture is not shown`);
  };
  const open = (hash = '#templates', cards = 4) => ctx.browser.load(`${ctx.daemon.origin}/${hash}`, { ready: `document.querySelectorAll('${CARDS}').length === ${cards}`, ignore: IGNORE });

  before(async () => {
    const tmp = tmpDir('template-look');
    const [home, market] = [path.join(tmp, 'home'), path.join(tmp, 'decks')];
    fs.mkdirSync(home, { recursive: true });
    writeTemplate(path.join(market, 'types', 'alpha'), { slug: 'alpha', name: 'Alpha deck', count: 4 });
    writeTemplate(path.join(market, 'types', 'bravo'), { slug: 'bravo', name: 'Bravo deck', count: 3 });
    writeTemplate(path.join(market, 'types', 'cocoa'), { slug: 'cocoa', name: 'Cocoa notes', count: 2, as: 'preview' });
    writeTemplate(path.join(market, 'types', 'delta'), { slug: 'delta', name: 'Delta notes' });
    fs.writeFileSync(path.join(market, 'marketplace.json'), JSON.stringify({ schema: 1, name: 'decks', title: 'Decks', owner: { name: 'Team Kits' }, entries: ['alpha', 'bravo', 'cocoa', 'delta'].map(e => ({ source: `./types/${e}` })) }));
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ homeWorkspace: path.join(tmp, 'home-workspace'), marketplaces: { decks: { source: { source: 'directory', path: market } } } }));
    for (const name of ['OPEN_ARTIFACTS_EXTRA_TYPES', 'OPEN_ARTIFACTS_SHELL_DIR', 'OPEN_ARTIFACTS_HOME_DIR', 'OPEN_ARTIFACTS_REMOTE', 'OPEN_ARTIFACTS_REMOTE_TOKEN', 'OPEN_ARTIFACTS_HARNESS', 'OPEN_ARTIFACTS_SESSION', 'OPEN_ARTIFACTS_TRUST_PROJECTS', 'CLAUDECODE']) delete process.env[name];
    const port = await freePort();
    const nobody = `http://127.0.0.1:${await freePort()}`;
    Object.assign(process.env, {
      OPEN_ARTIFACTS_HOME: home,
      OPEN_ARTIFACTS_USER_TYPES: path.join(tmp, 'types'),
      OPEN_ARTIFACTS_INSTALLED_TYPES: path.join(tmp, 'installed-types'),
      OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(tmp, 'servers'),
      OPEN_ARTIFACTS_PORT: String(port),
      OPEN_ARTIFACTS_OFFICIAL_SITE_URL: nobody,
      OPEN_ARTIFACTS_GITHUB_API: `${nobody}/api`,
      OPEN_ARTIFACTS_GITHUB_RAW: `${nobody}/raw`,
    });
    const env = { ...process.env };
    for (const name of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS']) delete env[name];
    await promisify(execFile)(process.execPath, [BIN, 'marketplace', 'build', market], { cwd: tmp, env, timeout: 60000 });
    const { startDaemon } = await import('../packages/daemon/src/daemon.ts');
    ctx.daemon = await startDaemon({ port, idleMs: 0, quiet: true, browse: null, harnessCli: async () => [] });
    ctx.browser = await launch({ width: 1200, height: 900 });
  });

  after(async () => {
    await ctx.browser?.close();
    await ctx.daemon?.close();
    removeTmp();
  });

  it("a card's picture turns to the page under the pointer", T, async () => {
    const page = await open();
    const [pic, shownPage] = [`${card('alpha')} .oa-gcard-pic`, `(document.querySelector('${card('alpha')}').dataset.page ?? null)`];
    const turned = `(document.querySelector('${card('alpha')} .oa-gcard-page')?.src ?? '')`;
    assert.equal(await page.evaluate(shownPage), null);
    for (const [fx, n] of [[0.1, 0], [0.4, 1], [0.95, 3]]) {
      await page.hover(...(await at(page, pic, fx)));
      assert.ok(await page.waitFor(`${shownPage} === '${n}' && ${turned}.includes(${JSON.stringify(encodeURIComponent(`preview/${n + 1}.png`))})`, 5000), `at ${fx}, not page ${n}: ${await page.evaluate(`JSON.stringify([${shownPage}, ${turned}])`)}`);
    }
    assert.equal(await page.evaluate(`document.querySelectorAll('${card('alpha')} .oa-gcard-marks > span').length`), 4);
    await shots(page, 'template-look-card.png');
    // Off its picture, the card has its own again; previews alone turn too, and one without a picture has nothing to look at.
    await page.hover(...(await at(page, `${card('alpha')} .oa-gcard-name`)));
    assert.ok(await page.waitFor(`${shownPage} === null && !document.querySelector('.oa-gcard-page')`, 5000));
    await page.hover(...(await at(page, `${card('cocoa')} .oa-gcard-pic`, 0.9)));
    assert.ok(await page.waitFor(`document.querySelector('${card('cocoa')}').dataset.page === '1'`, 5000));
    assert.equal(await page.evaluate(`!!document.querySelector('${card('delta')} [data-testid=template-look]')`), false);
    assert.deepEqual(page.problems, []);
    await page.close();
  });

  it('Quick look: ← and → turn its pages, ↑ and ↓ go through the templates listed', T, async () => {
    const page = await open();
    await page.hover(...(await at(page, `${card('alpha')} .oa-gcard-pic`)));
    await click(page, `${card('alpha')} [data-testid=template-look]`);
    await looks(page, 'alpha 0');
    await shots(page, 'template-look.png');
    for (const [key, said] of [['ArrowRight', 'alpha 1'], ['ArrowLeft', 'alpha 0'], ['ArrowLeft', 'alpha 3'], ['ArrowRight', 'alpha 0'], ['ArrowDown', 'bravo 0'], ['ArrowRight', 'bravo 1'], ['ArrowDown', 'cocoa 0'], ['ArrowDown', 'alpha 0'], ['ArrowUp', 'cocoa 0'], ['ArrowUp', 'bravo 0']]) {
      await page.press(key);
      await looks(page, said);
    }
    assert.equal(await page.evaluate("document.querySelector('.oa-glook-count').textContent"), '2 / 3', 'the one without a picture is not counted');
    // Its buttons do the same, and a small picture goes to its page.
    await click(page, '[data-testid=gallery-picture-next]');
    await looks(page, 'bravo 1');
    await click(page, '.oa-gshow-thumb:nth-child(3)');
    await looks(page, 'bravo 2');
    await click(page, '[data-testid=look-prev]');
    await looks(page, 'alpha 0');
    await page.press('Escape');
    assert.ok(await page.waitFor(`!document.querySelector('[data-look]') && document.activeElement === document.querySelector('${card('alpha')} [data-testid=template-look]')`, 5000), 'closed, the keyboard back on the card');

    // What a search leaves is what it goes through.
    await click(page, '[data-testid=gallery-search]');
    await page.type('notes');
    assert.ok(await page.waitFor(`document.querySelectorAll('${CARDS}').length === 2`, 5000));
    await page.hover(...(await at(page, `${card('cocoa')} .oa-gcard-pic`)));
    await click(page, `${card('cocoa')} [data-testid=template-look]`);
    await looks(page, 'cocoa 0');
    assert.equal(await page.evaluate("!!document.querySelector('[data-testid=look-next]')"), false, 'only one with a picture: none to go to');
    assert.deepEqual(page.problems, []);
    await page.close();
  });

  it('from Quick look to the details, whose pictures are its pages, and to Use', T, async () => {
    const page = await open();
    await page.hover(...(await at(page, `${card('bravo')} .oa-gcard-pic`)));
    await click(page, `${card('bravo')} [data-testid=template-look]`);
    await looks(page, 'bravo 0');
    await click(page, '[data-testid=look-details]');
    assert.ok(await page.waitFor("document.querySelector('[data-gallery-detail]')?.dataset.galleryDetail === 'bravo@decks' && !document.querySelector('[data-look]')", 10000));
    assert.equal(await page.evaluate("document.querySelector('[data-testid=gallery-pictures]').dataset.count"), '3');
    await click(page, '[data-testid=gallery-detail-close]');
    assert.ok(await page.waitFor("!document.querySelector('[data-gallery-detail]')", 5000));
    await page.hover(...(await at(page, `${card('bravo')} .oa-gcard-pic`)));
    await click(page, `${card('bravo')} [data-testid=template-look]`);
    await click(page, '[data-testid=look-use]');
    assert.ok(await page.waitFor("!document.querySelector('[data-look]') && !!document.querySelector('[data-testid=template-confirm]')", 10000), 'it did not start: a third party’s is asked about first');
    assert.deepEqual(page.problems, []);
    await page.close();
  });

  it('on a narrow page it takes the whole page', T, async () => {
    const browser = await launch({ width: 400, height: 800 });
    try {
      const page = await browser.load(`${ctx.daemon.origin}/#templates`, { ready: `document.querySelectorAll('${CARDS}').length === 4`, ignore: IGNORE });
      await page.hover(...(await at(page, `${card('alpha')} .oa-gcard-pic`)));
      await click(page, `${card('alpha')} [data-testid=template-look]`);
      await looks(page, 'alpha 0');
      await shots(page, 'template-look-narrow.png');
      const box = await page.evaluate("(() => { const r = document.querySelector('.oa-glook-dialog').getBoundingClientRect(); return [r.x, r.width === innerWidth, r.height === innerHeight, document.querySelector('.oa-glook').scrollWidth <= innerWidth]; })()");
      assert.deepEqual(box, [0, true, true, true]);
      await click(page, '[data-testid=look-close]');
      assert.ok(await page.waitFor("!document.querySelector('[data-look]')", 5000));
      assert.deepEqual(page.problems, []);
    } finally {
      await browser.close();
    }
  });
});
