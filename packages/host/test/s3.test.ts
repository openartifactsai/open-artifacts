/**
 * S3 as the host's object store (`s3.ts`). What the store promises is tested on a real service that speaks S3, named by
 * `OA_TEST_S3_URL` (`s3://<bucket>/<folder>`) and the AWS SDK's own variables: Versity S3 Gateway in CI
 * (docs/references/build-test-release.md says how to run one).
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, before, describe, it, test } from 'node:test';
import { ConfigError } from '../src/core/config.ts';
import { keptFolders } from '../src/node/artifact-folders.ts';
import { openArtifactsStore, parseArtifactsEnv } from '../src/node/artifacts-env.ts';
import type { ObjectStore } from '../src/node/object-store.ts';
import { openS3Store, tryConditions } from '../src/node/s3.ts';
import { makeBucket } from './s3-bucket.ts';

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

describe('on a real service', { skip: !REAL && 'OA_TEST_S3_URL names no bucket' }, () => {
  /** A folder of its own for each test, deleted by it. */
  const folder = () => {
    const url = `${REAL!.replace(/\/+$/, '')}/t-${randomBytes(4).toString('hex')}`;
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
  before(() => makeBucket(REAL!));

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
