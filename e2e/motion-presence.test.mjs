// The light the agent's changes cast in the Motion editor, with the presence effects turned on: on the bakery film,
// a waiting agent (`wait`) whose writes (`write-db`) are the host's sign it is at work. A change to the scene on show
// is held over the stage, then revealed; its card on the timeline lights up. Without WebGL 2 nothing is drawn and the
// change shows as before. On an empty film the agent is making, the picture's place fills with grain and the empty
// timeline with a swell of colour.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch as launchBrowser, screenshots } from './lib/browser.mjs';
import { cli } from './lib/cli.mjs';
import { agentIs } from './lib/editor.mjs';
import { until } from './lib/http.mjs';
import { browserOff, install, removeTmp, repoRoot, tmpDir, typePath } from './lib/target.mjs';

const TYPE = 'motion';
const T = { timeout: 120_000 };
const browserSkip = browserOff || !findChrome();
const tools = { presenceEffects: true };
const launch = (options) => launchBrowser({ ...options, initialStorage: { 'open-artifacts.video.flags': JSON.stringify(tools) } });
const READY = `document.querySelector('[data-video-transport] button[aria-label="Play"], [data-video-transport] button[aria-label="Pause"]')`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NO_WEBGL2 = `{
  const own = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return kind === 'webgl2' ? null : own.call(this, kind, ...rest); };
}`;

function skip() {
  const dir = typePath(TYPE);
  const missing = ['SKILL.md', 'scripts/cli.mjs', 'scripts/editors/motion/index.html'].filter((f) => !fs.existsSync(path.join(dir, f)));
  return missing.length ? `${TYPE} is not built (npm run build): no ${missing.join(', ')}` : false;
}

const docPath = (root, doc) => path.join(root, 'db', `${doc}.json`);
const readDoc = (root, doc) => JSON.parse(fs.readFileSync(docPath(root, doc), 'utf8'));

/** Whether the canvas `selector` names shows and has anything drawn on it. */
const painted = (selector) => `(() => {
  const canvas = document.querySelector(${JSON.stringify(selector)});
  if (!canvas || canvas.style.display === 'none' || canvas.width === 0 || canvas.height === 0) return false;
  const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 0) return true;
  return false;
})()`;
const shows = (selector) => `(document.querySelector(${JSON.stringify(selector)})?.dataset.shows ?? '')`;

describe(`${TYPE} the agent's presence on the stage and timeline`, { skip: skip() || (browserSkip && 'no Chrome') }, () => {
  let run, root, url, browser, page, waiter;
  const shots = screenshots();
  const fixture = path.join(repoRoot, 'test-artifacts', 'motion', 'bakery', 'db');
  const write = async (writes) => {
    const wrote = await run.run(['write-db', root, JSON.stringify(writes)]);
    assert.equal(wrote.code, 0, wrote.stdout + wrote.stderr);
  };
  /** Waits out any turn, then starts one: a first write outside the film, so the page knows the agent is at work. */
  const startTurn = async (n) => {
    await sleep(4_000);
    await write([{ op: 'set', path: 'notes/turn', data: { v: 1, n } }]);
    await agentIs(page, true);
  };
  const pauseAtStart = async () => {
    if (await page.evaluate(`Boolean(document.querySelector('[data-video-transport] button[aria-label="Pause"]'))`))
      await page.evaluate(`document.querySelector('[data-video-transport] button[aria-label="Pause"]').click()`);
    await page.evaluate(`document.activeElement?.blur?.()`);
    await page.press('Home');
    assert.ok(await page.waitFor(`document.querySelector('[data-video-transport] button[aria-label="Play"]')`, 5_000), 'the film is paused');
  };
  const changeOven = async (mark) => {
    const was = readDoc(root, 'modules/scene-oven.js');
    await write([{ op: 'set', path: 'modules/scene-oven.js', data: { ...was, text: `${was.text}\n// ${mark}` } }]);
  };

  before(async () => {
    const { dir } = install(typePath(TYPE), TYPE);
    const home = tmpDir('motion-presence-home');
    run = cli(dir, { HOME: home, OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('motion-presence-state'), OPEN_ARTIFACTS_USER: 'E2E' });
    root = path.join(tmpDir('motion-presence-film'), 'film');
    fs.cpSync(fixture, path.join(root, 'db'), { recursive: true });
    const { url: publicUrl } = await run.json(['open', root, '--type', TYPE, '--json']);
    url = new URL('index.html', publicUrl).href;
    browser = await launch();
    waiter = await run.start(['wait', root, '--timeout', '600'], { firstLine: false });
  });

  after(async () => {
    waiter?.child.kill();
    await browser?.close();
    await run?.run(['stop']).catch(() => {});
    removeTmp();
  });

  it('holds the scene on show over the stage, reveals the change, and lights its card', T, async () => {
    page = await browser.load(url, { ready: READY });
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
    await pauseAtStart();
    await startTurn(1);
    await changeOven('the agent was here');
    assert.ok(await page.waitFor(`document.querySelector('[data-presence-layer="stage"]')?.dataset.gpu === 'ready' || document.querySelector('[data-presence-layer="stage"]')?.dataset.gpu === 'linking'`, 10_000), 'the GPU canvas is up');
    const card = '[data-presence="scene"][data-presence-of="oven"]';
    assert.ok(await page.waitFor(`${painted(card)}`, 10_000), "the changed scene's card lights up");
    assert.ok(await page.waitFor(`['held', 'reveal'].includes(${shows('[data-presence="stage"]')})`, 15_000), 'the stage holds the picture before the change');
    assert.ok(await page.waitFor(`${shows('[data-presence="stage"]')} === 'reveal' && ${painted('[data-presence="stage"]')}`, 15_000), 'the change is revealed on the stage');
    await shots(page, 'presence-reveal.png');
    assert.ok(await page.waitFor(`${shows('[data-presence="stage"]')} === 'lit'`, 10_000), 'the reveal plays out; the agent is still on the scene, so its light stays');
    assert.ok(await page.waitFor(`document.querySelector('[data-presence="stage"]').style.display === 'none'`, 30_000), 'the turn ends and the stage is clear');
    assert.deepEqual(page.problems, []);
  });

  it('lets the person end the reveal by pressing on the picture', T, async () => {
    await pauseAtStart();
    await startTurn(3);
    await changeOven('and here');
    assert.ok(await page.waitFor(`${shows('[data-presence="stage"]')} === 'reveal'`, 15_000), 'the change is revealed');
    const box = JSON.parse(await page.evaluate(`JSON.stringify(document.querySelector('[data-video-stage]').getBoundingClientRect())`));
    await page.click(box.x + box.width / 2, box.y + box.height / 2);
    assert.ok(await page.waitFor(`!['held', 'reveal', 'landed'].includes(${shows('[data-presence="stage"]')})`, 1_500), 'the reveal ends at once');
    await pauseAtStart();
  });

  it('draws nothing without WebGL 2, and the change still shows', T, async () => {
    await page.close();
    page = await browser.load('about:blank');
    await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: NO_WEBGL2 });
    await page.cdp('Page.navigate', { url });
    assert.ok(await page.waitFor(READY, 60_000), 'the editor opens');
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
    await pauseAtStart();
    await startTurn(2);
    await changeOven('without the GPU');
    assert.ok(await page.waitFor(`document.querySelector('[data-presence-layer="stage"]')?.dataset.gpu === 'none'`, 10_000), 'the page knows it cannot draw them');
    await sleep(3_000);
    assert.equal(await page.evaluate(`[...document.querySelectorAll('[data-presence]')].filter((each) => each.style.display !== 'none').length`), 0, 'no effect shows');
    assert.ok(await until(() => readDoc(root, 'modules/scene-oven.js').text.includes('without the GPU'), 5_000));
    assert.equal(await page.evaluate(`document.querySelector('[data-video-transport] button[aria-label="Play"]') !== null`), true, 'the player works');
    assert.deepEqual(page.problems, []);
  });
});

describe(`${TYPE} placeholders while the agent makes a film`, { skip: skip() || (browserSkip && 'no Chrome') }, () => {
  let run, root, url, browser, page, waiter;
  const shots = screenshots();

  before(async () => {
    const { dir } = install(typePath(TYPE), TYPE);
    const home = tmpDir('motion-presence-new-home');
    run = cli(dir, { HOME: home, OPEN_ARTIFACTS_TYPE_SERVER_HOME: tmpDir('motion-presence-new-state'), OPEN_ARTIFACTS_USER: 'E2E' });
    root = path.join(tmpDir('motion-presence-new-film'), 'film');
    fs.mkdirSync(root, { recursive: true });
    const { url: publicUrl } = await run.json(['open', root, '--type', TYPE, '--json']);
    url = new URL('index.html', publicUrl).href;
    browser = await launch();
    page = await browser.load(url, { ready: `document.querySelector('[data-video-transport]')` });
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
    waiter = await run.start(['wait', root, '--timeout', '110'], { firstLine: false });
  });

  after(async () => {
    waiter?.child.kill();
    await browser?.close();
    await run?.run(['stop']).catch(() => {});
    removeTmp();
  });

  it("fills the picture's place with grain and the empty timeline with a swell of colour", T, async () => {
    await sleep(2_000);
    const wrote = await run.run(['write-db', root, JSON.stringify([{ op: 'set', path: 'notes/turn', data: { v: 1, n: 1 } }])]);
    assert.equal(wrote.code, 0, wrote.stdout + wrote.stderr);
    assert.ok(await page.waitFor(`document.querySelector('[data-presence-waiting-stage]') !== null`, 15_000), "the picture's place shows while the agent works");
    assert.ok(await page.waitFor(`${painted('[data-presence="placeholder"]')} && Number(document.querySelector('[data-presence="placeholder"]').style.opacity) > 0.9`, 15_000), 'grain fills it');
    assert.ok(await page.waitFor(`${painted('[data-presence="bars"]')}`, 10_000), 'a swell crosses the empty timeline');
    await shots(page, 'presence-placeholder.png');
    assert.deepEqual(page.problems, []);
  });

  it('leaves the empty film as it was without WebGL 2', T, async () => {
    await page.close();
    page = await browser.load('about:blank');
    await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: NO_WEBGL2 });
    await page.cdp('Page.navigate', { url });
    assert.ok(await page.waitFor(`document.querySelector('[data-video-transport]')`, 60_000), 'the editor opens');
    const wrote = await run.run(['write-db', root, JSON.stringify([{ op: 'set', path: 'notes/turn', data: { v: 1, n: 2 } }])]);
    assert.equal(wrote.code, 0, wrote.stdout + wrote.stderr);
    assert.ok(await page.waitFor(`document.querySelector('[data-presence-layer="stage"]')?.dataset.gpu === 'none'`, 15_000), 'the page knows it cannot draw them');
    await sleep(1_500);
    assert.equal(await page.evaluate(`document.querySelector('[data-presence-waiting-track]') === null`), true, 'no empty row on the timeline');
    assert.equal(await page.evaluate(`${painted('[data-presence="placeholder"]')}`), false, 'no grain');
    assert.deepEqual(page.problems, []);
  });
});
