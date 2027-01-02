/**
 * Azure Blob Storage as the host's object store (`azure-blob.ts`): against a stand-in, and with `OA_TEST_BLOB_URL` (and
 * `OA_TEST_BLOB_KEY`; Azurite in CI) against a server that checks the signatures.
 */
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { after, before, describe, it, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigError } from '../src/core/config.ts';
import { parseArtifactsEnv } from '../src/node/artifacts-env.ts';
import { openBlobStore, parseBlobEnv, sharedKeyAuthorization, type BlobSettings } from '../src/node/azure-blob.ts';
import { eachOf } from '../src/node/object-store.ts';
import { startBlobServer, TEST_KEY, type BlobServer } from './blob-server.ts';

const IDENTITY = { IDENTITY_ENDPOINT: 'http://localhost/token', IDENTITY_HEADER: 'x' };

test('OA_ARTIFACTS_URL: a container, with or without a folder in it; on an emulator the account comes first', () => {
  assert.equal(parseArtifactsEnv({}), null);
  assert.deepEqual(parseArtifactsEnv({ ...IDENTITY, OA_ARTIFACTS_URL: 'https://acme.blob.core.windows.net/site' }), { endpoint: 'https://acme.blob.core.windows.net', account: 'acme', container: 'site', prefix: '', key: null });
  assert.deepEqual(parseArtifactsEnv({ OA_ARTIFACTS_KEY: TEST_KEY, OA_ARTIFACTS_URL: 'https://acme.blob.core.windows.net/site/team/a/' }), { endpoint: 'https://acme.blob.core.windows.net', account: 'acme', container: 'site', prefix: 'team/a/', key: TEST_KEY });
  assert.deepEqual(parseArtifactsEnv({ OA_ARTIFACTS_KEY: TEST_KEY, OA_ARTIFACTS_URL: 'http://127.0.0.1:10000/devstoreaccount1/site' }), { endpoint: 'http://127.0.0.1:10000/devstoreaccount1', account: 'devstoreaccount1', container: 'site', prefix: '', key: TEST_KEY });
});

test('OA_ARTIFACTS_URL: what is refused', () => {
  const refused = (env: Record<string, string>, why: RegExp): void => assert.throws(() => parseArtifactsEnv(env), (error: unknown) => error instanceof ConfigError && why.test(error.message), JSON.stringify(env));
  const key = { OA_ARTIFACTS_KEY: TEST_KEY };
  refused(key, /needs OA_ARTIFACTS_URL/);
  refused({ ...key, OA_ARTIFACTS_URL: 'site' }, /not an address/);
  refused({ ...key, OA_ARTIFACTS_URL: 'http://acme.blob.core.windows.net/site' }, /https:\/\//);
  refused({ ...key, OA_ARTIFACTS_URL: 'https://acme.blob.core.windows.net' }, /names no container/);
  refused({ ...key, OA_ARTIFACTS_URL: 'https://acme.blob.core.windows.net/Site' }, /no valid container name/);
  refused({ ...key, OA_ARTIFACTS_URL: 'https://acme.blob.core.windows.net/site?sv=1&sig=x' }, /no signature or password/);
  refused({ ...key, OA_ARTIFACTS_URL: 'https://acme.blob.core.windows.net/site/a%20b' }, /folder after the container/);
  refused({ OA_ARTIFACTS_URL: 'https://acme.blob.core.windows.net/site' }, /managed identity, or set OA_ARTIFACTS_KEY/);
  refused({ OA_ARTIFACTS_KEY: 'not a key', OA_ARTIFACTS_URL: 'https://acme.blob.core.windows.net/site' }, /OA_ARTIFACTS_KEY/);
});

const text = (bytes: Uint8Array | undefined): string | undefined => bytes && Buffer.from(bytes).toString('utf8');
const bytes = (value: string): Buffer => Buffer.from(value);

/** What the store promises, whatever answers. */
async function keepsItsPromises(settings: BlobSettings): Promise<void> {
  const store = openBlobStore({ ...settings, prefix: `t-${randomBytes(4).toString('hex')}/` }, { pauseMs: 1 });
  await store.check();
  assert.equal(await store.get('a/one.json'), null);
  const first = await store.put('a/one.json', bytes('1'), { match: null, type: 'application/json' });
  assert.ok(first?.etag);
  assert.equal(await store.put('a/one.json', bytes('x'), { match: null }), null, 'only where there is none');
  const second = await store.put('a/one.json', bytes('2'), { match: first.etag });
  assert.ok(second);
  assert.equal(await store.put('a/one.json', bytes('x'), { match: first.etag }), null, 'only over the one it knows');
  const got = await store.get('a/one.json');
  assert.equal(text(got?.bytes), '2');
  assert.equal(got?.etag, second.etag, 'a write and a read name the same etag');
  await store.put('a/empty', new Uint8Array());
  assert.equal((await store.get('a/empty'))?.bytes.byteLength, 0);
  const large = randomBytes(3 * 1024 * 1024);
  await store.put('b/large', large);
  assert.ok(large.equals((await store.get('b/large'))!.bytes));
  const listed: string[] = [];
  for await (const key of store.list('a/')) listed.push(key);
  assert.deepEqual(listed, ['a/empty', 'a/one.json']);
  await store.delete('a/one.json');
  await store.delete('a/one.json');
  assert.equal(await store.get('a/one.json'), null);
  for (const key of ['a/empty', 'b/large']) await store.delete(key);
}

describe('the blob store', () => {
  let server: BlobServer;
  before(async () => {
    server = await startBlobServer({ pageSize: 3 });
  });
  after(() => server.stop());

  it('writes with conditions, reads, lists and deletes', () => keepsItsPromises(server.settings));

  const real = process.env.OA_TEST_BLOB_URL;
  it('does so on a server that checks the signatures', { skip: !real && 'OA_TEST_BLOB_URL names no container' }, async () => {
    const settings = parseBlobEnv({ OA_ARTIFACTS_URL: real!, OA_ARTIFACTS_KEY: process.env.OA_TEST_BLOB_KEY || TEST_KEY })!;
    // A fresh emulator has no container yet.
    const url = new URL(`${settings.endpoint}/${settings.container}?restype=container`);
    const headers: Record<string, string> = { 'x-ms-version': '2023-11-03', 'x-ms-date': new Date().toUTCString() };
    headers.authorization = sharedKeyAuthorization({ account: settings.account, key: settings.key!, method: 'PUT', url, headers, length: 0 });
    const made = await fetch(url, { method: 'PUT', headers });
    assert.ok([201, 409].includes(made.status), `the container: HTTP ${made.status}`);
    await keepsItsPromises(settings);
  });

  it('lists every page', async () => {
    const store = openBlobStore({ ...server.settings, prefix: 'pages/' });
    const names = Array.from({ length: 8 }, (_, i) => `n${i}&x`);
    await eachOf(names, 4, async (name) => void server.blobs.set(`pages/${name}`, { bytes: bytes('x'), etag: '"1"' }));
    const listed: string[] = [];
    for await (const key of store.list('')) listed.push(key);
    assert.deepEqual(listed, names);
  });

  it('tries again what may work then, and only that', async () => {
    const store = openBlobStore(server.settings, { pauseMs: 1 });
    let left = 3;
    server.fault = () => (left-- > 0 ? 503 : undefined);
    await store.put('retry/a', bytes('a'));
    assert.equal(server.text('retry/a'), 'a');
    server.seen.length = 0;
    server.fault = () => 403;
    await assert.rejects(store.put('retry/b', bytes('b')), /HTTP 403 Injected/);
    assert.equal(server.seen.length, 1);
    server.seen.length = 0;
    server.fault = () => 500;
    await assert.rejects(store.get('retry/a'), /HTTP 500/);
    assert.equal(server.seen.length, 5);
    server.fault = null;
  });

  it('a large file may take as long as it takes; one that stands still is given up', async () => {
    const answerIn = (pieces: number, everyMs: number, ends: boolean): typeof fetch => async (_, init) => {
      const signal = init!.signal!;
      const body = new ReadableStream<Uint8Array>({
        async start(out) {
          signal.addEventListener('abort', () => out.error(signal.reason));
          for (let i = 0; i < pieces && !signal.aborted; i++) {
            await sleep(everyMs);
            if (!signal.aborted) out.enqueue(bytes(`${i};`));
          }
          if (ends && !signal.aborted) out.close();
        },
      });
      return new Response(body, { headers: { etag: '"1"' } });
    };
    // Four times the time a request may stand still, in all.
    const slow = openBlobStore(server.settings, { pauseMs: 1, timeoutMs: 100, fetcher: answerIn(20, 20, true) });
    assert.equal(Buffer.from((await slow.get('large'))!.bytes).toString(), Array.from({ length: 20 }, (_, i) => `${i};`).join(''));
    const stuck = openBlobStore(server.settings, { pauseMs: 1, timeoutMs: 40, fetcher: answerIn(1, 1, false) });
    await assert.rejects(stuck.get('large'), /no answer for/);
  });

  it('says what is wrong with the setup', async () => {
    const missing = openBlobStore({ ...server.settings, container: 'nowhere' });
    await assert.rejects(missing.check(), (error: unknown) => error instanceof ConfigError && /there is no container/.test(error.message));
    await assert.rejects(missing.get('a'), /ContainerNotFound/, 'a missing container is not a missing blob');
    server.fault = () => 403;
    await assert.rejects(openBlobStore(server.settings).check(), (error: unknown) => error instanceof ConfigError && /OA_ARTIFACTS_KEY/.test(error.message));
    const byIdentity = openBlobStore({ ...server.settings, key: null }, { tokens: async () => 'token-1' });
    await assert.rejects(byIdentity.check(), (error: unknown) => error instanceof ConfigError && /Storage Blob Data Contributor/.test(error.message));
    assert.equal(server.seen.at(-1)!.headers.authorization, 'Bearer token-1');
    server.fault = null;
  });

  it('signs as Shared Key is documented', async () => {
    server.seen.length = 0;
    const store = openBlobStore(server.settings);
    await store.put('signed', bytes('abc'), { match: '"0x1"', type: 'text/plain' });
    const { headers } = server.seen[0]!;
    const toSign = ['PUT', '', '', '3', '', 'text/plain', '', '', '"0x1"', '', '', '', `x-ms-blob-type:BlockBlob\nx-ms-date:${headers['x-ms-date']}\nx-ms-version:${headers['x-ms-version']}\n/devstoreaccount1/devstoreaccount1/site/signed`].join('\n');
    assert.equal(headers.authorization, `SharedKey devstoreaccount1:${createHmac('sha256', Buffer.from(TEST_KEY, 'base64')).update(toSign).digest('base64')}`);
  });
});
