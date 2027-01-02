/**
 * S3 as the host's object store (`s3.ts`). What the store promises is tested against a stand-in (`s3-server.ts`), and on a
 * real service that speaks S3 when `OA_TEST_S3_URL` (`s3://<bucket>/<folder>`) and the AWS SDK's own variables name one:
 * Versity S3 Gateway in CI (docs/references/build-test-release.md says how to run one).
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, test } from 'node:test';
import { ConfigError } from '../src/core/config.ts';
import { keptFolders } from '../src/node/artifact-folders.ts';
import { openArtifactsStore, parseArtifactsEnv } from '../src/node/artifacts-env.ts';
import type { ObjectStore } from '../src/node/object-store.ts';
import { openS3Store, tryConditions } from '../src/node/s3.ts';
import { makeBucket } from './s3-bucket.ts';
import { startS3Server, type S3Server } from './s3-server.ts';

const REAL = process.env.OA_TEST_S3_URL;
const bytes = (value: string): Buffer => Buffer.from(value);
const text = (value: Uint8Array | undefined): string | undefined => value && Buffer.from(value).toString('utf8');
const says = (name: string, why: RegExp) => (error: unknown) => {
  assert.ok(error instanceof ConfigError, String(error));
  assert.ok(error.message.startsWith(name), error.message);
  assert.match(error.message, why);
  return true;
};

const ENV = { ...process.env };
/** The environment the SDK reads, until the test ends. */
const setEnv = (values: Record<string, string>): void => {
  for (const name of Object.keys(process.env)) if (name.startsWith('AWS_')) delete process.env[name];
  // Not the person's own `~/.aws`, and no question to a metadata service.
  Object.assign(process.env, { AWS_CONFIG_FILE: devNull, AWS_SHARED_CREDENTIALS_FILE: devNull, AWS_EC2_METADATA_DISABLED: 'true', ...values });
};
afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in ENV)) delete process.env[name];
  Object.assign(process.env, ENV);
});

test('OA_ARTIFACTS_URL: a bucket, with or without a folder in it', () => {
  assert.deepEqual(parseArtifactsEnv({ OA_ARTIFACTS_URL: 's3://acme-site' }), { bucket: 'acme-site', prefix: '' });
  assert.deepEqual(parseArtifactsEnv({ OA_ARTIFACTS_URL: ' s3://acme.site/team/a/ ' }), { bucket: 'acme.site', prefix: 'team/a/' });
  const refused = (env: Record<string, string>, name: string, why: RegExp): void => assert.throws(() => parseArtifactsEnv(env), says(name, why), JSON.stringify(env));
  for (const url of ['s3://', 's3://Acme', 's3://key:secret@acme-site', 's3://acme-site?x=1', 's3://acme-site/a%20b', 's3://acme-site/a b']) refused({ OA_ARTIFACTS_URL: url }, 'OA_ARTIFACTS_URL', /must be s3:\/\/<bucket>/);
  refused({ OA_ARTIFACTS_URL: 's3://acme-site/a/../b' }, 'OA_ARTIFACTS_URL', /for a folder/);
  refused({ OA_ARTIFACTS_URL: 'https://acme.s3.eu-west-1.amazonaws.com/site' }, 'OA_ARTIFACTS_URL', /write s3:/);
  refused({ OA_ARTIFACTS_URL: 's3://acme-site', OA_ARTIFACTS_KEY: 'x' }, 'OA_ARTIFACTS_KEY', /is for Azure/);
});

test('without a region or credentials, the host says what to set', async () => {
  // Empty is what Compose makes of a variable that is not set.
  const empty = { AWS_REGION: '', AWS_ENDPOINT_URL_S3: '', AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '', AWS_SESSION_TOKEN: '' };
  for (const values of [{}, empty]) {
    setEnv(values);
    await assert.rejects(openS3Store({ bucket: 'acme', prefix: '' }).check(), says('AWS_REGION', /is required/));
  }
  setEnv({ ...empty, AWS_REGION: 'eu-west-1' });
  await assert.rejects(openS3Store({ bucket: 'acme', prefix: '' }).check(), says('OA_ARTIFACTS_URL', /IAM role.*AWS_ACCESS_KEY_ID/));
});

test('the address of another service: what is refused, and what it is called', () => {
  const at = (values: Record<string, string>): string => {
    setEnv(values);
    return openS3Store({ bucket: 'acme', prefix: 'site/' }).place;
  };
  assert.equal(at({}), 's3://acme/site');
  assert.equal(at({ AWS_ENDPOINT_URL_S3: '', AWS_ENDPOINT_URL: 'https://s3.example.com/' }), 'https://s3.example.com/acme/site');
  assert.equal(at({ AWS_ENDPOINT_URL_S3: 'http://store:9000', AWS_ENDPOINT_URL: 'https://s3.example.com' }), 'http://store:9000/acme/site');
  for (const url of ['s3.example.com', 'store:9000', 'https://key:secret@s3.example.com', 'https://s3.example.com/?x=1']) {
    assert.throws(() => at({ AWS_ENDPOINT_URL_S3: url }), (error: unknown) => says('AWS_ENDPOINT_URL_S3', /must be the address/)(error) && !String(error).includes('secret'), url);
  }
  assert.throws(() => at({ AWS_ENDPOINT_URL: 's3.example.com' }), says('AWS_ENDPOINT_URL', /must be the address/));
});

test('a service that does not keep to the conditions of a write is refused', async () => {
  // What Garage 2.4.1 does: it takes the condition and writes all the same.
  const kept = new Map<string, Uint8Array>();
  const careless = {
    place: 's3://careless',
    get: async (key) => (kept.has(key) ? { bytes: kept.get(key)!, etag: '"1"' } : null),
    put: async (key, value) => (kept.set(key, value), { etag: '"1"' }),
    delete: async (key) => void kept.delete(key),
  } as Partial<ObjectStore> as ObjectStore;
  await assert.rejects(tryConditions(careless), says('OA_ARTIFACTS_URL', /conditional writes/));
  assert.equal(kept.size, 0, 'nothing stays behind');
});

describe('when something goes wrong on the way', () => {
  let server: S3Server;
  const open = (timeoutMs?: number): ObjectStore => openS3Store({ bucket: 'acme-site', prefix: '' }, { pauseMs: 1, ...(timeoutMs ? { timeoutMs } : {}) });
  /** The next `count` requests end so; gives the number of requests since. */
  const failing = (fault: ReturnType<NonNullable<S3Server['fault']>>, count = Infinity): (() => number) => {
    server.seen.length = 0;
    server.fault = () => (count-- > 0 ? fault : undefined);
    return () => server.seen.length;
  };
  before(async () => {
    server = await startS3Server();
  });
  beforeEach(() => {
    setEnv(server.env);
    server.fault = null;
    server.careless = false;
  });
  after(() => server.stop());

  it('an object that breaks off is fetched again, and never taken for whole', async () => {
    const large = randomBytes(300_000);
    server.objects.set('large', { bytes: large, etag: '"1"' });
    const store = open();
    let asked = failing('cut', 2);
    assert.ok(large.equals((await store.get('large'))!.bytes));
    assert.deepEqual([asked(), store.retried], [3, 2]);
    asked = failing('cut');
    await assert.rejects(store.get('large'), /acme-site\/large broke off/);
    assert.equal(asked(), 5);
    asked = failing('stuck', 1);
    assert.ok(large.equals((await open(500).get('large'))!.bytes), 'nor is one that stands still waited for');
    assert.ok(asked() >= 2);
  });

  it('a write that met another one is sent again, with its condition', async () => {
    const store = open();
    const asked = failing([409, 'ConditionalRequestConflict'], 2);
    const first = await store.put('met', bytes('1'), { match: null });
    assert.ok(first);
    assert.deepEqual([asked(), store.retried], [3, 2]);
    assert.ok(server.seen.every(({ headers }) => headers['if-none-match'] === '*'));
    // The other one won meanwhile.
    server.fault = () => {
      server.fault = null;
      server.objects.set('met', { bytes: bytes('theirs'), etag: '"theirs"' });
      return [409, 'ConditionalRequestConflict'];
    };
    assert.equal(await store.put('met', bytes('2'), { match: first.etag }), null);
    assert.equal(server.text('met'), 'theirs');
    failing([409, 'ConditionalRequestConflict']);
    await assert.rejects(store.put('met', bytes('3')), { name: 'ConditionalRequestConflict' });
  });

  it('what may work then is sent again, and only that', async () => {
    const store = open();
    let asked = failing([503, 'SlowDown'], 1);
    assert.ok(await store.put('busy', bytes('1')));
    assert.equal(asked(), 2);
    asked = failing([403, 'AccessDenied']);
    await assert.rejects(store.get('busy'), { name: 'AccessDenied' }, 'nor is it a missing object');
    assert.equal(asked(), 1);
    asked = failing('lost', 1);
    assert.equal(await store.put('lost', bytes('1'), { match: null }), null, 'the caller looks at what is there');
    assert.equal(server.text('lost'), '1');
    assert.equal(asked(), 2);
  });

  it('the check says what is wrong, and leaves nothing behind', async () => {
    await open().check();
    failing('lost', 1);
    await open().check();
    server.fault = null;
    server.careless = true;
    await assert.rejects(open().check(), says('OA_ARTIFACTS_URL', /conditional writes/));
    server.careless = false;
    assert.deepEqual(server.names('check-'), []);
    failing([403, 'AccessDenied']);
    await assert.rejects(open().check(), says('OA_ARTIFACTS_URL', /AccessDenied.*s3:ListBucket/));
    failing([301, 'PermanentRedirect']);
    await assert.rejects(open().check(), says('AWS_REGION', /is not the region/));
    process.env.AWS_ENDPOINT_URL_S3 = 'http://127.0.0.1:1';
    await assert.rejects(open().check(), /http:\/\/127\.0\.0\.1:1\/acme-site cannot be used now: .*ECONNREFUSED/);
  });
});

for (const service of ['a stand-in', 'a real service']) describe(`on ${service}`, { skip: service === 'a real service' && !REAL && 'OA_TEST_S3_URL names no bucket' }, () => {
  let server: S3Server | null = null;
  const site = (): string => (server ? server.env.OA_ARTIFACTS_URL! : REAL!).replace(/\/+$/, '');
  before(async () => {
    if (service === 'a stand-in') server = await startS3Server({ pageSize: 3 });
    else await makeBucket(REAL!);
  });
  beforeEach(() => {
    if (server) setEnv(server.env);
  });
  after(() => server?.stop());
  /** A folder of its own for each test, deleted by it. */
  const folder = () => {
    const url = `${site()}/t-${randomBytes(4).toString('hex')}`;
    return { url, settings: parseArtifactsEnv({ OA_ARTIFACTS_URL: url }) as { bucket: string; prefix: string } };
  };
  const listed = async (store: ObjectStore, prefix = ''): Promise<string[]> => {
    const keys: string[] = [];
    for await (const key of store.list(prefix)) keys.push(key);
    return keys;
  };
  const empty = async (store: ObjectStore): Promise<void> => {
    for (const key of await listed(store)) await store.delete(key);
  };

  it('writes with conditions, reads, lists and deletes', async () => {
    const store = openS3Store(folder().settings);
    await store.check();
    assert.deepEqual(await listed(store), [], 'the check leaves nothing behind');
    assert.equal(await store.get('a/one.json'), null);
    assert.equal(await store.put('a/one.json', bytes('x'), { match: '"0123456789abcdef0123456789abcdef"' }), null, 'not where there is none');
    const first = await store.put('a/one.json', bytes('1'), { match: null, type: 'application/json' });
    assert.ok(first?.etag);
    assert.equal(await store.put('a/one.json', bytes('x'), { match: null }), null, 'only where there is none');
    const second = await store.put('a/one.json', bytes('2'), { match: first.etag });
    assert.ok(second);
    assert.equal(await store.put('a/one.json', bytes('x'), { match: first.etag }), null, 'only over the one it knows');
    const got = await store.get('a/one.json');
    assert.equal(text(got?.bytes), '2');
    assert.equal(got?.etag, second.etag, 'a write and a read name the same etag');
    await store.put('a/1.0.0+b', new Uint8Array());
    assert.equal((await store.get('a/1.0.0+b'))?.bytes.byteLength, 0);
    const large = randomBytes(3 * 1024 * 1024);
    await store.put('b/large', large);
    assert.ok(large.equals((await store.get('b/large'))!.bytes));
    assert.deepEqual(await listed(store, 'a/'), ['a/1.0.0+b', 'a/one.json']);
    const many = Array.from({ length: 8 }, (_, i) => `many/n${i}&x`);
    for (const name of many) await store.put(name, bytes('x'));
    assert.deepEqual(await listed(store, 'many/'), many, 'every page of a long list');
    await store.delete('a/one.json');
    await store.delete('a/one.json');
    assert.equal(await store.get('a/one.json'), null);
    await empty(store);
  });

  it('a missing bucket is not a missing object, and a wrong key is said', async () => {
    const nowhere = openS3Store({ bucket: `oa-nowhere-${randomBytes(4).toString('hex')}`, prefix: '' });
    await assert.rejects(nowhere.check(), says('OA_ARTIFACTS_URL', /there is no bucket/));
    await assert.rejects(nowhere.get('a'), { name: 'NoSuchBucket' });
    await assert.rejects(nowhere.put('a', bytes('a'), { match: '"1"' }), { name: 'NoSuchBucket' });
    if (server) return; // It checks no signature.
    process.env.AWS_SECRET_ACCESS_KEY = 'wrong';
    await assert.rejects(openS3Store(folder().settings).check(), says('OA_ARTIFACTS_URL', /SignatureDoesNotMatch.*s3:PutObject/));
  });

  it('keeps an artifact whole between two hosts, and the one that is no longer active cannot write over it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oa-s3-'));
    const id = 'art_s3folders00001';
    const store = await openArtifactsStore(parseArtifactsEnv({ OA_ARTIFACTS_URL: folder().url })!);
    const taken: string[] = [];
    const host = (name: string) => keptFolders({ dataDir: join(dir, name), store, onTakenOver: (error) => taken.push(`${name}: ${error.message}`), log: () => undefined, times: { settleMs: 20, lookMs: 60_000 } });
    const [one, two] = [host('one'), host('two')];
    try {
      await one.ready(id).catch(() => undefined);
      await mkdir(one.rootOf(id), { recursive: true });
      await writeFile(join(one.rootOf(id), 'a.txt'), 'A');
      await one.saved(id);
      await two.ready(id);
      assert.equal(await readFile(join(two.rootOf(id), 'a.txt'), 'utf8'), 'A');
      await writeFile(join(two.rootOf(id), 'a.txt'), 'B');
      await two.saved(id);
      await writeFile(join(one.rootOf(id), 'a.txt'), 'old');
      await assert.rejects(one.saved(id));
      assert.equal(taken.length, 1);
      assert.match(taken[0]!, /^one: .* by another host/);
      const index = JSON.parse(text((await store.get(`artifacts/${id}/index.json`))!.bytes)!) as { files: Record<string, { sha256: string }> };
      assert.equal(text((await store.get(`artifacts/${id}/files/${index.files['a.txt']!.sha256}`))?.bytes), 'B');
    } finally {
      await Promise.all([one.stop(), two.stop()]);
      await empty(store);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
