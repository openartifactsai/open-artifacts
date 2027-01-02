/**
 * The library page's way to the daemon: its frame has no network, so what would be a request goes to the plugin's worker
 * (`wire.ts`), which answers it from the daemon. {@link createBridge} gives the page a `fetch`, an `EventSource` and a
 * picture reader over that, and keeps below what Orca lets a plugin's panels send.
 *
 * Everything of the browser's and of Orca's is passed in or global in Node too, so the tests run it there.
 */
import {
  ASK,
  ASK_TIMEOUT_MS,
  INLINE_BODY_BYTES,
  PICTURES_MAX,
  UPLOAD_PART_BYTES,
  type CallAnswer,
  type CallFailure,
  type CallRequest,
  type EventCursor,
  type EventsAnswer,
  type PartAnswer,
  type PictureRequest,
  type PicturesAnswer,
} from '../src/wire.ts';

/** `orca.plugin.request`. */
export type Request = (name: string, input?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<unknown>;

/** Orca takes 120 requests in 10 seconds from all of the plugin's panels: the page keeps to fewer, as the sidebar panel asks too. */
export const RATE = Object.freeze({ most: 95, perMs: 10_000 });
/** How many requests of each kind are out at once: what the person waits for, pictures, and the parts of a file. */
const AT_ONCE = Object.freeze({ now: 24, pictures: 2, parts: 4 });
/** Picture addresses kept; the oldest go first. */
const PICTURES_KEPT = 500;
const PREFIX = '/api/open-artifacts.';

type Lane = keyof typeof AT_ONCE;

/** A call the daemon did not answer, with why. */
export class BridgeError extends Error {
  readonly failed: CallFailure | 'orca';
  constructor(failed: CallFailure | 'orca', message: string) {
    super(message);
    this.name = 'BridgeError';
    this.failed = failed;
  }
}

/** The parts of an `EventSource` the page's stream reader uses (`EventSourceLike`, packages/shell/src/lib/api.ts). */
export class BridgeEvents {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  /** 0 connecting, 1 open, 2 closed. */
  readyState = 0;
  #left: () => void;
  constructor(join: (events: BridgeEvents) => () => void) {
    this.#left = join(this);
  }
  close(): void {
    this.readyState = 2;
    this.#left();
  }
}

export interface BridgeOptions {
  request: Request;
  /** The daemon did not answer, as it is not running. */
  onDown?(): void;
  timing?: Partial<typeof BRIDGE_TIMING>;
  rate?: { most: number; perMs: number };
}

/** Timings, ms; tests shorten them. */
export const BRIDGE_TIMING = Object.freeze({
  /** How long pictures gather, to be asked for together. */
  gather: 25,
  /** How long until a picture that was not there yet is asked for again. */
  again: 600,
  /** How long until the events are asked for again after they could not be had. */
  reopen: 2_000,
});

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;

export function createBridge(options: BridgeOptions) {
  const timing = { ...BRIDGE_TIMING, ...options.timing };
  const rate = options.rate ?? RATE;

  // ---- requests, in turn ----

  const queues: Record<Lane, (() => void)[]> = { now: [], pictures: [], parts: [] };
  const out: Record<Lane, number> = { now: 0, pictures: 0, parts: 0 };
  /** When each request of the last `perMs` went. */
  let sent: number[] = [];
  /** Orca said to wait until then. */
  let heldUntil = 0;
  let waking: ReturnType<typeof setTimeout> | null = null;

  function pump(): void {
    if (waking) return;
    for (;;) {
      // What the person waits for first; a file's parts last.
      const lane = (['now', 'pictures', 'parts'] as const).find((name) => queues[name].length > 0 && out[name] < AT_ONCE[name]);
      if (!lane) return;
      const now = Date.now();
      sent = sent.filter((at) => now - at < rate.perMs);
      const ready = Math.max(heldUntil, sent.length >= rate.most ? sent[sent.length - rate.most]! + rate.perMs : 0);
      if (ready > now) {
        waking = setTimeout(() => {
          waking = null;
          pump();
        }, ready - now);
        return;
      }
      sent.push(now);
      out[lane] += 1;
      queues[lane].shift()!();
    }
  }

  /** One request to the worker. Orca refuses what comes too fast before the worker sees it, so that goes again. */
  async function ask<T>(name: string, input: unknown, { lane = 'now', signal, timeoutMs = ASK_TIMEOUT_MS }: { lane?: Lane; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    for (;;) {
      await new Promise<void>((go) => {
        queues[lane].push(go);
        pump();
      });
      try {
        signal?.throwIfAborted();
        return (await options.request(name, input, { timeoutMs, ...(signal ? { signal } : {}) })) as T;
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (codeOf(error) !== 'rate_limited') throw new BridgeError('orca', (error as Error)?.message || 'Orca did not answer.');
        heldUntil = Date.now() + Math.max(50, Number((error as { retryAfterMs?: unknown }).retryAfterMs) || 1_000);
      } finally {
        out[lane] -= 1;
        pump();
      }
    }
  }

  // ---- calls ----

  let uploads = 0;
  /** Sends a body up in parts; answers the name it is under. */
  async function upload(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${++uploads}`;
    const parts = Math.max(1, Math.ceil(bytes.length / UPLOAD_PART_BYTES));
    await Promise.all(
      Array.from({ length: parts }, async (_, part) => {
        const data = toBase64(bytes.subarray(part * UPLOAD_PART_BYTES, (part + 1) * UPLOAD_PART_BYTES));
        const answer = await ask<{ ok: true } | { failed: CallFailure; message: string }>(ASK.upload, { id, part, parts, data }, { lane: 'parts', signal });
        if ('failed' in answer) throw new BridgeError(answer.failed, answer.message);
      }),
    );
    return id;
  }

  /** One Library API call, answered whole. */
  async function call(request: CallRequest, signal?: AbortSignal): Promise<{ status: number; type: string; body: string | Uint8Array<ArrayBuffer> }> {
    let answer = await ask<CallAnswer>(ASK.call, request, { signal });
    while ('pending' in answer) answer = await ask<CallAnswer>(ASK.wait, { id: answer.pending }, { signal });
    if ('failed' in answer) {
      if (answer.failed === 'no-daemon') options.onDown?.();
      throw new BridgeError(answer.failed, answer.message);
    }
    const { status, type } = answer;
    if ('text' in answer) return { status, type, body: answer.text };
    const { id } = answer;
    const parts = await Promise.all(
      Array.from({ length: answer.parts }, async (_, part) => {
        const got = await ask<PartAnswer>(ASK.part, { id, part }, { signal });
        if ('failed' in got) throw new BridgeError(got.failed, got.message);
        return fromBase64(got.data);
      }),
    );
    return { status, type, body: joined(parts) };
  }

  /** A `fetch` for the daemon's Library API addresses (`/api/open-artifacts.<route>`); `undefined` for any other. */
  function fetchRoute(input: RequestInfo | URL, init?: RequestInit): Promise<Response> | undefined {
    const asked = routeOf(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (!asked) return undefined;
    const signal = init?.signal ?? undefined;
    return (async () => {
      const method = (init?.method ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
      const request: CallRequest = { ...asked, method };
      if (method === 'POST') {
        request.type = new Headers(init?.headers).get('content-type') ?? 'application/json';
        const bytes = new Uint8Array(await new Response(init?.body ?? '').arrayBuffer());
        if (typeof init?.body === 'string' && bytes.length <= INLINE_BODY_BYTES) request.body = init.body;
        else request.upload = await upload(bytes, signal);
      }
      const { status, type, body } = await call(request, signal);
      // These have no body, and a `Response` takes none with them.
      const empty = status === 204 || status === 205 || status === 304;
      return new Response(empty ? null : body, { status, headers: type ? { 'content-type': type } : {} });
    })();
  }

  // ---- pictures ----

  interface Wanted {
    item: PictureRequest;
    tries: number;
    done(url: string | null): void;
  }
  const kept = new Map<string, Promise<string | null>>();
  let wanted: Wanted[] = [];
  let gathering: ReturnType<typeof setTimeout> | null = null;

  const addressOf = (bytes: Uint8Array<ArrayBuffer>, type: string) => URL.createObjectURL(new Blob([bytes], { type }));

  function gather(ms: number): void {
    gathering ??= setTimeout(() => {
      gathering = null;
      while (wanted.length) void read(wanted.splice(0, PICTURES_MAX));
    }, ms);
  }

  async function read(batch: Wanted[]): Promise<void> {
    let answer: PicturesAnswer;
    try {
      answer = await ask<PicturesAnswer>(ASK.pictures, { items: batch.map((one) => one.item) }, { lane: 'pictures' });
    } catch {
      for (const one of batch) one.done(null);
      return;
    }
    const pictures = 'pictures' in answer ? answer.pictures : [];
    let soon = false;
    batch.forEach((one, at) => {
      const got = pictures[at] ?? null;
      if (got === 'later' && one.tries < 8) {
        // Behind others in this answer it only waits its turn; alone in it, the daemon is still making it.
        wanted.push({ ...one, tries: one.tries + 1 });
        soon ||= pictures.some((other) => other !== null && typeof other === 'object');
      } else if (got === 'alone') {
        void call({ ...one.item, method: 'GET' }).then(
          ({ status, type, body }) => one.done(status === 200 && typeof body !== 'string' ? addressOf(body, type) : null),
          () => one.done(null),
        );
      } else one.done(got !== null && typeof got === 'object' ? addressOf(fromBase64(got.data), got.type) : null);
    });
    if (wanted.length) gather(soon ? 0 : timing.again);
  }

  /** An address (`blob:`) for the picture at a Library API address, or null for none; several are read together. */
  function picture(address: string): Promise<string | null> {
    const item = routeOf(address);
    if (!item) return Promise.resolve(null);
    const known = kept.get(address);
    if (known) return known;
    const reading = new Promise<string | null>((done) => wanted.push({ item, tries: 0, done }));
    kept.set(address, reading);
    gather(timing.gather);
    // None may be there later: it is asked for again the next time it is shown.
    void reading.then((url) => url === null && kept.get(address) === reading && kept.delete(address));
    if (kept.size > PICTURES_KEPT) {
      const [oldest, old] = kept.entries().next().value!;
      kept.delete(oldest);
      void old.then((url) => url && URL.revokeObjectURL(url));
    }
    return reading;
  }

  // ---- events ----

  const listeners = new Set<BridgeEvents>();
  let following = false;
  let open = false;

  async function follow(): Promise<void> {
    if (following) return;
    following = true;
    let cursor: EventCursor | null = null;
    while (listeners.size) {
      let answer: EventsAnswer | null = null;
      try {
        answer = await ask<EventsAnswer>(ASK.events, { cursor });
      } catch {
        // Orca did not pass it on: asked again below.
      }
      if (answer) cursor = answer.cursor;
      const was = open;
      open = !!answer?.open;
      for (const events of [...listeners]) {
        if (events.readyState === 2) continue;
        if (!open) {
          events.readyState = 0;
          events.onerror?.();
          continue;
        }
        const first = events.readyState !== 1;
        events.readyState = 1;
        if (first || !was || answer!.again) events.onopen?.();
        for (const data of answer!.events) events.onmessage?.({ data });
      }
      if (!open) {
        if (answer) options.onDown?.();
        await wait(timing.reopen);
      }
    }
    following = false;
    open = false;
  }

  /** An `EventSource` of the daemon's events; all of the page's share one stream. */
  class Events extends BridgeEvents {
    constructor(_url?: string) {
      super((events) => {
        listeners.add(events);
        // Once its handlers are on.
        queueMicrotask(() => void follow());
        return () => listeners.delete(events);
      });
    }
  }

  return { ask, call, fetchRoute, picture, Events };
}

export type Bridge = ReturnType<typeof createBridge>;

/** The route and query of a Library API address (relative, or of the page's own origin), else null. */
export function routeOf(address: string): PictureRequest | null {
  let url: URL;
  try {
    url = new URL(address, 'http://page.invalid');
  } catch {
    return null;
  }
  if (!url.pathname.startsWith(PREFIX)) return null;
  return { route: decodeURIComponent(url.pathname.slice(PREFIX.length)), query: Object.fromEntries(url.searchParams) };
}

export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

export function fromBase64(data: string): Uint8Array<ArrayBuffer> {
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let at = 0; at < text.length; at++) bytes[at] = text.charCodeAt(at);
  return bytes;
}

function joined(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const whole = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}
