/**
 * A page's article part (the one element of `index.html` marked `data-oa-article`) for the services an article is sent
 * to: `article` says what it holds and what WeChat would do to it, and `export` writes it out as the docs type's
 * `export` does (`article.json`, its HTML once more as `article.html`, `pictures/`), or answers the facts a send form
 * shows. The text and its rules are article.ts's; here the part is read and its pictures get their files.
 *
 * The part is read as the page draws it: headless Chrome opens the page as the `snapshot` action does (a one-time,
 * read-only visit), waits for its load and until the element is no longer `aria-busy`, and takes its `innerHTML`.
 * Pictures are files of the folder the page itself could load, and its uploads; no other address is ever fetched.
 *
 * Local only, like `capture`: a hosted site's `frameActions` refuses both.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { ARTICLE_MARK, ARTICLE_PICTURE_SCHEME, articleMarks, imageSize, sniffImage } from '@openartifactsai/protocol';
import type { ArticleOptions, SendArticle, SendArticlePicture, SendDocFacts, SendNote } from '@openartifactsai/protocol/send';
import type { ArtifactRef, ServerAction } from '../serve.ts';
import { findChrome, readInnerPage } from '../snapshot.ts';
import { ARTICLE_DIGEST_CHARACTERS, articleAddresses, articleHtml, articleWords, inspectArticle, isEmptyArticle, type PictureFact } from './article.ts';
import { FrameError, staysInside } from './files.ts';
import { FrameSite } from './local.ts';
import { SHELL_READY } from './snapshot-action.ts';

/** How long the page's scripts may go on writing the article after the page has loaded, ms. */
const BUSY_MS = 10_000;
/** Where `export` writes without `out`: not a folder the page is served from. */
const DEFAULT_OUT = '_agent/article';
/** A cover goes to WeChat as a permanent picture, which takes more than one in the text. */
const COVER_MAX_BYTES = 10_000_000;

const EXTENSIONS: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const PICTURE_TYPES = Object.keys(EXTENSIONS);

/** What is read in the page. */
interface ArticlePart {
  html: string;
  title: string;
  digest: string;
  cover: string;
  language: string;
  base: string;
}

/** Run in the page's frame: the article part once it is written, `{busy}` when it is not in time, `{none}` without one. */
const readScript = (waitMs: number): string => `(async () => {
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const until = Date.now() + ${waitMs};
  const find = () => document.querySelector('[${ARTICLE_MARK}]');
  const waits = () => document.readyState !== 'complete' || !find() || find().getAttribute('aria-busy') === 'true';
  while (waits() && Date.now() < until) await sleep(50);
  const part = find();
  if (!part) return { none: true };
  if (waits()) return { busy: true };
  const said = (name) => (part.getAttribute(name) || '').trim();
  return { html: part.innerHTML, title: said('data-title'), digest: said('data-digest'), cover: said('data-cover'), language: part.closest('[lang]')?.lang || '', base: document.baseURI };
})()`;

/** Test hook: a shorter wait for a page that stays busy. */
let busyMs = BUSY_MS;
export function setArticleWaitForTests(ms: number | undefined): void {
  busyMs = ms ?? BUSY_MS;
}

function siteOf(artifact: ArtifactRef): FrameSite {
  if (artifact.site instanceof FrameSite) return artifact.site;
  throw new FrameError('not_found', `${artifact.id} is not open here.`, 404);
}

/** Refuses a page without an article part, by its source: no Chrome starts for one. */
function requireMark(site: FrameSite): void {
  let marks = 0;
  try {
    marks = articleMarks(readFileSync(join(site.root, 'index.html'), 'utf8'));
  } catch {
    // No page yet: no part either.
  }
  if (marks === 1) return;
  throw new FrameError('unsupported', marks ? `index.html has ${marks} elements marked ${ARTICLE_MARK}: exactly one is the article.` : `This page has no article part: no element of index.html is marked ${ARTICLE_MARK}.`, 400, {
    fix: `Mark the one element whose content is the article with ${ARTICLE_MARK}, in index.html itself.`,
  });
}

async function readPart(site: FrameSite): Promise<ArticlePart> {
  requireMark(site);
  const chrome = findChrome();
  if (!chrome) {
    throw new FrameError('no_browser', 'Reading the article of a page needs Chrome, Chromium or Edge on this computer, and none was found.', 400, {
      fix: "Install Google Chrome, or set OPEN_ARTIFACTS_CHROME to a Chromium-based browser's path.",
    });
  }
  const visit = site.beginSnapshot();
  let read: unknown;
  try {
    read = await readInnerPage(chrome, { url: visit.url, width: 1440, height: 900, ready: SHELL_READY, page: { origins: [site.contentOrigin] }, read: readScript(busyMs) });
  } catch (error) {
    throw new FrameError('failed', `The page could not be read: ${error instanceof Error ? error.message : String(error)}`, 500);
  } finally {
    visit.end();
  }
  const part = (read ?? {}) as Partial<ArticlePart> & { none?: boolean; busy?: boolean };
  if (part.busy) {
    throw new FrameError('failed', `The article was not finished ${busyMs / 1000} seconds after the page loaded: it still has aria-busy="true".`, 500, {
      fix: 'Take aria-busy off the element once its content is written, also when writing it fails.',
    });
  }
  if (typeof part.html !== 'string') {
    throw new FrameError('failed', part.none ? `The page's scripts took the element marked ${ARTICLE_MARK} away.` : 'The page did not open, so its article could not be read.', 500, { fix: 'Look at the page with snapshot: its problems say what went wrong.' });
  }
  return part as ArticlePart;
}

/** The pictures of a page's article: what each address leads to, and the file of those that are on this computer. */
class Pictures {
  readonly #site: FrameSite;
  readonly #base: string;
  readonly #facts = new Map<string, { fact: PictureFact; path?: string; ref?: string }>();

  constructor(site: FrameSite, base: string) {
    this.#site = site;
    this.#base = base;
  }

  of(address: string): { fact: PictureFact; path?: string; ref?: string } {
    let found = this.#facts.get(address);
    if (!found) this.#facts.set(address, (found = this.#look(address)));
    return found;
  }

  /** What `data-cover` names: a file of the folder by its relative path, or an upload. */
  cover(named: string): { fact: PictureFact; path?: string; ref?: string } {
    const root = `${this.#site.contentOrigin}/_f/${this.#site.ver}/`;
    return this.of(URL.canParse(named, root) ? new URL(named, root).href : named);
  }

  #look(address: string): { fact: PictureFact; path?: string; ref?: string } {
    if (!URL.canParse(address, this.#base)) return { fact: { kind: 'missing', name: address } };
    const url = new URL(address, this.#base);
    if (url.protocol === 'data:' || url.protocol === 'blob:') return { fact: { kind: 'data' } };
    if (url.origin !== new URL(this.#site.contentOrigin).origin) return { fact: { kind: url.hostname === 'mmbiz.qpic.cn' ? 'there' : 'remote' } };
    const upload = /^\/_blob\/([0-9a-f]{32})$/.exec(url.pathname)?.[1];
    const inFolder = /^\/_f\/[A-Za-z0-9_-]{1,128}\/(.+)$/.exec(url.pathname)?.[1];
    let rel = address;
    let path: string | null = null;
    try {
      if (inFolder) rel = decodeURIComponent(inFolder);
      path = upload ? this.#site.blobs.fileOf(upload) : inFolder ? this.#site.files.resolve(rel) : null;
    } catch {
      // No path: it leads nowhere.
    }
    if (!path) return { fact: { kind: 'missing', name: rel } };
    const bytes = readFileSync(path);
    const name = upload ? `/_blob/${upload}` : rel;
    return { fact: { kind: 'file', name, bytes: bytes.length, mime: sniffImage(bytes) }, path, ref: upload ? `blob/${upload}` : `file/${rel}` };
  }
}

const isPixels = (found: { fact: PictureFact }): boolean => found.fact.kind === 'file' && found.fact.mime !== null;
const firstWords = (text: string): string => [...text].slice(0, ARTICLE_DIGEST_CHARACTERS).join('');

function factsOf(part: ArticlePart, site: FrameSite, title: string): SendDocFacts {
  const pictures = new Pictures(site, part.base);
  const cover = part.cover ? pictures.cover(part.cover) : undefined;
  const usable = cover?.fact.kind === 'file' && cover.fact.mime !== null && cover.fact.bytes <= COVER_MAX_BYTES ? cover.ref : undefined;
  const shown = new Map<string, SendDocFacts['pictures'][number]>();
  for (const found of [...(usable ? [cover!] : []), ...articleAddresses(part.html).map((address) => pictures.of(address))]) {
    if (!isPixels(found) || shown.has(found.ref!)) continue;
    const { w = 0, h = 0 } = imageSize(readFileSync(found.path!)) ?? {};
    shown.set(found.ref!, { ref: found.ref!, alt: '', w, h });
  }
  return {
    title: part.title || title,
    digest: part.digest || firstWords(articleWords(part.html)),
    tabs: [],
    pictures: [...shown.values()],
    ...(usable ? { properties: { cover: usable } } : {}),
  };
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** The options of the article this page can act on, as an action's arguments give them. Its look is the page's own. */
function optionsOf(args: Record<string, unknown>): Pick<ArticleOptions, 'links'> & { types: string[]; maxBytes?: number } {
  const invalid = (message: string): FrameError => new FrameError('invalid_argument', `export: ${message}`);
  const links = args.links ?? 'keep';
  if (links !== 'keep' && links !== 'notes') throw invalid('links is notes or keep.');
  const given = args.pictures ?? {};
  if (typeof given !== 'object' || given === null || Array.isArray(given)) throw invalid('pictures is {types, maxBytes?}.');
  const { types = ['image/png', 'image/jpeg'], maxBytes } = given as { types?: unknown; maxBytes?: unknown };
  if (!Array.isArray(types) || !types.every((type) => PICTURE_TYPES.includes(type as string))) throw invalid(`pictures.types is a list of ${PICTURE_TYPES.join(', ')}.`);
  if (maxBytes !== undefined && !positive(maxBytes)) throw invalid('pictures.maxBytes is a number above 0.');
  return { links, types: types as string[], ...(maxBytes === undefined ? {} : { maxBytes }) };
}

/** Writes the article into `out`. A picture that cannot go along is refused by its name, before anything is written. */
function writeArticle(part: ArticlePart, site: FrameSite, title: string, args: Record<string, unknown>, out: string): SendArticle {
  const options = optionsOf(args);
  if (isEmptyArticle(part.html)) {
    throw new FrameError('invalid_argument', 'The article part of the page is empty, so there is nothing to send.', 400, { fix: 'Look at the page with snapshot: what writes the article may have failed.' });
  }
  const pictures = new Pictures(site, part.base);
  const names = new Map<string, SendArticlePicture & { from: string }>();
  for (const address of articleAddresses(part.html)) {
    const { fact, path } = pictures.of(address);
    const fix = 'The article action lists every picture that cannot go along.';
    if (fact.kind === 'missing') throw new FrameError('invalid_argument', `The picture ${fact.name} is neither a file of the folder nor an upload of the artifact.`, 400, { fix });
    if (fact.kind !== 'file') continue;
    if (!fact.mime || !options.types.includes(fact.mime)) {
      const taken = options.types.map((type) => type.slice('image/'.length).toUpperCase()).join(', ');
      throw new FrameError('invalid_argument', `The picture ${fact.name} cannot be sent: it has to be ${taken}.`, 400, { fix });
    }
    if (options.maxBytes !== undefined && fact.bytes > options.maxBytes) {
      throw new FrameError('too_large', `The picture ${fact.name} is ${(fact.bytes / 1e6).toFixed(2)} MB; at most ${options.maxBytes / 1e6} MB can be sent.`, 413, { fix: 'Make it smaller, or save it as a JPEG.' });
    }
    const bytes = readFileSync(path!);
    const key = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
    const same = [...names.values()].find((picture) => picture.key === key);
    const name = same?.name ?? `p${new Set([...names.values()].map((picture) => picture.name)).size + 1}`;
    const { w = 0, h = 0 } = imageSize(bytes) ?? {};
    names.set(address, { name, key, file: `pictures/${name}.${EXTENSIONS[fact.mime]}`, mime: fact.mime, bytes: bytes.length, alt: '', w, h, from: path! });
  }
  const nameOf = (address: string): string | undefined => {
    const picture = names.get(address);
    return picture && `${ARTICLE_PICTURE_SCHEME}${picture.name}`;
  };
  const html = articleHtml(part.html, { nameOf, links: options.links, language: part.language });
  const distinct = [...new Map([...names.values()].map((picture) => [picture.name, picture])).values()];
  const words = articleWords(html);
  // `notes` is how a service asks that is WeChat or takes what WeChat takes: another keeps what WeChat removes.
  const wrong = options.links === 'notes' && inspectArticle(part.html, (address) => pictures.of(address).fact).problems.some(({ severity }) => severity === 'error');
  const notes: SendNote[] = wrong ? [{ code: 'warning', what: 'WeChat does not keep everything in this article. The article action of the page lists what.', count: 1 }] : [];
  const made: SendArticle = {
    v: 1,
    title: (typeof args.title === 'string' && args.title.trim()) || part.title || title,
    digest: part.digest || firstWords(words),
    language: part.language || 'en',
    html,
    characters: [...words].length,
    pictures: distinct.map(({ from: _, ...picture }) => picture),
    notes,
  };
  mkdirSync(join(out, 'pictures'), { recursive: true });
  for (const { file, from } of distinct) writeFileSync(join(out, file), readFileSync(from));
  writeFileSync(join(out, 'article.html'), html);
  writeFileSync(join(out, 'article.json'), `${JSON.stringify(made, null, 2)}\n`);
  return made;
}

/** The page type's `article`. */
export const articleAction: ServerAction = {
  title: "The page's article part (data-oa-article) as WeChat gets it: {article: {bytes, characters, pictures, counts, problems}}; a problem of severity error is what WeChat removes, refuses or shows broken",
  effect: 'read',
  schema: { type: 'object', properties: {} },
  run: async (artifact) => {
    const site = siteOf(artifact);
    const part = await readPart(site);
    const pictures = new Pictures(site, part.base);
    return { article: inspectArticle(part.html, (address) => pictures.of(address).fact, part.cover ? pictures.cover(part.cover).fact : undefined) };
  },
};

/** The page type's `export`: the docs type's for `facts` and `format: "article"`, the only one a page has. */
export const exportAction: ServerAction = {
  title: "The page's article part for a program that sends it: {format: \"article\", out?} writes article.json, article.html and pictures/ into a folder; {facts: true} answers its title, digest and pictures",
  effect: 'read',
  schema: {
    type: 'object',
    properties: {
      format: { type: 'string', enum: ['article'], description: 'HTML with inline styles and SVG, in a folder with its pictures.' },
      out: { type: 'string', description: `Absolute path of the folder; default <artifact>/${DEFAULT_OUT}.` },
      title: { type: 'string', description: "Its title, when not the page's." },
      links: { type: 'string', enum: ['notes', 'keep'], description: 'Links as a numbered list at the end, or kept.' },
      pictures: { type: 'object', description: 'What its pictures must be: {types, maxBytes?}.' },
      facts: { type: 'boolean', description: 'Answer {facts: {title, digest, tabs, pictures, properties?}} and write nothing.' },
    },
  },
  run: async (artifact, args) => {
    const site = siteOf(artifact);
    requireMark(site);
    const title = artifact.title || site.title;
    if (args.facts === true) return { facts: factsOf(await readPart(site), site, title) };
    if (args.format !== 'article') throw new FrameError('invalid_argument', 'export: format is "article", the only one a page has here; or pass facts: true.');
    if (args.out !== undefined && (typeof args.out !== 'string' || !isAbsolute(args.out))) throw new FrameError('invalid_argument', 'export: out is the absolute path of a folder.');
    const asked = resolve(typeof args.out === 'string' ? args.out : join(site.root, DEFAULT_OUT));
    // Refused outside the workspace, as the docs type's is.
    const out = site.workspace?.resolve(asked) ?? asked;
    if (args.out === undefined && !staysInside(site.root, join(out, 'article.json'))) throw new FrameError('failed', `export: ${DEFAULT_OUT} leaves the artifact folder (a link): remove it and try again.`, 500);
    const { html: _, v: __, notes, ...made } = writeArticle(await readPart(site), site, title, args, out);
    return { out, format: 'article', ...made, ...(notes.length ? { notes } : {}) };
  },
};
