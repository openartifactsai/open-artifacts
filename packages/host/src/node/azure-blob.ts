/**
 * Azure Blob Storage as an {@link ObjectStore}, over its REST API (no Azure SDK): `OA_ARTIFACTS_URL` names the
 * container, and requests are signed in with the process's managed identity (`azure-identity.ts`) or the storage
 * account's key (`OA_ARTIFACTS_KEY`, Shared Key).
 */

import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigError } from '../core/config.ts';
import { AZURE_STORAGE, azureTokens, hasAzureIdentity, type AzureTokens } from './azure-identity.ts';
import type { ObjectStore } from './object-store.ts';

const API_VERSION = '2023-11-03';
/** A request that failed on the way or was turned away for now is sent again: this many times in all. */
const ATTEMPTS = 5;
const FIRST_PAUSE_MS = 200;
const LONGEST_PAUSE_MS = 5_000;
/** How long a request may stand still; one with a large body has more until it is answered. */
const TIMEOUT_MS = 30_000;
const AGAIN = new Set([408, 429, 500, 502, 503, 504]);

export interface BlobSettings {
  /** Where the account's requests go, with no slash at the end: its host, or on an emulator its host and account. */
  endpoint: string;
  account: string;
  container: string;
  /** What every key starts with: empty, or ending in a slash. */
  prefix: string;
  /** The account's key (base64); null: the managed identity. */
  key: string | null;
}

/** `OA_ARTIFACTS_URL` and `OA_ARTIFACTS_KEY`, or null when artifacts stay in the data folder. */
export function parseBlobEnv(env: Record<string, string | undefined>): BlobSettings | null {
  const text = env.OA_ARTIFACTS_URL?.trim();
  const key = env.OA_ARTIFACTS_KEY?.trim() || null;
  if (!text) {
    if (key) throw new ConfigError('OA_ARTIFACTS_KEY', 'needs OA_ARTIFACTS_URL.');
    return null;
  }
  const refuse = (why: string): never => {
    throw new ConfigError('OA_ARTIFACTS_URL', why);
  };
  const example = 'https://<account>.blob.core.windows.net/<container>';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return refuse(`is not an address: write ${example}.`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) refuse(`must start with https:// (${example}).`);
  // A shared access signature would sit in the address, end some day, and be logged with it.
  if (url.search || url.username || url.password || url.hash) refuse(`takes the container's address alone (${example}), with no signature or password in it.`);
  const parts = url.pathname.split('/').filter((part) => part !== '');
  // An emulator (Azurite) has every account on one host, and its name first in the path.
  const account = loopback ? parts.shift() : url.hostname.split('.')[0];
  const container = parts.shift();
  if (!account || !container) return refuse(`names no container: write ${example}.`);
  if (!/^[a-z0-9](?:-?[a-z0-9]){2,62}$/.test(container)) refuse(`has no valid container name: "${container}".`);
  if (parts.some((part) => !/^[A-Za-z0-9._-]+$/.test(part) || part === '.' || part === '..')) refuse('has a folder after the container with characters other than letters, digits, ".", "_" and "-".');
  if (key && !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) throw new ConfigError('OA_ARTIFACTS_KEY', "is not a storage account's key (base64).");
  if (!key && !hasAzureIdentity(env)) throw new ConfigError('OA_ARTIFACTS_URL', 'needs a way to sign in: run the host in Azure with a managed identity, or set OA_ARTIFACTS_KEY to a key of the storage account.');
  return { endpoint: loopback ? `${url.origin}/${account}` : url.origin, account, container, prefix: parts.length > 0 ? `${parts.join('/')}/` : '', key };
}

/** An answer that is neither success nor something its caller expects. */
class BlobError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The `Authorization` of a request under Shared Key (its headers as sent, `x-ms-date` in place of `Date`). */
export function sharedKeyAuthorization(input: { account: string; key: string; method: string; url: URL; headers: Record<string, string>; length: number }): string {
  const { account, key, method, url, headers, length } = input;
  const of = (name: string): string => headers[name] ?? '';
  const ms = Object.keys(headers)
    .filter((name) => name.startsWith('x-ms-'))
    .sort()
    .map((name) => `${name}:${headers[name]}\n`)
    .join('');
  const query = [...url.searchParams].map(([name, value]) => `\n${name.toLowerCase()}:${value}`).sort().join('');
  const text = [method, '', '', length > 0 ? String(length) : '', '', of('content-type'), '', '', of('if-match'), of('if-none-match'), '', '', `${ms}/${account}${url.pathname}${query}`].join('\n');
  return `SharedKey ${account}:${createHmac('sha256', Buffer.from(key, 'base64')).update(text, 'utf8').digest('base64')}`;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (text: string): string => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name]!);

export function openBlobStore(settings: BlobSettings, options: { env?: Record<string, string | undefined>; tokens?: AzureTokens; fetcher?: typeof fetch; pauseMs?: number; timeoutMs?: number } = {}): ObjectStore {
  const { endpoint, account, container, prefix, key } = settings;
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const tokens = key ? null : (options.tokens ?? azureTokens(options.env ?? process.env, 'OA_ARTIFACTS_URL', fetcher));
  const place = `${endpoint}/${container}${prefix ? `/${prefix.slice(0, -1)}` : ''}`;

  const once = async (method: string, url: URL, given: Record<string, string>, body: Uint8Array | null, signal: AbortSignal): Promise<Response> => {
    const headers: Record<string, string> = { ...given, 'x-ms-version': API_VERSION, 'x-ms-date': new Date().toUTCString() };
    const length = body?.byteLength ?? 0;
    headers.authorization = key ? sharedKeyAuthorization({ account, key, method, url, headers, length }) : `Bearer ${await tokens!(AZURE_STORAGE)}`;
    return fetcher(url, { method, headers, signal, ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}) });
  };

  /** Ends a request that stands still: `more` gives it its time again, so that a large file may take as long as it takes. */
  const patience = (): { signal: AbortSignal; more(ms?: number): void; end(): void } => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const more = (ms = timeoutMs): void => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error(`no answer for ${Math.round(ms / 1000)} seconds`)), ms);
    };
    return { signal: controller.signal, more, end: () => clearTimeout(timer) };
  };
  /** An answer's bytes; `more` is called as they come. */
  const bytesOf = async (answer: Response, more: () => void): Promise<Uint8Array> => {
    const parts: Uint8Array[] = [];
    if (answer.body) {
      for await (const part of answer.body as unknown as AsyncIterable<Uint8Array>) {
        more();
        parts.push(part);
      }
    }
    return parts.length === 1 ? parts[0]! : new Uint8Array(Buffer.concat(parts));
  };

  /** Sends a request, again when it may work then; `expected` statuses are answered, any other refusal thrown. */
  let retried = 0;
  const send = async <T>(method: string, url: URL, headers: Record<string, string>, body: Uint8Array | null, expected: readonly number[], read: (answer: Response, more: () => void) => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      let failure: Error;
      let wait = Math.min(LONGEST_PAUSE_MS, (options.pauseMs ?? FIRST_PAUSE_MS) * 2 ** (attempt - 1));
      const time = patience();
      try {
        // How far a body has got is not told: it gets time by its size (1 MB a second).
        time.more(timeoutMs + Math.ceil((body?.byteLength ?? 0) / 1_000));
        const answer = await once(method, url, headers, body, time.signal);
        time.more();
        if (answer.ok || expected.includes(answer.status)) return await read(answer, time.more);
        const code = answer.headers.get('x-ms-error-code') ?? '';
        await answer.body?.cancel();
        failure = new BlobError(answer.status, code, `${method} ${url.origin}${url.pathname}: HTTP ${answer.status}${code ? ` ${code}` : ''}`);
        if (!AGAIN.has(answer.status)) throw failure;
        const asked = Number(answer.headers.get('retry-after')) * 1_000;
        if (asked > 0) wait = Math.min(asked, LONGEST_PAUSE_MS);
      } catch (error) {
        if (error instanceof ConfigError || (error instanceof BlobError && !AGAIN.has(error.status))) throw error;
        // The reason of a failed `fetch` is in its cause.
        const { message, cause } = error as Error & { cause?: { message?: string } };
        failure = error instanceof BlobError ? error : new Error(`${method} ${url.origin}${url.pathname}: ${cause?.message || message}`, { cause: error });
      } finally {
        time.end();
      }
      if (attempt >= ATTEMPTS) throw failure;
      retried++;
      await sleep(wait);
    }
  };

  const objectUrl = (name: string): URL => new URL(`${endpoint}/${container}/${prefix}${name}`);
  const listUrl = (start: string, marker: string, most?: number): URL => {
    const url = new URL(`${endpoint}/${container}`);
    url.searchParams.set('restype', 'container');
    url.searchParams.set('comp', 'list');
    if (prefix + start) url.searchParams.set('prefix', prefix + start);
    if (marker) url.searchParams.set('marker', marker);
    if (most) url.searchParams.set('maxresults', String(most));
    return url;
  };

  return {
    place,
    get retried() {
      return retried;
    },

    async check() {
      try {
        await send('GET', listUrl('', '', 1), {}, null, [], (answer) => answer.text());
      } catch (error) {
        if (error instanceof BlobError && error.status === 404) throw new ConfigError('OA_ARTIFACTS_URL', `there is no container at ${endpoint}/${container} (${error.code}).`);
        if (error instanceof BlobError && (error.status === 403 || error.status === 401)) {
          throw new ConfigError(key ? 'OA_ARTIFACTS_KEY' : 'OA_ARTIFACTS_URL', `the storage account refused this host (${error.code}): ${key ? 'the key is not one of this account, or the account takes no keys' : 'give its identity the role Storage Blob Data Contributor on the container (a new role takes some minutes to count)'}.`);
        }
        throw error;
      }
    },

    get: (name) =>
      send('GET', objectUrl(name), {}, null, [404], async (answer, more) => {
        if (answer.status === 404) {
          await answer.body?.cancel();
          const code = answer.headers.get('x-ms-error-code') ?? '';
          // Only a missing blob is an answer: with the container gone, nothing would seem to be kept at all.
          if (code && code !== 'BlobNotFound') throw new BlobError(404, code, `${place}: ${code}`);
          return null;
        }
        const etag = answer.headers.get('etag');
        if (!etag) throw new Error(`${place}: an answer without an etag.`);
        return { bytes: await bytesOf(answer, () => more()), etag };
      }),

    put: (name, bytes, { match, type } = {}) => {
      const headers: Record<string, string> = { 'x-ms-blob-type': 'BlockBlob', 'content-type': type ?? 'application/octet-stream' };
      if (match === null) headers['if-none-match'] = '*';
      else if (match !== undefined) headers['if-match'] = match;
      // An unmet condition is 412, or 409 where the blob had to be new.
      return send('PUT', objectUrl(name), headers, bytes, match === undefined ? [] : [409, 412], async (answer) => {
        await answer.body?.cancel();
        if (!answer.ok) return null;
        return { etag: answer.headers.get('etag') ?? '' };
      });
    },

    delete: (name) =>
      send('DELETE', objectUrl(name), {}, null, [404], async (answer) => {
        await answer.body?.cancel();
      }),

    async *list(start) {
      let marker = '';
      do {
        const text = await send('GET', listUrl(start, marker), {}, null, [], (answer) => answer.text());
        for (const [, name] of text.matchAll(/<Name>([^<]*)<\/Name>/g)) yield unescapeXml(name!).slice(prefix.length);
        marker = unescapeXml(/<NextMarker>([^<]*)<\/NextMarker>/.exec(text)?.[1] ?? '');
      } while (marker);
    },
  };
}
