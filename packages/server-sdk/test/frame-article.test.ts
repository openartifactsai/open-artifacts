/**
 * A page's `article` and `export` (frame/article-action.ts): a page without one marked element is refused by its source,
 * with no Chrome; a site refuses both. With Chrome on this computer: the part as the page's scripts leave it, once it
 * is no longer `aria-busy`, its pictures as files, what its attributes say, and what cannot go along, by name.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { SendArticle, SendDocFacts } from '@openartifactsai/protocol';
import { WorkspaceDirectory } from '@openartifactsai/protocol/workspace-files';
import { frameActions, mountFrameSite } from '../src/frame/index.ts';
import { setArticleWaitForTests } from '../src/frame/article-action.ts';
import type { ArticleReport } from '../src/frame/article.ts';
import { localPageActions } from '../src/frame/capture-action.ts';
import { localFrameActions } from '../src/frame/snapshot-action.ts';
import { TypeServer } from '../src/index.ts';
import { findChrome, startSharedChrome, type SharedChrome } from '../src/snapshot.ts';

const SECRET = 'test-secret-0123456789';
const CHROME = findChrome();
const WITH_CHROME = { skip: CHROME ? false : 'no Chrome, Chromium or Edge on this computer' };
const UPLOAD = '0123456789abcdef0123456789abcdef';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
/** The same picture as another file. */
const COVER = Buffer.concat([PNG, Buffer.from('cover')]);

const page = (body: string, attributes = ''): string => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Page</title></head><body><nav id="nav">Menu</nav>${body.replace('<main', `<main data-oa-article ${attributes}`)}</body></html>`;

// A listing of actions keeps 200 characters of each title: a longer one reaches the agent cut in mid-word.
it('says what article and export do in words a listing keeps whole', () => {
  for (const name of ['article', 'export']) {
    const title = localPageActions[name]!.title ?? '';
    assert.ok(title.length > 0 && title.length <= 200, `${name}: ${title.length} characters`);
  }
});

describe('a page’s article part', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'open-artifacts-frame-article-'));
  const typeDir = join(tmp, 'page');
  let server: TypeServer;
  let sharedChrome: SharedChrome | null = null;
  let made = 0;

  before(async () => {
    if (CHROME) sharedChrome = await startSharedChrome(CHROME);
    mkdirSync(typeDir);
    writeFileSync(join(typeDir, 'artifact-type.json'), JSON.stringify({ name: 'Page', openArtifacts: { style: 'page' } }));
    writeFileSync(join(typeDir, 'SKILL.md'), '---\nname: page\ndescription: test\n---\n');
    server = new TypeServer({ mountSite: (root, ctx) => mountFrameSite(root, { ...ctx, typeDir, page: true }), actions: localPageActions, type: 'page', port: 0, secret: SECRET, idleMs: 0, contentHosts: true, log: () => undefined });
    await server.listen();
  });
  after(async () => {
    setArticleWaitForTests(undefined);
    await sharedChrome?.close();
    server.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });

  const post = async (path: string, body: unknown): Promise<{ status: number; json: any }> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const reply = await fetch(`http://127.0.0.1:${server.port}/__open-artifacts/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: reply.status, json: await reply.json() };
  };
  /** A page artifact with these files, and its actions. */
  async function pageOf(html: string | null, files: Record<string, string | Buffer> = {}) {
    const id = `art_article${String(++made).padStart(3, '0')}`;
    const root = join(tmp, id);
    mkdirSync(join(root, 'img'), { recursive: true });
    mkdirSync(join(root, '_blobs'));
    mkdirSync(join(root, '_agent'));
    writeFileSync(join(root, '.artifact.json'), JSON.stringify({ id, type: 'page', capabilities: {} }));
    if (html !== null) writeFileSync(join(root, 'index.html'), html);
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(root, name), bytes);
    const opened = await post('open', { id, root, title: 'The artifact' });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    return { root, call: (name: string, args: Record<string, unknown> = {}) => post(`actions/${name}`, { id, args }) };
  }

  it('only a page type’s host on this computer has them; a site refuses both, unlisted', () => {
    for (const name of ['article', 'export']) {
      assert.equal(frameActions[name]!.hidden, true);
      assert.throws(() => void frameActions[name]!.run({} as never, {}), { code: 'unsupported' });
      assert.equal(localFrameActions[name], frameActions[name]);
      assert.equal(localPageActions[name]!.hidden, undefined);
      assert.equal(localPageActions[name]!.effect, 'read');
    }
  });

  it('a page without exactly one marked element is unsupported, by its source, without a browser', async () => {
    const before = process.env.OPEN_ARTIFACTS_CHROME;
    process.env.OPEN_ARTIFACTS_CHROME = join(tmp, 'no-such-browser');
    try {
      for (const html of [null, '<!doctype html><p>x</p><script>document.querySelector("[data-oa-article]")</script>', page('<main></main><main></main>').replace('<main></main>', '<main data-oa-article></main>')]) {
        const { call } = await pageOf(html);
        for (const [name, args] of [['article', {}], ['export', { facts: true }], ['export', { format: 'article' }]] as const) {
          const { status, json } = await call(name, args);
          assert.deepEqual([status, json.code], [400, 'unsupported'], JSON.stringify(json));
        }
      }
      // One with a part needs the browser, and that is another answer.
      const { call } = await pageOf(page('<main>x</main>'));
      assert.equal((await call('article')).json.code, 'no_browser');
      assert.equal((await call('export', { format: 'pdf' })).json.code, 'invalid_argument');
    } finally {
      if (before === undefined) delete process.env.OPEN_ARTIFACTS_CHROME;
      else process.env.OPEN_ARTIFACTS_CHROME = before;
    }
  });

  // Written by a script, a while after the page has loaded.
  const WRITTEN = page(
    '<main><p>old</p></main><script>addEventListener("load", () => setTimeout(() => { const part = document.querySelector("[data-oa-article]");' +
      `part.innerHTML = '<!-- note --><p class="lead" id="first">你好 &amp; hello</p><img src="img/a.png"><section style="height:10px"></section>` +
      `<svg viewBox="0 0 10 10"><image href="/_blob/${UPLOAD}" width="5" height="5"></image><image href="https://mmbiz.qpic.cn/x/0"></image><rect><animateTransform attributeName="transform" type="rotate" values="0;9" dur="1s"></animateTransform></rect></svg>';` +
      'part.querySelector("section").style.backgroundImage = "url(img/a.png)"; part.removeAttribute("aria-busy"); }, 600)); </script>',
    'aria-busy="true" data-title="A title" data-cover="img/%E5%B0%81 面.png"',
  );
  const FILES = { 'img/a.png': PNG, 'img/封 面.png': COVER, [`_blobs/${UPLOAD}`]: COVER, [`_blobs/${UPLOAD}.json`]: JSON.stringify({ id: UPLOAD, size: COVER.length, contentType: 'image/png', sha256: 'x' }) };

  it('article waits for the scripts and says what the part holds', WITH_CHROME, async () => {
    const { call } = await pageOf(WRITTEN, FILES);
    const { status, json } = await call('article');
    assert.equal(status, 200, JSON.stringify(json));
    const report = json.article as ArticleReport;
    assert.equal(report.pictures, 3);
    assert.equal(report.characters, '你好 & hello'.length);
    assert.deepEqual(report.counts, { svg: 1, animate: 0, animateTransform: 1, animateMotion: 0, set: 0, image: 2 });
    assert.deepEqual(report.problems.map(({ code, severity }) => `${severity} ${code}`).sort(), ['warning class', 'warning id']);
  });

  it('facts: the title, the first words, the pictures with the cover first', WITH_CHROME, async () => {
    const { call } = await pageOf(WRITTEN, FILES);
    const { json } = await call('export', { facts: true });
    assert.deepEqual(json.facts satisfies SendDocFacts, {
      title: 'A title',
      digest: '你好 & hello',
      tabs: [],
      pictures: [
        { ref: 'file/img/封 面.png', alt: '', w: 1, h: 1 },
        { ref: 'file/img/a.png', alt: '', w: 1, h: 1 },
        { ref: `blob/${UPLOAD}`, alt: '', w: 1, h: 1 },
      ],
      properties: { cover: 'file/img/封 面.png' },
    });
    // Without attributes: the artifact's title, and no cover of its own.
    const plain = await pageOf(page(`<main><p>${'字'.repeat(200)}</p></main>`, 'data-digest=""'));
    const { facts } = (await plain.call('export', { facts: true })).json;
    assert.deepEqual([facts.title, facts.digest, facts.pictures, facts.properties], ['The artifact', '字'.repeat(120), [], undefined]);
  });

  it('the article in a folder: its JSON, its HTML and each picture once', WITH_CHROME, async () => {
    const { root, call } = await pageOf(WRITTEN, FILES);
    const out = join(tmp, 'out');
    const { status, json } = await call('export', { format: 'article', out, title: 'Another', links: 'notes', pictures: { types: ['image/png', 'image/jpeg'], maxBytes: 1_000_000, maxWidth: 2160 }, look: 'styled', markdown: true });
    assert.equal(status, 200, JSON.stringify(json));
    assert.deepEqual([json.out, json.format, json.title, json.notes], [out, 'article', 'Another', undefined]);
    const article = JSON.parse(readFileSync(join(out, 'article.json'), 'utf8')) as SendArticle;
    assert.deepEqual([article.v, article.title, article.digest, article.language, article.characters], [1, 'Another', '你好 & hello', 'zh-CN', 10]);
    assert.equal(
      article.html,
      '<p>你好 &amp; hello</p><img src="oa-picture:p1"><section style="height: 10px; background-image: url(oa-picture:p1);"></section>' +
        '<svg viewBox="0 0 10 10"><image href="oa-picture:p2" width="5" height="5"></image><image href="https://mmbiz.qpic.cn/x/0"></image><rect><animateTransform attributeName="transform" type="rotate" values="0;9" dur="1s"></animateTransform></rect></svg>',
    );
    assert.equal(readFileSync(join(out, 'article.html'), 'utf8'), article.html);
    assert.deepEqual(article.pictures.map(({ name, file, mime, bytes }) => [name, file, mime, bytes]), [['p1', 'pictures/p1.png', 'image/png', PNG.length], ['p2', 'pictures/p2.png', 'image/png', COVER.length]]);
    assert.deepEqual(readFileSync(join(out, 'pictures', 'p2.png')), COVER);
    // Without `out`, where no page is served from.
    assert.equal((await call('export', { format: 'article' })).json.out, join(root, '_agent', 'article'));
    assert.ok(existsSync(join(root, '_agent', 'article', 'article.json')));
  });

  it('a picture that cannot go along stops the export by its name; what WeChat does not keep is a note to it alone', WITH_CHROME, async () => {
    const { call } = await pageOf(page('<main><img src="img/a.png"><img src="img/b.svg"></main>'), { 'img/a.png': PNG, 'img/b.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    const drawn = (await call('export', { format: 'article' })).json;
    assert.deepEqual([drawn.code, /img\/b\.svg/.test(drawn.message)], ['invalid_argument', true], JSON.stringify(drawn));
    assert.equal((await call('export', { format: 'article', pictures: { types: ['image/png'], maxBytes: 10 } })).json.code, 'too_large');
    // A file under `_agent/` is there, and is no picture of the page.
    const gone = await pageOf(page('<main><img src="img/gone.png"><img src="_agent/x.png"></main>'), { '_agent/x.png': PNG });
    assert.match((await gone.call('export', { format: 'article' })).json.message, /img\/gone\.png/);
    assert.deepEqual((await gone.call('article')).json.article.problems.map(({ code, count }: { code: string; count: number }) => [code, count]), [['picture_missing', 2]]);

    const filtered = await pageOf(page('<main><svg><filter id="f"></filter><rect filter="url(#f)"></rect></svg></main>'));
    assert.equal((await filtered.call('export', { format: 'article', links: 'notes' })).json.notes.length, 1);
    assert.equal((await filtered.call('export', { format: 'article', links: 'keep' })).json.notes, undefined);
  });

  it('out stays in the workspace of an artifact confined to one', WITH_CHROME, async () => {
    const work = join(tmp, 'work');
    const root = join(work, 'one');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.artifact.json'), JSON.stringify({ id: 'art_confined0001', type: 'page', capabilities: {} }));
    writeFileSync(join(root, 'index.html'), page('<main><p>x</p></main>'));
    const workspace = new WorkspaceDirectory(work);
    const opened = await post('open', { id: 'art_confined0001', root: join(workspace.root, 'one'), title: 'One', workspaceDirectory: workspace.identity });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    const write = (out: string) => post('actions/export', { id: 'art_confined0001', args: { format: 'article', out } });
    const outside = join(tmp, 'elsewhere');
    assert.notEqual((await write(outside)).status, 200);
    assert.equal(existsSync(outside), false);
    const inside = join(workspace.root, 'sent');
    assert.equal((await write(inside)).json.out, inside);
    assert.ok(existsSync(join(inside, 'article.json')));
  });

  it('an empty part is not sent: what makes the article emptied it, and the facts still answer', WITH_CHROME, async () => {
    const { root, call } = await pageOf(page('<main><p>old</p></main><script>const part = document.querySelector("main"); part.replaceChildren(); part.dataset.title = "From the script"; part.removeAttribute("aria-busy");</script>', 'aria-busy="true"'));
    const { code, message } = (await call('export', { format: 'article' })).json;
    assert.deepEqual([code, /empty/.test(message)], ['invalid_argument', true]);
    assert.equal(existsSync(join(root, '_agent', 'article')), false);
    assert.deepEqual((await call('article')).json.article.problems.map((problem: { code: string }) => problem.code), ['empty', 'no_cover']);
    assert.deepEqual((await call('export', { facts: true })).json.facts, { title: 'From the script', digest: '', tabs: [], pictures: [] });
  });

  it('a part that stays busy, or that a script takes away, fails and says so', WITH_CHROME, async () => {
    setArticleWaitForTests(700);
    const busy = await pageOf(page('<main>half</main>', 'aria-busy="true"'));
    const answer = (await busy.call('article')).json;
    assert.deepEqual([answer.code, /aria-busy/.test(answer.message)], ['failed', true], JSON.stringify(answer));
    const gone = await pageOf(page('<main>x</main><script>document.querySelector("main").remove()</script>'));
    assert.match((await gone.call('export', { facts: true })).json.message, /took the element/);
  });
});
