/**
 * The worker's half of the library page: the page's frame has no network (Orca closes it), so its calls come here and go
 * to the daemon on this computer. The daemon's token stays in this process: the page names a route and gets the answer.
 *
 * Only the routes in {@link PAGE_ROUTES} go on, each with its method: the ones the library page uses, as the DSH plugin
 * and Open Artifacts Desktop forward them. Everything from outside is passed in (`deps`), so the tests run it alone.
 */
import { FOLDER_ROUTES, SETTINGS_ROUTES } from '@openartifactsai/library-page/library';
import { LIBRARY_ROUTES, REPLICA_ROUTES } from '@openartifactsai/protocol';
import {
  ANSWER_MAX,
  ANSWER_PART_BYTES,
  HOLD_MS,
  PICTURES_MAX,
  UPLOAD_PART_BYTES,
  type CallAnswer,
  type CallFailure,
  type CallRequest,
  type EventCursor,
  type EventsAnswer,
  type PartAnswer,
  type Picture,
  type PictureRequest,
  type PicturesAnswer,
  type UploadPart,
} from './wire.ts';

type Method = 'GET' | 'POST';
const R = LIBRARY_ROUTES;

/** A type's own icon, for an `<img>` (the daemon's `TYPE_ICON_ROUTE`). */
const TYPE_ICON = 'type.icon';

/** Every route the page may call (`/api/open-artifacts.<name>`), with its methods. */
export const PAGE_ROUTES: ReadonlyMap<string, readonly Method[]> = new Map<string, readonly Method[]>([
  ...Object.entries({ ...FOLDER_ROUTES, ...SETTINGS_ROUTES }).map(([name, method]): [string, Method[]] => [name, [method]]),
  ...[R.artifacts, R.artifact, R.types, R.harnesses, R.sessionModels, R.folders, R.runtimeChangelog, R.thumbnail, TYPE_ICON].map((name): [string, Method[]] => [name, ['GET']]),
  ...[
    R.open, R.update, R.delete, R.restore, R.duplicate, R.create, R.source, R.assign, R.start, R.import, R.designSystemsDefault,
    R.foldersCreate, R.foldersUpdate, R.foldersDelete, R.foldersMove, REPLICA_ROUTES.mode,
  ].map((name): [string, Method[]] => [name, ['POST']]),
  // `GET` how a copy stands, `POST` syncs it.
  [REPLICA_ROUTES.status, ['GET', 'POST']],
]);

/** The routes that answer a picture. */
const PICTURE_ROUTES: ReadonlySet<string> = new Set([R.thumbnail, TYPE_ICON, 'marketplaces.image']);

/** The largest body the page sends, in bytes: a start form's file, or a template's ZIP in base64. */
export const UPLOAD_MAX_BYTES = 48 * 1024 * 1024;
/** How long an answer, its parts or an unfinished body are kept for the page to ask for, ms. */
const KEEP_MS = 3 * 60_000;
/** How long one picture is waited for before the others go without it, ms. */
const PICTURE_MS = 8_000;
/** The most events kept for a page that reads them late; past it the page reads its list again. */
const EVENTS_MAX = 400;
/** How long the daemon's stream is kept open with no page asking for its events, ms. */
const IDLE_MS = 90_000;

/** The daemon, as `daemon.json` names it. */
interface Daemon {
  url: string;
  token: string;
}

export interface LibraryDeps {
  /** The daemon that runs now, or null (harness-kit's `readDaemon`). */
  readDaemon(): Promise<Daemon | null>;
  log?(line: string): void;
  fetch?: typeof fetch;
  timing?: Partial<typeof LIBRARY_TIMING>;
}

/** Timings, ms; tests shorten them. */
export const LIBRARY_TIMING = Object.freeze({
  hold: HOLD_MS,
  /** How long events gather before they go to the page: an agent's edits come in bursts. */
  gather: 500,
  /** How long after the stream broke, or would not open, it is tried again. */
  reopen: 1_000,
  idle: IDLE_MS,
  keep: KEEP_MS,
  picture: PICTURE_MS,
});

interface Answered {
  status: number;
  type: string;
  bytes: Buffer;
}

const failure = (failed: CallFailure, message: string): { failed: CallFailure; message: string } => ({ failed, message });
const words = (error: unknown): string => String((error as Error)?.message ?? error ?? 'unknown error');
const textual = (type: string): boolean => /^(?:application\/json|text\/)/i.test(type);

/** The page's calls, answered with the daemon's Library API. */
export function createLibrary(deps: LibraryDeps) {
  const timing = { ...LIBRARY_TIMING, ...deps.timing };
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  let closed = false;
  let ids = 0;
  const newId = () => `${Date.now().toString(36)}-${(++ids).toString(36)}`;

  // ---- the daemon ----

  let known: Promise<Daemon | null> | null = null;
  /** The daemon, read once; read again when what was known did not work (`stale`): it may have restarted elsewhere. */
  function daemon(stale?: Promise<Daemon | null>): Promise<Daemon | null> {
    if (known === null || known === stale) {
      const read: Promise<Daemon | null> = deps.readDaemon().then(
        (found) => {
          // None now: the next call looks again.
          if (!found && known === read) known = null;
          return found;
        },
        () => {
          if (known === read) known = null;
          return null;
        },
      );
      known = read;
    }
    return known;
  }

  interface Sent {
    route: string;
    method: Method;
    query?: Record<string, string>;
    body?: string | Buffer<ArrayBuffer>;
    type?: string;
    signal?: AbortSignal;
  }

  /** One request to the daemon; null when none runs. */
  async function send({ route, method, query, body, type, signal }: Sent): Promise<Response | null> {
    const attempt = (at: Daemon) => {
      const url = new URL(`/api/open-artifacts.${route}`, at.url);
      for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
      return doFetch(url, {
        method,
        headers: { Authorization: `Bearer ${at.token}`, ...(body !== undefined ? { 'Content-Type': type || 'application/json' } : {}) },
        ...(body !== undefined ? { body } : {}),
        ...(signal ? { signal } : {}),
      });
    };
    const first = daemon();
    const at = await first;
    if (!at) return null;
    let refused: Response | null = null;
    try {
      const response = await attempt(at);
      if (response.status !== 401 && response.status !== 403) return response;
      refused = response;
    } catch (error) {
      // A write may have been taken before the connection broke: only one that never connected goes again.
      if (signal?.aborted || (method === 'POST' && (error as { cause?: { code?: string } })?.cause?.code !== 'ECONNREFUSED')) throw error;
    }
    const again = await daemon(first);
    if (!again) return refused;
    // The same daemon, which refused the call itself.
    if (refused && again.url === at.url && again.token === at.token) return refused;
    return attempt(again);
  }

  // ---- what is kept for the page to ask for ----

  interface Kept<T> {
    value: T;
    at: number;
  }
  const running = new Map<string, Kept<Promise<Answered | null>>>();
  const answers = new Map<string, Kept<{ bytes: Buffer; left: Set<number> }>>();
  const uploads = new Map<string, Kept<{ parts: (Buffer | undefined)[]; bytes: number }>>();
  let sweeping: ReturnType<typeof setInterval> | null = null;

  function keep<T>(store: Map<string, Kept<T>>, id: string, value: T): void {
    store.set(id, { value, at: Date.now() });
    sweeping ??= setInterval(sweep, Math.max(1_000, timing.keep / 4));
    sweeping.unref?.();
  }
  function sweep(): void {
    for (const store of [running, answers, uploads] as Map<string, Kept<unknown>>[]) {
      for (const [id, kept] of store) if (Date.now() - kept.at >= timing.keep) store.delete(id);
    }
    if (sweeping && !running.size && !answers.size && !uploads.size) {
      clearInterval(sweeping);
      sweeping = null;
    }
  }

  // ---- calls ----

  /** The answer in the shape the page takes: text that fits, else parts. */
  function shaped({ status, type, bytes }: Answered): CallAnswer {
    if (textual(type) && bytes.length <= ANSWER_MAX) {
      const text = bytes.toString('utf8');
      // Orca measures the message it sends on, where quotes and line ends are escaped.
      if (Buffer.byteLength(JSON.stringify(text)) <= ANSWER_MAX) return { status, type, text };
    }
    if (!bytes.length) return { status, type, text: '' };
    const id = newId();
    const parts = Math.ceil(bytes.length / ANSWER_PART_BYTES);
    keep(answers, id, { bytes, left: new Set(Array.from({ length: parts }, (_, part) => part)) });
    return { status, type, id, parts };
  }

  /** The answer once it is there, else that it still runs. */
  async function held(id: string, work: Promise<Answered | null>): Promise<CallAnswer> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((done) => {
      timer = setTimeout(() => done('late'), timing.hold);
    });
    try {
      const out = await Promise.race([work, late]);
      if (out === 'late') {
        keep(running, id, work);
        return { pending: id };
      }
      running.delete(id);
      return out ? shaped(out) : failure('no-daemon', 'Open Artifacts is not running.');
    } catch (error) {
      running.delete(id);
      return failure('failed', words(error));
    } finally {
      clearTimeout(timer);
    }
  }

  async function call(input: unknown): Promise<CallAnswer> {
    const asked = (input ?? {}) as Partial<CallRequest>;
    const route = String(asked.route ?? '');
    const method: Method = asked.method === 'POST' ? 'POST' : 'GET';
    if (!PAGE_ROUTES.get(route)?.includes(method)) return failure('refused', `The library page does not call ${method} ${route || '(nothing)'}.`);
    let body: string | Buffer<ArrayBuffer> | undefined;
    if (method === 'POST') {
      if (typeof asked.upload === 'string') {
        const whole = taken(asked.upload);
        if (!whole) return failure('expired', 'The file did not arrive whole. Try again.');
        body = whole;
      } else body = typeof asked.body === 'string' ? asked.body : '{}';
    }
    if (route === R.import && !onlyLink(body)) return failure('refused', 'The library page imports from a link only.');
    const work = (async (): Promise<Answered | null> => {
      const response = await send({ route, method, query: strings(asked.query), ...(body !== undefined ? { body, type: String(asked.type || 'application/json') } : {}) });
      if (!response) return null;
      return { status: response.status, type: response.headers.get('content-type') ?? '', bytes: Buffer.from(await response.arrayBuffer()) };
    })();
    // Asked for again later, or never: a failure is not unhandled.
    work.catch(() => undefined);
    return held(newId(), work);
  }

  async function wait(input: unknown): Promise<CallAnswer> {
    const id = String((input as { id?: unknown })?.id ?? '');
    const kept = running.get(id);
    return kept ? held(id, kept.value) : failure('expired', 'The answer is gone.');
  }

  function part(input: unknown): PartAnswer {
    const { id, part: index } = (input ?? {}) as { id?: unknown; part?: unknown };
    const kept = answers.get(String(id ?? ''));
    const at = Number(index);
    if (!kept || !Number.isInteger(at) || at < 0 || at * ANSWER_PART_BYTES >= kept.value.bytes.length) return failure('expired', 'The answer is gone.');
    kept.at = Date.now();
    kept.value.left.delete(at);
    if (!kept.value.left.size) answers.delete(String(id));
    return { data: kept.value.bytes.subarray(at * ANSWER_PART_BYTES, (at + 1) * ANSWER_PART_BYTES).toString('base64') };
  }

  // ---- bodies in parts ----

  function upload(input: unknown): { ok: true } | { failed: CallFailure; message: string } {
    const { id, part: index, parts, data } = (input ?? {}) as Partial<UploadPart>;
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || typeof data !== 'string') return failure('refused', 'not a part of a file');
    if (!Number.isInteger(parts) || parts! < 1 || parts! * UPLOAD_PART_BYTES > UPLOAD_MAX_BYTES + UPLOAD_PART_BYTES) return failure('refused', 'The file is too large.');
    if (!Number.isInteger(index) || index! < 0 || index! >= parts!) return failure('refused', 'not a part of a file');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > UPLOAD_PART_BYTES) return failure('refused', 'not a part of a file');
    let kept = uploads.get(id);
    if (!kept) {
      keep(uploads, id, { parts: new Array<Buffer | undefined>(parts!).fill(undefined), bytes: 0 });
      kept = uploads.get(id)!;
    }
    if (kept.value.parts.length !== parts) return failure('refused', 'not a part of this file');
    kept.at = Date.now();
    kept.value.bytes += bytes.length - (kept.value.parts[index!]?.length ?? 0);
    kept.value.parts[index!] = bytes;
    return { ok: true };
  }

  /** The body sent under `id`, once; null when a part is missing. */
  function taken(id: string): Buffer<ArrayBuffer> | null {
    const kept = uploads.get(id);
    uploads.delete(id);
    if (!kept || kept.value.parts.some((bytes) => bytes === undefined)) return null;
    return Buffer.concat(kept.value.parts as Buffer[]);
  }

  // ---- pictures ----

  async function picture(item: PictureRequest): Promise<Picture> {
    if (!PICTURE_ROUTES.has(String(item?.route ?? ''))) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'later'>((done) => {
      timer = setTimeout(() => done('later'), timing.picture);
    });
    const read = (async (): Promise<Picture> => {
      const response = await send({ route: item.route, method: 'GET', query: strings(item.query) });
      const type = response?.headers.get('content-type') ?? '';
      if (!response?.ok || !/^image\//i.test(type)) {
        await response?.body?.cancel().catch(() => undefined);
        return null;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      return bytes.length > ANSWER_PART_BYTES ? 'alone' : { type, data: bytes.toString('base64') };
    })().catch(() => null);
    try {
      return await Promise.race([read, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The pictures asked for, in their order, as many as one answer holds; the rest are asked for again. */
  async function pictures(input: unknown): Promise<PicturesAnswer> {
    const items = ((input as { items?: unknown })?.items ?? []) as PictureRequest[];
    if (!Array.isArray(items)) return failure('refused', 'not a list of pictures');
    if (items.length && !(await daemon())) return failure('no-daemon', 'Open Artifacts is not running.');
    const out: Picture[] = [];
    let size = 0;
    const asked = items.slice(0, PICTURES_MAX);
    for (let at = 0; at < asked.length; at += 6) {
      if (size > ANSWER_MAX * 0.8) break;
      for (const got of await Promise.all(asked.slice(at, at + 6).map(picture))) {
        const room = got !== null && typeof got === 'object' ? got.data.length : 0;
        if (room && size && size + room > ANSWER_MAX) out.push('later');
        else {
          size += room;
          out.push(got);
        }
      }
    }
    while (out.length < items.length) out.push('later');
    return { pictures: out };
  }

  // ---- events ----

  interface Stream {
    /** Counts up each time a stream opens: a cursor of another one may have missed something. */
    number: number;
    open: boolean;
    stop: AbortController | null;
    /** Not tried again before. */
    notBefore: number;
  }
  const stream: Stream = { number: 0, open: false, stop: null, notBefore: 0 };
  let heard: { at: number; data: string }[] = [];
  let count = 0;
  /** Told when an event came, or the stream opened or broke. */
  const waiting = new Set<() => void>();
  let idle: ReturnType<typeof setTimeout> | null = null;
  const tell = () => {
    for (const told of [...waiting]) told();
  };

  /** Opens the daemon's event stream, unless it is open or was just tried. */
  function listen(): void {
    if (closed || stream.stop || Date.now() < stream.notBefore) return;
    const stop = new AbortController();
    stream.stop = stop;
    void (async () => {
      try {
        const response = await send({ route: R.events, method: 'GET', signal: stop.signal });
        if (!response?.ok || !response.body) {
          await response?.body?.cancel().catch(() => undefined);
          return;
        }
        stream.number += 1;
        stream.open = true;
        heard = [];
        tell();
        const decoder = new TextDecoder();
        let text = '';
        const reader = response.body.getReader();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += decoder.decode(chunk.value, { stream: true });
          let end: RegExpExecArray | null;
          while ((end = /\r?\n\r?\n/.exec(text))) {
            const block = text.slice(0, end.index);
            text = text.slice(end.index + end[0].length);
            const data = block
              .split(/\r?\n/)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).replace(/^ /, ''))
              .join('\n');
            if (!data) continue;
            heard.push({ at: ++count, data });
            if (heard.length > EVENTS_MAX) heard.shift();
            tell();
          }
        }
      } catch (error) {
        if (!stop.signal.aborted) deps.log?.(`events: ${words(error)}`);
      } finally {
        if (stream.stop === stop) {
          stream.stop = null;
          stream.open = false;
          stream.notBefore = Date.now() + timing.reopen;
          tell();
        }
      }
    })();
  }

  function unlisten(): void {
    const { stop } = stream;
    stream.stop = null;
    stream.open = false;
    stop?.abort();
  }

  /** Waits for the next event or change of the stream, at most `ms`, or until the page is gone. */
  const next = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((done) => {
      const finish = () => {
        waiting.delete(finish);
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        done();
      };
      const timer = setTimeout(finish, ms);
      waiting.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
    });

  /** What happened since the page's cursor; held while nothing did. */
  async function events(input: unknown, signal?: AbortSignal): Promise<EventsAnswer> {
    if (idle) clearTimeout(idle);
    idle = null;
    const cursor = (input as { cursor?: Partial<EventCursor> | null })?.cursor ?? null;
    const missed = () => heard.length > 0 && Number(cursor?.after) < heard[0]!.at - 1;
    const fresh = () => (cursor && cursor.stream === stream.number ? heard.filter((event) => event.at > Number(cursor.after)) : []);
    const until = Date.now() + timing.hold;
    listen();
    for (;;) {
      const mine = cursor !== null && cursor.stream === stream.number;
      // Opened since the page last asked, or broken: it hears of either at once.
      if (stream.open && !mine) break;
      if (!stream.open && !stream.stop) break;
      if (stream.open && fresh().length) {
        if (timing.gather) await new Promise((done) => setTimeout(done, timing.gather));
        break;
      }
      const left = until - Date.now();
      if (left <= 0 || signal?.aborted || closed) break;
      await next(left, signal);
    }
    if (!waiting.size) {
      idle = setTimeout(unlisten, timing.idle);
      idle.unref?.();
    }
    const mine = cursor !== null && cursor.stream === stream.number && !missed();
    return {
      open: stream.open,
      cursor: { stream: stream.open ? stream.number : (cursor?.stream ?? 0), after: stream.open ? count : Number(cursor?.after ?? 0) },
      again: stream.open && !mine,
      events: stream.open && mine ? fresh().map((event) => event.data) : [],
    };
  }

  return {
    call,
    wait,
    part,
    upload,
    pictures,
    events,
    /** The daemon was started, or is known to have changed: it is read again. */
    forget() {
      known = null;
      stream.notBefore = 0;
    },
    close() {
      closed = true;
      if (idle) clearTimeout(idle);
      if (sweeping) clearInterval(sweeping);
      unlisten();
      tell();
      running.clear();
      answers.clear();
      uploads.clear();
    },
  };
}

export type Library = ReturnType<typeof createLibrary>;

/** The string values of a query. */
function strings(query: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries((query ?? {}) as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/** Whether an import's body names a link and nothing else (the route also takes folders and uploads). */
function onlyLink(body: string | Buffer | undefined): boolean {
  try {
    const value = JSON.parse(String(body)) as Record<string, unknown>;
    return Object.keys(value).length === 1 && typeof value.url === 'string' && /^https?:\/\//i.test(value.url.trim());
  } catch {
    return false;
  }
}
