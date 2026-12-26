// End-to-end test of Templates (the gallery) on the daemon's home page, in Chrome: a real daemon (in this process,
// from source, in a temporary home) whose marketplaces are folders on this computer, so nothing is asked of the
// network (the official one is not in its settings, and GitHub's addresses point at a port nobody listens on).
//
// - `team`: a folder marketplace with its lock (`marketplace build`): two templates (one on Slides with two pictures
//   and its words in Chinese, one on Docs) and a type with a page of its own.
// - `broken`: a folder that is not there yet.
// - `second`: a folder added from the Add marketplace… dialog.
//
// The Templates tab (between Artifacts and Settings) opens `#templates`: the team's cards show at once while `broken`
// says why it could not be read in its own tab, with Retry (which reads it once the folder is there). Search and the
// categories narrow the cards; a card says what it is based on and which marketplace it comes from (no Official mark:
// not the official one's), and has Use beside it; its details show its pictures, publisher, source and SKILL.md (read
// when they open) and, beside its name, Use this template, Install, Update and Uninstall: Install, Update and Uninstall
// act at once on a click (the button says Installing…, Updating… or Uninstalling… meanwhile; one that failed says why
// under the name and turns to Retry); the details of an update (the entry changed, its lock built again, the
// marketplace refreshed) say what it changes (a site added, SKILL.md's new line) before the click. Each source is a
// chip with how many cards it shows for the search (the category does not count: a chip starts at All categories);
// under the cards, Marketplaces lists each with Third-party, where it is, its count and when it was read, Refresh and
// Remove. Add marketplace reads a folder first and shows it (nothing is added yet; editing the address puts it away
// until it is read again), then adds it and shows its chip. Without the official marketplace the home page has no row
// of official templates, and the new tiles end with the installed template (its own icon, on the colors of the type
// it opens in) and Browse templates…, which opens Templates. Settings → Types links there. A page in Chinese shows the template's Chinese words. An address naming a
// card (`#templates/<slug>@<marketplace>`) opens it.
//
// - `OA_E2E_SHOTS=<folder>`: the cards, the Marketplaces section, a card's details (not installed, installed, an
//   install that failed, an update), the add dialog's preview and the new tiles go there.
//
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch, screenshots } from './lib/browser.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 120000 };
const IGNORE = [/favicon\.ico/];
const BIN = path.join(repoRoot, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts');
/** A 2×2 PNG: the cards' and the carousel's pictures. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR42mP8z8DAwMDAxMDAwMDAAAAOGAEFbB8mXgAAAABJRU5ErkJggg==', 'base64');
const GALLERY = "!!document.querySelector('[data-testid=gallery]')";
const card = key => `[data-gallery-card=${JSON.stringify(key)}]`;
const chip = id => `[data-testid=gallery-chip][data-source=${JSON.stringify(id)}]`;
/** The source the cards come from, as its button in the row on top has it. */
const SOURCE = '[data-testid=gallery-source]';
const sourceIs = id => `document.querySelector('${SOURCE}')?.dataset.source === ${JSON.stringify(id)}`;
/** The sources in the open menu: each one's id and count. */
const CHIPS = "[...document.querySelectorAll('[data-testid=gallery-chip]')].map(c => [c.dataset.source, Number(c.dataset.count)])";
const shots = screenshots();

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

/** A template on `base`: its manifest (with `extra`), its SKILL.md (with `more` at the end) and its pictures. */
/** A template's own icon: a filled square, so the tile can tell it loaded. */
const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1F6F5C"/></svg>\n';

function writeTemplate(dir, { slug, uid, base, name, version = '1.0.0', extra = {}, more = '' }) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const description = `${name}: a template for ${base} artifacts.`;
  const manifest = { slug, uid, name, title: name, description, version, skill: 'SKILL.md', base, intents: [slug], when: `The person asks for a ${name.toLowerCase()}.`, engines: { openArtifacts: '>=1' }, ...extra };
  fs.writeFileSync(path.join(dir, 'artifact-type.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: >-\n  ${description}\n---\n\n# ${name}\n\nA template on ${base}: only what it adds.\n\n## Flow\n\n1. Ask what it is for.\n${more}`);
  if (extra.icon?.file) fs.writeFileSync(path.join(dir, extra.icon.file), ICON_SVG);
  for (const file of extra.gallery?.preview ?? []) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), PNG);
  }
}

/** A type with a page of its own: the `types new` page starter with `extra` in its manifest and `more` in its SKILL.md. */
async function writePageType(dir, { slug, uid, version = '1.0.0', extra = {}, more = '' }) {
  const { starterFiles } = await import('../packages/daemon/src/type-authoring.ts');
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [file, text] of Object.entries(starterFiles({ id: slug, uid, name: `Team ${slug}`, template: 'page' }))) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), file === 'SKILL.md' ? text + more : text);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'artifact-type.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'artifact-type.json'), `${JSON.stringify({ ...manifest, version, ...extra }, null, 2)}\n`);
}

function writeMarketplace(dir, { name, title, entries }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'marketplace.json'), JSON.stringify({ schema: 1, name, title, description: `${title}, for the test.`, owner: { name: 'Team Kits' }, entries: entries.map(e => ({ source: `./types/${e}` })) }, null, 2));
}

describe("the daemon's home page: Templates", { skip: skip() }, () => {
  const ctx = {};
  /** `open-artifacts …` from source, with the daemon's environment. */
  const cli = async args => {
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [BIN, ...args], { cwd: ctx.workspace, env: ctx.env, timeout: 60000 });
      return { code: 0, stdout, stderr };
    } catch (e) {
      return { code: e.code, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
    }
  };
  const build = async dir => {
    const run = await cli(['marketplace', 'build', dir]);
    assert.equal(run.code, 0, run.stdout + run.stderr);
  };
  /** A real click in the middle of the element `selector`, once it has stopped moving. */
  const clickOn = async (page, selector) => {
    assert.ok(await page.waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 15000), `nothing matches ${selector}`);
    const at = await page.evaluate(`(async () => {
      const e = document.querySelector(${JSON.stringify(selector)});
      e.scrollIntoView({ block: 'center' });
      const frame = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      let last = null;
      for (let i = 0; i < 20; i++) {
        await frame();
        const r = e.getBoundingClientRect();
        const now = [r.x + r.width / 2, r.y + r.height / 2];
        if (last && last[0] === now[0] && last[1] === now[1]) return now;
        last = now;
      }
      return last;
    })()`);
    await page.click(...at);
  };
  /** Picks a source in the sources' menu. */
  const pick = async (page, id) => {
    await clickOn(page, SOURCE);
    await clickOn(page, chip(id));
    assert.ok(await page.waitFor(`${sourceIs(id)} && !document.querySelector('[role=menu]')`, 5000), `${id} is not the source picked`);
  };
  /** What the sources' menu has: each one's id and count. */
  const sources = async (page) => {
    await clickOn(page, SOURCE);
    assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-chips]')", 5000), 'the sources did not open');
    const listed = await page.evaluate(CHIPS);
    await page.press('Escape');
    assert.ok(await page.waitFor("!document.querySelector('[role=menu]')", 5000), 'the sources did not close');
    return listed;
  };
  const text = (page, selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const address = page => page.evaluate('location.pathname + location.hash');
  /** The daemon's API, as the person's CLI calls it (with its token). */
  const api = async (route, body) => {
    const r = await fetch(`${ctx.daemon.origin}/api/open-artifacts.${route}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${ctx.daemon.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await r.json();
    assert.ok(r.ok, `${route}: ${JSON.stringify(json)}`);
    return json;
  };
  const installedVersion = id => {
    const file = path.join(ctx.installed, id, 'artifact-type.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).version : null;
  };

  before(async () => {
    const tmp = tmpDir('gallery');
    Object.assign(ctx, {
      home: path.join(tmp, 'home'),
      workspace: path.join(tmp, 'workspace'),
      installed: path.join(tmp, 'installed-types'),
      team: path.join(tmp, 'team-market'),
      broken: path.join(tmp, 'broken-market'),
      second: path.join(tmp, 'second-market'),
    });
    for (const dir of [ctx.home, ctx.workspace]) fs.mkdirSync(dir, { recursive: true });
    ctx.pollUid = randomUUID();
    writeTemplate(path.join(ctx.team, 'types', 'memo-deck'), {
      slug: 'memo-deck',
      uid: randomUUID(),
      base: 'slides',
      name: 'Memo deck',
      extra: {
        summary: 'A five-slide memo for the team.',
        author: { name: 'Team Kits' },
        icon: { file: 'icon.svg' },
        gallery: { title: 'Turn a memo into five slides', summary: 'Five slides from a memo, in the team style.', category: 'presentations', tags: ['memo', 'deck'], preview: ['preview/1.png', 'preview/2.png'] },
        i18n: { 'zh-CN': { name: '备忘演示', summary: '把备忘录做成五页幻灯片。', gallery: { summary: '用团队风格把备忘录做成五页幻灯片。', tags: ['备忘', '演示'] } } },
      },
    });
    writeTemplate(path.join(ctx.team, 'types', 'weekly'), { slug: 'weekly', uid: randomUUID(), base: 'docs', name: 'Weekly report', extra: { summary: 'The weekly report, filled in from notes.', gallery: { category: 'writing', tags: ['report'] } } });
    await writePageType(path.join(ctx.team, 'types', 'poll'), { slug: 'poll', uid: ctx.pollUid, extra: { summary: 'A quick team poll.', gallery: { category: 'teams' } } });
    writeMarketplace(ctx.team, { name: 'team', title: 'Team kits', entries: ['memo-deck', 'weekly', 'poll'] });
    writeTemplate(path.join(ctx.second, 'types', 'standup'), { slug: 'standup', uid: randomUUID(), base: 'docs', name: 'Standup notes', extra: { summary: 'Standup notes in three lines.', gallery: { category: 'teams' } } });
    writeMarketplace(ctx.second, { name: 'second', title: 'Second shelf', entries: ['standup'] });
    // Only these marketplaces (the official one is not read here); the broken one a folder that is not there.
    fs.writeFileSync(
      path.join(ctx.home, 'settings.json'),
      JSON.stringify({ homeWorkspace: path.join(tmp, 'home-workspace'), marketplaces: { team: { source: { source: 'directory', path: ctx.team } }, broken: { source: { source: 'directory', path: ctx.broken } } } }),
    );
    for (const name of ['OPEN_ARTIFACTS_EXTRA_TYPES', 'OPEN_ARTIFACTS_SHELL_DIR', 'OPEN_ARTIFACTS_HOME_DIR', 'OPEN_ARTIFACTS_REMOTE', 'OPEN_ARTIFACTS_REMOTE_TOKEN', 'OPEN_ARTIFACTS_HARNESS', 'OPEN_ARTIFACTS_SESSION', 'OPEN_ARTIFACTS_TRUST_PROJECTS', 'CLAUDECODE']) delete process.env[name];
    const port = await freePort();
    const nobody = `http://127.0.0.1:${await freePort()}`;
    Object.assign(process.env, {
      OPEN_ARTIFACTS_HOME: ctx.home,
      OPEN_ARTIFACTS_USER_TYPES: path.join(tmp, 'types'),
      OPEN_ARTIFACTS_INSTALLED_TYPES: ctx.installed,
      OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(tmp, 'servers'),
      OPEN_ARTIFACTS_PORT: String(port),
      OPEN_ARTIFACTS_OFFICIAL_SITE_URL: nobody,
      OPEN_ARTIFACTS_GITHUB_API: `${nobody}/api`,
      OPEN_ARTIFACTS_GITHUB_RAW: `${nobody}/raw`,
    });
    ctx.env = { ...process.env };
    for (const name of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS']) delete ctx.env[name];
    await build(ctx.team);
    await build(ctx.second);
    const { startDaemon } = await import('../packages/daemon/src/daemon.ts');
    ctx.daemon = await startDaemon({ port, idleMs: 0, quiet: true, browse: null, harnessCli: async () => [] });
    ctx.browser = await launch({ width: 1200, height: 900 });
  });

  after(async () => {
    await ctx.browser?.close();
    await ctx.daemon?.close();
    removeTmp();
  });

  it('the Templates tab: each marketplace read on its own, one that cannot be read says so in its tab with Retry', T, async () => {
    const page = await ctx.browser.load(`${ctx.daemon.origin}/`, { ready: "!!document.querySelector('.oa-tile[data-type]')", ignore: IGNORE });
    try {
      assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.oa-tabs .oa-tab')].map(t => t.textContent)"), ['Artifacts', 'Templates', 'Settings']);
      // The new tiles end with Browse templates… (nothing installed yet), and no row of official templates (no official marketplace here).
      assert.equal(await page.evaluate("document.querySelector('.oa-tiles li:last-child [data-testid=tile-browse]')?.textContent"), 'Browse templates…');
      assert.equal(await page.evaluate("!!document.querySelector('[data-testid=home-templates]')"), false);
      await clickOn(page, '[data-testid=tab-gallery]');
      assert.ok(await page.waitFor(GALLERY, 10000), 'Templates did not open');
      assert.equal(await address(page), '/#templates');
      assert.ok(await page.waitFor(`!!document.querySelector('${card('memo-deck@team')}') && !!document.querySelector('${card('poll@team')}')`, 20000), `no team cards: ${await page.evaluate('document.body.innerText.slice(0, 800)')}`);
      // A card: its name, what it gives, its marketplace; one button, which starts it, and Quick look.
      const deck = card('memo-deck@team');
      assert.equal(await text(page, `${deck} .oa-gcard-name`), 'Memo deck');
      assert.equal(await text(page, `${deck} .oa-gcard-line`), 'Five slides from a memo, in the team style.');
      assert.equal(await text(page, `${deck} [data-testid=template-card-from]`), 'Team kits');
      assert.equal(await page.evaluate(`document.querySelector('${deck}').dataset.standing`), 'new');
      assert.equal(await page.evaluate(`!!document.querySelector('${deck} [data-testid=gallery-card-standing]')`), false, 'nothing said while not installed');
      assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('${deck} button')].map(b => b.dataset.testid)`), ['template-use', 'template-look'], 'the card is one button, with Quick look at its picture');
      assert.equal(await page.evaluate(`document.querySelectorAll('${card('poll@team')} button').length`), 1, 'one without a picture has no Quick look');
      assert.equal(await page.evaluate(`document.querySelector('${deck} [data-testid=template-use]').getAttribute('aria-label')`), 'Use Memo deck');
      assert.equal(await page.evaluate(`document.querySelector('${deck} [data-testid=template-official]')`), null, 'no Official mark on a marketplace that is not the official one');
      // Its first picture comes through the daemon, never from the marketplace's own address.
      assert.ok(await page.waitFor(`document.querySelector('${deck} img')?.naturalWidth > 0`, 10000), 'the picture did not load');
      assert.equal(await page.evaluate(`document.querySelector('${deck} img').getAttribute('src')`), '/api/open-artifacts.marketplaces.image?name=team&slug=memo-deck&path=preview%2F1.png');
      // The broken marketplace: the others show; the sources' button is marked, and so is it in their menu, whose pick says why with Retry.
      assert.ok(await page.waitFor(`document.querySelector('${SOURCE}')?.dataset.state === 'error'`, 20000), 'the broken marketplace is not marked');
      assert.match(await text(page, '[data-testid=gallery-unread]'), /^One source couldn’t be read\. Pick the one marked in red in the source menu above/);
      // The menu has each source with its count: All, Installed, then each marketplace by its title (or its name).
      assert.equal(await text(page, SOURCE), 'All sources');
      assert.equal(await page.evaluate(`document.querySelector('${SOURCE}').getAttribute('aria-label')`), 'Source: All sources');
      await clickOn(page, SOURCE);
      assert.ok(await page.waitFor("!!document.querySelector('[role=menu] [data-testid=gallery-chips]')", 5000), 'the sources did not open');
      assert.equal(await page.evaluate(`document.querySelector('${chip('market:broken')}').dataset.state`), 'error');
      assert.deepEqual(await page.evaluate(CHIPS), [['all', 3], ['installed', 0], ['market:team', 3], ['market:broken', 0]]);
      assert.equal(await page.evaluate(`document.querySelector('${chip('market:team')}').textContent`), 'Team kits3');
      assert.equal(await page.evaluate(`document.querySelector('${chip('market:team')}').getAttribute('aria-label')`), 'Team kits, 3 templates');
      assert.equal(await page.evaluate(`document.querySelector('${chip('all')}').getAttribute('aria-checked')`), 'true');
      await shots(page, 'templates-sources.png');
      await page.press('Escape');
      assert.ok(await page.waitFor("!document.querySelector('[role=menu]') && document.activeElement?.dataset.testid === 'gallery-source'", 5000), 'Escape did not close the sources');
      assert.equal(await page.evaluate("document.querySelector('[data-testid=gallery-search]').placeholder"), 'Search templates: translation, weekly report, slides…');
      // Marketplaces, under the cards: a row for each, Third-party, where it is, how many and when read (or why not).
      assert.ok(await page.waitFor("document.querySelectorAll('[data-testid=market-row]').length === 2", 10000));
      const team = '[data-testid=market-row][data-gallery-market-row=team]';
      assert.equal(await text(page, `${team} .oa-gmarket-title`), 'Team kits');
      assert.equal(await text(page, `${team} [data-testid=market-row-third-party]`), 'Third-party');
      assert.match(await text(page, `${team} [data-testid=market-row-line]`), new RegExp(`^${ctx.team.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · 3 templates · read (just now|now|\\d+ seconds? ago)$`));
      assert.match(await text(page, '[data-gallery-market-row=broken] [data-testid=market-row-line]'), /· couldn’t be read: /);
      assert.equal(await page.evaluate(`!!document.querySelector('${team} [data-testid=gallery-market-remove]')`), true, 'a third party’s has Remove');
      assert.equal(await text(page, '[data-testid=gallery-add-market]'), 'Add a marketplace by its repository address');
      // After the cards, one of your own.
      assert.equal(await page.evaluate("document.querySelector('[data-testid=gallery-cards] > li:last-child [data-testid=gallery-make-own]')?.getAttribute('aria-label')"), 'Make your own template');
      await page.evaluate("document.querySelector('[data-testid=gallery-markets]').scrollIntoView({ block: 'center' })");
      await shots(page, 'templates-marketplaces.png');
      await pick(page, 'market:broken');
      assert.ok(await page.waitFor("!!document.querySelector('[data-gallery-market=broken] [data-testid=gallery-retry]')", 10000), 'no Retry in its tab');
      assert.match(await text(page, '[data-gallery-market=broken] [data-testid=gallery-source-error]'), /Couldn’t read broken: /);
      assert.equal(await page.evaluate('document.querySelectorAll("[data-gallery-card]").length'), 0);
      // The folder is there now: Retry reads it.
      fs.cpSync(ctx.second, ctx.broken, { recursive: true });
      fs.writeFileSync(path.join(ctx.broken, 'marketplace.json'), fs.readFileSync(path.join(ctx.second, 'marketplace.json'), 'utf8').replace('"second"', '"broken"'));
      await build(ctx.broken);
      await clickOn(page, '[data-gallery-market=broken] [data-testid=gallery-retry]');
      assert.ok(await page.waitFor(`!!document.querySelector('${card('standup@broken')}')`, 20000), `Retry did not read it: ${await text(page, '[data-gallery-market=broken]')}`);
      assert.ok(await page.waitFor(`document.querySelector('${SOURCE}').dataset.state === undefined`, 5000), 'still marked');
      assert.deepEqual(await sources(page), [['all', 4], ['installed', 0], ['market:team', 3], ['market:broken', 1]]);
      await pick(page, 'all');
      await shots(page, 'templates.png');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('search and the categories narrow the cards; the sources count for the search, not the category', T, async () => {
    const page = await ctx.browser.load(`${ctx.daemon.origin}/#templates`, { ready: `!!document.querySelector('${card('weekly@team')}')`, ignore: IGNORE });
    try {
      const shown = () => page.evaluate("[...document.querySelectorAll('[data-gallery-card]')].map(e => e.dataset.galleryCard).sort()");
      await clickOn(page, '[data-gallery-category=presentations]');
      assert.deepEqual(await shown(), ['memo-deck@team']);
      assert.equal(new Map(await sources(page)).get('market:team'), 3, 'a source counts every category');
      // A source starts at every category: it shows what it counts.
      await pick(page, 'market:team');
      assert.equal(await page.evaluate("document.querySelector('[data-gallery-category=\"\"]').getAttribute('aria-pressed')"), 'true');
      assert.equal((await shown()).length, 3);
      await pick(page, 'all');
      await clickOn(page, '[data-testid=gallery-search]');
      await page.type('weekly report');
      assert.ok(await page.waitFor("document.querySelectorAll('[data-gallery-card]').length === 1", 5000));
      assert.deepEqual(await shown(), ['weekly@team']);
      assert.deepEqual(await sources(page), [['all', 1], ['installed', 0], ['market:team', 1], ['market:broken', 0]], 'the counts follow the search');
      await clickOn(page, '[data-testid=gallery-search]');
      await page.type(' nothing-like-it');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-empty]')", 5000));
      assert.equal(await text(page, '[data-testid=gallery-empty]'), 'No templates match.');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  /** Keeps every wording of the details' buttons beside the name from now on, in `window.__acts`. */
  const watchActs = page =>
    page.evaluate(`(() => {
      window.__acts = [];
      const read = () => {
        const text = document.querySelector('[data-testid=gallery-detail-actions]')?.textContent ?? '';
        if (window.__acts.at(-1) !== text) window.__acts.push(text);
      };
      read();
      new MutationObserver(read).observe(document.querySelector('[data-testid=gallery-detail]'), { subtree: true, childList: true, characterData: true, attributes: true });
    })()`);
  const acts = page => page.evaluate('window.__acts');
  /** The buttons beside the name, each one's words. */
  const buttons = page => page.evaluate("[...document.querySelectorAll('[data-testid=gallery-detail-actions] .oa-btn')].map(b => b.textContent)");

  it("a card's details: pictures, publisher, source, SKILL.md; Install and Uninstall beside the name act at once", T, async () => {
    const page = await ctx.browser.load(`${ctx.daemon.origin}/#templates`, { ready: `!!document.querySelector('${card('memo-deck@team')}')`, ignore: IGNORE });
    try {
      // A click on a third party's asks to install it, with its details one click away.
      await clickOn(page, card('memo-deck@team'));
      await clickOn(page, '[data-testid=template-confirm-details]');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-detail]') && !document.querySelector('[data-testid=template-confirm-dialog]')", 10000), 'the details did not open');
      assert.equal(await address(page), '/#templates/memo-deck%40team');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-skill]')", 20000), `no SKILL.md: ${await text(page, '[data-testid=gallery-detail]')}`);
      assert.equal(await text(page, '[data-testid=gallery-skill]'), fs.readFileSync(path.join(ctx.team, 'types', 'memo-deck', 'SKILL.md'), 'utf8'));
      assert.equal(await text(page, '[data-testid=gallery-detail-publisher]'), 'Team Kits');
      assert.equal(await text(page, '[data-testid=gallery-detail-source]'), 'Team kits');
      assert.match(await page.evaluate("document.querySelector('[data-testid=gallery-detail-source]').title"), /^memo-deck@team \(.*team-market\), at [0-9a-f]{12}$/);
      assert.equal(await text(page, '[data-testid=gallery-detail-version]'), '1.0.0');
      assert.equal(await text(page, '[data-testid=gallery-detail-base]'), 'Based on Slides');
      assert.match(await text(page, '[data-testid=template-detail-files]'), /^Not on this computer yet\. What it brings is all here, and it installs at your click/);
      // Two pictures, one at a time.
      assert.equal(await page.evaluate("document.querySelector('[data-testid=gallery-pictures]').dataset.at"), '0');
      await clickOn(page, '[data-testid=gallery-picture-next]');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-pictures]').dataset.at === '1'", 5000));
      assert.ok(await page.waitFor("document.querySelector('.oa-gshow-img')?.naturalWidth > 0", 10000), 'the second picture did not load');
      await shots(page, 'templates-details.png');
      // What an install brings is on screen before it: the line every agent session will be told, as it is.
      assert.equal(await text(page, '[data-testid=gallery-prompt-line]'), '- memo-deck (memo-deck@team): Memo deck. The person asks for a memo deck. Makes slides artifacts.');
      assert.match(await text(page, '[data-testid=gallery-detail]'), /Every agent session is told this line/);
      // Use this template and Install are beside the name, at the top right; nothing is installed before the click.
      assert.deepEqual(await buttons(page), ['Use this template', 'Install']);
      assert.equal(await page.evaluate("!!document.querySelector('.oa-gdetail-head [data-testid=gallery-detail-actions] [data-testid=gallery-install]')"), true);
      const place = await page.evaluate(`(() => {
        const box = s => document.querySelector(s).getBoundingClientRect();
        const [button, name, panel] = [box('[data-testid=gallery-install]'), box('.oa-gdetail-head h2'), box('[data-testid=gallery-detail]')];
        return { right: panel.right - button.right, sameRow: button.top < name.bottom && button.bottom > name.top, after: button.left > name.left };
      })()`);
      // The last button ends by the close button, at the panel's right.
      assert.ok(place.sameRow && place.after && place.right < 70, `Install is not at the top right: ${JSON.stringify(place)}`);
      assert.equal(installedVersion('memo-deck'), null, 'nothing is installed before the click');
      // One click installs it: the button says so meanwhile, and no confirmation comes between.
      await watchActs(page);
      await clickOn(page, '[data-testid=gallery-install]');
      assert.ok(await page.waitFor(`document.querySelector('${card('memo-deck@team')}')?.dataset.standing === 'installed'`, 20000), `the card did not turn to installed: ${await text(page, '[data-testid=gallery-detail]')}`);
      assert.equal(installedVersion('memo-deck'), '1.0.0');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-standing]')?.textContent === 'Installed'", 10000));
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-actions]')?.textContent === 'Use this templateUninstall'", 10000), `not Uninstall after the install: ${JSON.stringify(await acts(page))}`);
      assert.deepEqual(await acts(page), ['Use this templateInstall', 'Use this templateInstalling…', 'Use this templateUninstall'], 'Install, at work, then Uninstall, Use all along, and never an Install on an installed one');
      assert.equal(await page.evaluate("!!document.querySelector('[data-step=confirm], [data-testid=template-confirm]')"), false, 'a confirmation came between');
      assert.equal(await page.evaluate("!!document.querySelector('[data-testid=gallery-action-error]')"), false);
      assert.equal(await page.evaluate("!!document.querySelector('[data-testid=template-detail-files]')"), false, 'no install note once installed');
      await shots(page, 'templates-details-installed.png');
      // One click uninstalls it, and the details stay, to install it again.
      await watchActs(page);
      await clickOn(page, '[data-testid=gallery-uninstall]');
      assert.ok(await page.waitFor(`document.querySelector('${card('memo-deck@team')}')?.dataset.standing === 'new'`, 20000), 'the card did not turn back to not installed');
      assert.equal(installedVersion('memo-deck'), null);
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-actions]')?.textContent === 'Use this templateInstall'", 10000));
      assert.deepEqual(await acts(page), ['Use this templateUninstall', 'Use this templateUninstalling…', 'Use this templateInstall']);
      assert.equal(await page.evaluate("document.querySelector('.oa-gdetail').dataset.standing"), 'new');
      assert.equal(await page.evaluate("!!document.querySelector('[data-testid=gallery-detail-standing]')"), false, 'nothing said while not installed');
      assert.match(await text(page, '[data-testid=template-detail-files]'), /^Not on this computer yet\. What it brings is all here, and it installs at your click/);
      // And again: the package the first install took is read again by this one.
      await clickOn(page, '[data-testid=gallery-install]');
      assert.ok(await page.waitFor(`document.querySelector('${card('memo-deck@team')}')?.dataset.standing === 'installed'`, 20000), `not installed again: ${await text(page, '[data-testid=gallery-action-error]')}`);
      assert.equal(installedVersion('memo-deck'), '1.0.0');
      assert.equal(await text(page, '[data-testid=gallery-start]'), 'Use this template');
      await clickOn(page, '[data-testid=gallery-detail-close]');
      assert.ok(await page.waitFor("!document.querySelector('[data-testid=gallery-detail]')", 5000));
      assert.equal(await address(page), '/#templates');
      // Installed has it.
      await pick(page, 'installed');
      assert.ok(await page.waitFor(`!!document.querySelector('${card('memo-deck@team')}') && !document.querySelector('${card('weekly@team')}')`, 5000));
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('an install or an uninstall that fails says why under the name, and its button turns to Retry', T, async () => {
    const page = await ctx.browser.load(`${ctx.daemon.origin}/#templates/weekly%40team`, { ready: "!!document.querySelector('[data-testid=gallery-skill]')", ignore: [...IGNORE, /open-artifacts\.types\.(install|uninstall)/, /404|Failed to load resource/] });
    const state = selector => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.dataset.state ?? null`);
    try {
      assert.equal(await state('[data-testid=gallery-install]'), 'idle');
      // The package the details read is gone from the daemon before the click: the install is refused.
      fs.rmSync(path.join(ctx.home, 'types-staging'), { recursive: true, force: true });
      await watchActs(page);
      await clickOn(page, '[data-testid=gallery-install]');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-action-error]')?.dataset.failed === 'install'", 20000), `no word of the failed install: ${JSON.stringify(await acts(page))}`);
      assert.match(await text(page, '.oa-gdetail-top [data-testid=gallery-action-error]'), /^Could not install it: .*no longer waiting to be installed/);
      assert.equal(await state('[data-testid=gallery-install]'), 'failed');
      assert.deepEqual(await acts(page), ['Use this templateInstall', 'Use this templateInstalling…', 'Use this templateRetry']);
      await shots(page, 'templates-install-failed.png');
      assert.equal(installedVersion('weekly'), null);
      assert.equal(await page.evaluate("document.querySelector('.oa-gdetail').dataset.standing"), 'new');
      // Retry reads the package again and installs it; the failure's words go.
      await clickOn(page, '[data-testid=gallery-install]');
      assert.ok(await page.waitFor(`document.querySelector('${card('weekly@team')}')?.dataset.standing === 'installed'`, 20000), `Retry did not install it: ${await text(page, '[data-testid=gallery-action-error]')}`);
      assert.equal(installedVersion('weekly'), '1.0.0');
      assert.equal(await page.evaluate("!!document.querySelector('[data-testid=gallery-action-error]')"), false);
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-actions]')?.textContent === 'Use this templateUninstall'", 10000), `not Uninstall after Retry: ${JSON.stringify(await acts(page))}`);

      // Uninstalled from elsewhere (as the CLI would) under the page: its Uninstall is refused, and says why.
      await api('types.uninstall', { id: 'weekly' });
      await watchActs(page);
      await clickOn(page, '[data-testid=gallery-uninstall]');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-action-error]')?.dataset.failed === 'uninstall'", 20000), `no word of the failed uninstall: ${JSON.stringify(await acts(page))}`);
      assert.match(await text(page, '[data-testid=gallery-action-error]'), /^Could not uninstall it: weekly is not an installed type/);
      assert.deepEqual((await acts(page)).slice(0, 3), ['Use this templateUninstall', 'Use this templateUninstalling…', 'Use this templateRetry']);
      // How it stands is read again after the failure: it is not here, so the details offer Install.
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-actions]')?.textContent === 'Use this templateInstall'", 20000), `the details did not catch up: ${JSON.stringify(await acts(page))}`);
      assert.equal(await page.evaluate("document.querySelector('.oa-gdetail').dataset.standing"), 'new');
    } finally {
      await page.close();
    }
  });

  it("an update's details say what it changes, and Update updates at once", T, async () => {
    // poll@team installed through the daemon (as the CLI would), then changed in its marketplace.
    const preview = await api('types.preview', { entry: 'poll@team' });
    await api('types.install', { sha256: preview.sha256 });
    assert.equal(installedVersion('poll'), '1.0.0');
    await writePageType(path.join(ctx.team, 'types', 'poll'), {
      slug: 'poll',
      uid: ctx.pollUid,
      version: '1.1.0',
      extra: { summary: 'A quick team poll.', gallery: { category: 'teams' }, openArtifacts: { network: ['https://api.example.com'] } },
      more: '\nKeep it to one question.\n',
    });
    await build(ctx.team);
    const page = await ctx.browser.load(`${ctx.daemon.origin}/#templates`, { ready: `!!document.querySelector('${card('poll@team')}')`, ignore: IGNORE });
    try {
      assert.ok(await page.waitFor(`document.querySelector('${card('poll@team')}')?.dataset.standing === 'installed'`, 10000), 'the marketplace as last read');
      await clickOn(page, '[data-gallery-market-row=team] [data-testid=gallery-market-refresh]');
      assert.ok(await page.waitFor(`document.querySelector('${card('poll@team')}')?.dataset.standing === 'update'`, 20000), 'no update after Refresh');
      await clickOn(page, card('poll@team'));
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-update]')", 10000));
      assert.match(await text(page, '[data-testid=gallery-update]'), /1\.1\.0/);
      assert.match(await text(page, '[data-testid=gallery-detail-version]'), /1\.1\.0.*1\.0\.0/);
      // What it changes from the installed copy is in the details, before any click.
      assert.ok(await page.waitFor("!!document.querySelector('[data-step=info] [data-testid=type-preview-changes]')", 20000), `no changes: ${await text(page, '[data-testid=gallery-detail]')}`);
      assert.match(await text(page, '[data-testid=type-preview-changes]'), /https:\/\/api\.example\.com/);
      assert.equal(await page.evaluate("[...document.querySelectorAll('[data-testid=type-preview-skill-diff] [data-line=added]')].some(e => e.textContent.includes('Keep it to one question.'))"), true);
      assert.equal(await text(page, '[data-testid=gallery-detail-network]'), 'Reaches https://api.example.com', 'the facts are the new version’s');
      assert.deepEqual(await buttons(page), ['Use this template', 'Update to 1.1.0', 'Uninstall']);
      assert.equal(await page.evaluate("!!document.querySelector('.oa-gdetail-head [data-testid=gallery-detail-actions] [data-testid=gallery-update]')"), true, 'Update is beside the name');
      assert.equal(installedVersion('poll'), '1.0.0', 'nothing is updated before the click');
      await shots(page, 'templates-update.png');
      // One click updates it: the button says so meanwhile, and no confirmation comes between.
      await watchActs(page);
      await clickOn(page, '[data-testid=gallery-update]');
      assert.ok(await page.waitFor(`document.querySelector('${card('poll@team')}')?.dataset.standing === 'installed'`, 20000), `the card did not turn to installed: ${await text(page, '[data-testid=gallery-action-error]')}`);
      assert.equal(installedVersion('poll'), '1.1.0');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-actions]')?.textContent === 'Use this templateUninstall'", 10000), `Update stayed: ${JSON.stringify(await acts(page))}`);
      assert.deepEqual(await acts(page), ['Use this templateUpdate to 1.1.0Uninstall', 'Use this templateUpdating…Uninstall', 'Use this templateUninstall']);
      assert.equal(await page.evaluate("!!document.querySelector('[data-step=confirm], [data-testid=type-preview-changes], [data-testid=gallery-action-error]')"), false, 'a confirmation, or the changes of an update that is done');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('a type no source lists any more is asked about before it is uninstalled, and its card goes with it', T, async () => {
    // A template installed from a marketplace that is then removed: the type stays, and only this computer lists it.
    const lone = path.join(path.dirname(ctx.team), 'lone-market');
    writeTemplate(path.join(lone, 'types', 'handover'), { slug: 'handover', uid: randomUUID(), base: 'docs', name: 'Handover notes', extra: { summary: 'Handover notes for the next shift.' } });
    writeMarketplace(lone, { name: 'lone', title: 'Lone shelf', entries: ['handover'] });
    await build(lone);
    await api('marketplaces.add', { source: lone });
    const preview = await api('types.preview', { entry: 'handover@lone' });
    await api('types.install', { sha256: preview.sha256 });
    await api('marketplaces.remove', { name: 'lone' });
    assert.equal(installedVersion('handover'), '1.0.0');
    const page = await ctx.browser.load(`${ctx.daemon.origin}/#templates`, { ready: GALLERY, ignore: IGNORE });
    try {
      assert.ok(await page.waitFor(`!!document.querySelector('${card('local:handover')}')`, 20000), `no card of its own: ${await page.evaluate("JSON.stringify([...document.querySelectorAll('[data-gallery-card]')].map(e => e.dataset.galleryCard + ' ' + e.dataset.standing))")}`);
      await clickOn(page, card('local:handover'));
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-uninstall]')", 10000), `no Uninstall: ${await text(page, '[data-testid=gallery-detail]')}`);
      assert.deepEqual(await buttons(page), ['Use this template', 'Uninstall']);
      // Uninstall asks first here (Templates could not install it again); Cancel leaves it.
      await clickOn(page, '[data-testid=gallery-uninstall]');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-uninstall-dialog]')", 10000), 'no question before the uninstall');
      assert.match(await text(page, '[data-testid=gallery-uninstall-dialog]'), /Uninstall Handover notes\?.*No source here lists it/);
      assert.equal(installedVersion('handover'), '1.0.0', 'nothing is uninstalled before the answer');
      await clickOn(page, '[data-testid=gallery-uninstall-dialog] .oa-btn:not([data-danger])');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-detail] [data-step=info]')", 10000), 'Cancel did not go back to the details');
      assert.equal(installedVersion('handover'), '1.0.0');
      // Confirmed: it is uninstalled, the details close and its card is gone.
      await clickOn(page, '[data-testid=gallery-uninstall]');
      await clickOn(page, '[data-testid=gallery-uninstall-confirm]');
      assert.ok(await page.waitFor(`!document.querySelector('[data-testid=gallery-detail]') && !document.querySelector('${card('local:handover')}')`, 20000), `the card or its details stayed: ${await text(page, '[data-testid=gallery-action-error]')}`);
      assert.equal(installedVersion('handover'), null);
      assert.equal(await address(page), '/#templates');
      assert.equal(await page.evaluate("!!document.querySelector('[data-testid=gallery-missing]')"), false);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('a template that sits in the person’s own types folder (published from here) is asked about before it is uninstalled: its folder goes to the trash, and the card can install it again', T, async () => {
    // A template listed by a marketplace, put into the user's types folder by hand (not installed): no `types.json` entry, scope `user`.
    const mine = path.join(path.dirname(ctx.team), 'mine-market');
    writeTemplate(path.join(mine, 'types', 'notebook'), { slug: 'notebook', uid: randomUUID(), base: 'docs', name: 'Field notebook', extra: { summary: 'A field notebook for site visits.' } });
    writeMarketplace(mine, { name: 'mine', title: 'Mine', entries: ['notebook'] });
    await build(mine);
    await api('marketplaces.add', { source: mine });
    const own = path.join(process.env.OPEN_ARTIFACTS_USER_TYPES, 'notebook');
    fs.cpSync(path.join(mine, 'types', 'notebook'), own, { recursive: true });
    const trashed = () => {
      const dir = path.join(ctx.home, 'trash', 'types');
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.startsWith('notebook.')) : [];
    };
    const page = await ctx.browser.load(`${ctx.daemon.origin}/#templates/notebook%40mine`, { ready: "!!document.querySelector('[data-testid=gallery-detail-standing]')", ignore: IGNORE });
    try {
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-standing]')?.textContent === 'Published from this computer'", 20000), `not published from here: ${await text(page, '[data-testid=gallery-detail]')}`);
      // It was not installed, and yet Uninstall is there, beside the name; no Install. Being the person's own, it has
      // Export too (it packs the folder as a .zip).
      assert.equal(installedVersion('notebook'), null);
      assert.deepEqual(await buttons(page), ['Use this template', 'Export', 'Uninstall'], 'no Export and Uninstall on a template of the person’s own types folder');
      // It asks first, and names the folder; Cancel leaves everything.
      await clickOn(page, '[data-testid=gallery-uninstall]');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-uninstall-dialog]')", 10000), 'no question before the uninstall');
      const asked = await text(page, '[data-testid=gallery-uninstall-dialog]');
      assert.match(asked, /Uninstall Field notebook\?/);
      assert.match(asked, /It is not installed: it is a folder in your own types folder/);
      assert.ok(asked.includes(own), `the question does not name the folder ${own}: ${asked}`);
      await clickOn(page, '[data-testid=gallery-uninstall-dialog] .oa-btn:not([data-danger])');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-detail] [data-step=info]')", 10000), 'Cancel did not go back to the details');
      assert.ok(fs.existsSync(path.join(own, 'artifact-type.json')), 'nothing is removed before the answer');
      assert.deepEqual(trashed(), []);
      // Confirmed: the folder goes to the library's trash (kept whole), and the card is not installed: Install is offered.
      await clickOn(page, '[data-testid=gallery-uninstall]');
      await clickOn(page, '[data-testid=gallery-uninstall-confirm]');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-actions]')?.textContent === 'Use this templateInstall'", 20000), `no Install after the uninstall: ${await text(page, '[data-testid=gallery-action-error]') ?? await text(page, '[data-testid=gallery-detail]')}`);
      assert.equal(fs.existsSync(own), false, 'the folder is still in the types folder');
      const [kept] = trashed();
      assert.ok(kept, 'the folder was not kept in the trash');
      assert.ok(fs.existsSync(path.join(ctx.home, 'trash', 'types', kept, 'artifact-type.json')), 'the trash does not hold the whole folder');
      assert.equal(await page.evaluate("!!document.querySelector('[data-testid=gallery-detail-standing]')"), false, 'nothing said while not installed');
      assert.equal(await page.evaluate("!!document.querySelector('[data-testid=gallery-action-error]')"), false);
      // Gone from this computer, and so no longer a published-here card: the marketplace's card installs it, and that one uninstalls without a question.
      await clickOn(page, '[data-testid=gallery-install]');
      // Installed from the marketplace, it is not the person's own: no Export.
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-actions]')?.textContent === 'Use this templateUninstall'", 20000), `not installed: ${await text(page, '[data-testid=gallery-action-error]')}`);
      assert.equal(installedVersion('notebook'), '1.0.0');
      assert.equal(await text(page, '[data-testid=gallery-detail-standing]'), 'Installed');
      await clickOn(page, '[data-testid=gallery-uninstall]');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail-actions]')?.textContent === 'Use this templateInstall'", 20000), 'an installed one asked a question or did not uninstall');
      assert.equal(installedVersion('notebook'), null);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
      await api('marketplaces.remove', { name: 'mine' });
    }
  });

  it('Add marketplace reads a folder and shows it first; Add marketplace adds it and shows its chip', T, async () => {
    const page = await ctx.browser.load(`${ctx.daemon.origin}/#templates`, { ready: `!!document.querySelector('${card('weekly@team')}')`, ignore: IGNORE });
    const added = () => JSON.parse(fs.readFileSync(path.join(ctx.home, 'settings.json'), 'utf8')).marketplaces.second ?? null;
    const state = () => page.evaluate("document.querySelector('[data-testid=market-add]')?.dataset.state ?? null");
    try {
      await clickOn(page, '[data-testid=market-add-open]');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=gallery-add-dialog]')", 5000), 'the dialog did not open');
      assert.equal(await text(page, '[data-testid=gallery-add-dialog] h2'), 'Add a template marketplace');
      assert.equal(await page.evaluate("document.activeElement?.dataset.testid"), 'market-add-source', 'the address has the focus');
      assert.equal(await page.evaluate("document.querySelector('[data-testid=market-add-submit]').disabled"), true, 'nothing to add before it is read');
      await page.type(ctx.second);
      await clickOn(page, '[data-testid=market-add-read]');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=market-add-preview]')", 20000), `not read: ${await text(page, '[data-testid=gallery-add-dialog]')}`);
      // What it is, before anything is added.
      assert.equal(await text(page, '[data-testid=market-add-title]'), 'Second shelf');
      assert.equal(await text(page, '[data-testid=market-add-preview] .oa-gthird'), 'Third-party');
      assert.equal(await text(page, '[data-testid=market-add-from]'), `Says it’s by Team Kits · ${ctx.second} · digest ${await page.evaluate("document.querySelector('[data-testid=market-add-from]').textContent.split('digest ')[1]")}`);
      assert.equal(await text(page, '[data-testid=market-add-about]'), '“Second shelf, for the test.”');
      assert.deepEqual(await page.evaluate("[...document.querySelectorAll('[data-testid=market-add-entries] li')].map(li => li.textContent)"), ['Standup notesBased on Docs · No network access']);
      assert.equal(await page.evaluate("document.querySelector('[data-testid=market-add-name]').value"), 'second');
      assert.equal(await text(page, '[data-testid=market-add-key]'), 'You’d install one as standup@second. The name is used on this computer only.');
      assert.ok(await page.evaluate("!!document.querySelector('[data-testid=market-add-unreviewed]')"), 'no word that it is not reviewed');
      assert.equal(await text(page, '[data-testid=market-add-read]'), 'Read again');
      assert.equal(added(), null, 'reading it added nothing');
      await shots(page, 'templates-add-preview.png');
      // Editing the address puts away what was read until it is read again.
      await clickOn(page, '[data-testid=market-add-source]');
      await page.press('End');
      await page.type('/');
      assert.ok(await page.waitFor("!document.querySelector('[data-testid=market-add-preview]')", 5000), 'the preview stayed for another address');
      assert.equal(await state(), 'idle');
      assert.equal(await page.evaluate("document.querySelector('[data-testid=market-add-submit]').disabled"), true);
      await page.press('Backspace');
      assert.equal(await state(), 'idle', 'the address as read once more: still put away until it is read again');
      await page.press('Enter');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=market-add-preview]')", 20000), 'Enter did not read it again');
      // A name that is not one stops it; the name typed is the one it gets.
      await clickOn(page, '[data-testid=market-add-name]');
      await page.type('!');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=market-add-state][data-state=name-invalid]') !== null", 5000));
      assert.equal(await page.evaluate("document.querySelector('[data-testid=market-add-submit]').disabled"), true);
      await page.press('Backspace');
      assert.equal(await page.evaluate("document.querySelector('[data-testid=market-add-submit]').disabled"), false);
      await clickOn(page, '[data-testid=market-add-submit]');
      assert.ok(await page.waitFor("!document.querySelector('[data-testid=gallery-add-dialog]')", 20000), `not added: ${await text(page, '[data-testid=gallery-add-dialog]')}`);
      assert.equal(added()?.source.path, ctx.second);
      // It is the source picked, with its entry; its row under the cards.
      assert.ok(await page.waitFor(sourceIs('market:second'), 10000), 'it is not the source picked');
      assert.ok(await page.waitFor(`!!document.querySelector('${card('standup@second')}')`, 20000), 'its entry is not shown');
      assert.equal(await text(page, '[data-gallery-market=second] h3'), 'Second shelf');
      assert.equal(new Map(await sources(page)).get('market:second'), 1);
      assert.ok(await page.waitFor("!!document.querySelector('[data-gallery-market-row=second]')", 5000), 'not listed under the cards');
      assert.ok(await page.waitFor("document.querySelector('.oa-toast-text')?.textContent === 'Added Second shelf, with 1 template.'", 5000), `no word that it was added: ${await text(page, '.oa-toast-text')}`);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('the tiles are the built-in types; an installed template is on the Templates shelf and opens its details; Settings → Types links to Templates', T, async () => {
    const deck = `[data-testid=home-templates] ${card('local:memo-deck')}`;
    const page = await ctx.browser.load(`${ctx.daemon.origin}/`, { ready: `!!document.querySelector('${deck}')`, ignore: IGNORE });
    try {
      const tiles = await page.evaluate("[...document.querySelectorAll('.oa-tiles .oa-tile')].map(b => b.dataset.type ?? b.dataset.testid)");
      assert.equal(tiles.includes('memo-deck'), false, `a template among the tiles: ${tiles}`);
      assert.equal(tiles.includes('tile-browse'), false, `Browse all templates → stands for the tile: ${tiles}`);
      // The shelf: its title, how many are installed (no official marketplace here), and the template a third party's.
      assert.equal(await text(page, '#oa-home-templates-title'), 'Templates');
      assert.match(await text(page, '[data-testid=home-templates-count]'), /^\d+ installed$/);
      assert.equal(await page.evaluate(`document.querySelector('${deck}').dataset.shelf`), 'installed');
      assert.equal(await text(page, `${deck} .oa-gcard-name`), 'Memo deck');
      assert.equal(await text(page, `${deck} [data-testid=gallery-card-standing]`), 'Installed');
      assert.equal(await page.evaluate(`!!document.querySelector('${deck} [data-testid=template-official]')`), false, 'a third party’s is not Official');
      assert.equal(await page.evaluate(`document.querySelector('${deck} [data-testid=template-use]').getAttribute('aria-label')`), 'Use Memo deck');
      // Its own icon (the daemon's type.icon).
      const icon = `${deck} img.oa-shelf-img`;
      assert.ok(await page.waitFor(`document.querySelector('${icon}')?.naturalWidth > 0`, 10000), "the template's card shows no icon of its own");
      assert.equal(await page.evaluate(`document.querySelector('${icon}').getAttribute('src')`), '/api/open-artifacts.type.icon?id=memo-deck');
      assert.equal(await text(page, '[data-testid=home-templates-end]'), 'Browse all templates');
      await shots(page, 'templates-shelf.png');
      // It asks for nothing to start with, so its card opens its details: the team marketplace's entry it was installed from.
      await clickOn(page, `${deck} .oa-shelf-open`);
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail] [data-gallery-detail]')?.dataset.galleryDetail === 'memo-deck@team'", 20000), 'the card did not open its details');
      await clickOn(page, '[data-testid=gallery-detail-close]');
      await clickOn(page, '[data-testid=tab-artifacts]');
      assert.ok(await page.waitFor(`!!document.querySelector('${deck}')`, 10000), 'not back on the home page');
      await clickOn(page, '[data-testid=home-templates-end]');
      assert.ok(await page.waitFor(GALLERY, 10000), 'Browse all templates did not open Templates');
      assert.equal(await address(page), '/#templates');
      await clickOn(page, '[data-testid=tab-settings]');
      await clickOn(page, '.oa-set-nav-item[data-section=types]');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=types-gallery-link]')", 10000), 'no link to Templates');
      assert.equal(await page.evaluate("!!document.querySelector('[data-connected-sites]')"), false, "the sites' types are in Templates now");
      await clickOn(page, '[data-testid=types-gallery-link] button');
      assert.ok(await page.waitFor(GALLERY, 10000));
      // An address naming a card opens it; the first name of the view's address too.
      await page.evaluate("location.hash = '#gallery/weekly%40team'");
      assert.ok(await page.waitFor("document.querySelector('[data-testid=gallery-detail] [data-gallery-detail]')?.dataset.galleryDetail === 'weekly@team'", 10000), 'the address did not open the card');
      assert.ok(await page.waitFor("location.hash === '#templates/weekly%40team'", 5000), 'the address is written as #templates');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it("a page in Chinese shows a template's Chinese words", T, async () => {
    const zh = await launch({ width: 1200, height: 900, args: ['--lang=zh-CN', '--accept-lang=zh-CN'] });
    try {
      const page = await zh.load(`${ctx.daemon.origin}/#templates`, { ready: `!!document.querySelector('${card('memo-deck@team')}')`, ignore: IGNORE });
      assert.equal(await text(page, '[data-testid=tab-gallery]'), '模板库');
      assert.equal(await text(page, `${card('memo-deck@team')} .oa-gcard-name`), '备忘演示');
      assert.equal(await text(page, `${card('memo-deck@team')} .oa-gcard-line`), '用团队风格把备忘录做成五页幻灯片。');
      assert.equal(await text(page, `${card('weekly@team')} .oa-gcard-name`), 'Weekly report', 'no Chinese words: its own');
      assert.equal(await text(page, '[data-gallery-category=presentations]'), '演示与汇报');
      // The home page's shelf and the heading over the artifacts say it in Chinese too.
      await clickOn(page, '[data-testid=tab-artifacts]');
      const deck = `[data-testid=home-templates] ${card('local:memo-deck')}`;
      assert.ok(await page.waitFor(`!!document.querySelector('${deck}')`, 10000), 'no shelf on the home page');
      assert.equal(await text(page, '#oa-home-templates-title'), '模板');
      assert.match(await text(page, '[data-testid=home-templates-count]'), /^已安装 \d+ 个$/);
      assert.equal(await text(page, `${deck} .oa-gcard-name`), '备忘演示');
      assert.equal(await text(page, `${deck} .oa-shelf-line`), '用团队风格把备忘录做成五页幻灯片。');
      assert.equal(await text(page, `${deck} [data-testid=gallery-card-standing]`), '已安装');
      assert.equal(await text(page, '#oa-home-artifacts-title'), '我的作品');
      assert.deepEqual(page.problems, []);
      await page.close();
    } finally {
      await zh.close();
    }
  });
});
