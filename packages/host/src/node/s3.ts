/**
 * Amazon S3, and services that speak its API, as an {@link ObjectStore}, over the AWS SDK. The SDK finds the region, the
 * credentials and another service's address by itself (`AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_ENDPOINT_URL_S3`, a role,
 * …), and sends again most of what may work then; {@link openS3Store} does it for the rest.
 *
 * Artifacts are safe from a host that is no longer the active one only where a write can have a condition (`If-Match`,
 * `If-None-Match`). S3 has that; some services take the header and write all the same. So {@link ObjectStore.check}
 * tries it, and a store that does not keep to it is refused.
 */

import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, paginateListObjectsV2, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { ConfigError } from '../core/config.ts';
import type { S3Settings } from './artifacts-env.ts';
import type { ObjectStore } from './object-store.ts';

/** How often a request is sent in all, and how long a connection may take and stand still, as with Blob Storage. */
const ATTEMPTS = 5;
const CONNECT_MS = 5_000;
const TIMEOUT_MS = 30_000;
/** Before the second try of what the SDK gives up at once; twice as long before each one after it. */
const FIRST_PAUSE_MS = 200;

const statusOf = (error: unknown): number | undefined => (error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined);

/** An object whose bytes stopped coming after the answer had begun. */
class BrokenOff extends Error {}

/**
 * The address of another service than Amazon's, where the SDK finds it; null: Amazon's. It is looked at here because it
 * goes in the log, and because the SDK does not say which variable is wrong.
 */
function otherService(env: Record<string, string | undefined>): string | null {
  const name = env.AWS_ENDPOINT_URL_S3?.trim() ? 'AWS_ENDPOINT_URL_S3' : 'AWS_ENDPOINT_URL';
  const text = env[name]?.trim();
  if (!text) return null;
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ConfigError(name, 'must be the address of a service that speaks S3, like https://s3.example.com, with no password in it.');
  }
  return text.replace(/\/+$/, '');
}

export function openS3Store({ bucket, prefix }: S3Settings, options: { pauseMs?: number; timeoutMs?: number } = {}): ObjectStore {
  const elsewhere = otherService(process.env);
  const client = new S3Client({
    // A bucket's own host name is Amazon's way; few other services have the DNS names and certificates for it.
    forcePathStyle: !!elsewhere,
    maxAttempts: ATTEMPTS,
    requestHandler: { connectionTimeout: CONNECT_MS, socketTimeout: options.timeoutMs ?? TIMEOUT_MS },
  });
  let retried = 0;
  /** Counts what the SDK sent again, whether it worked out or not. */
  const counted = async <T extends { $metadata: { attempts?: number } }>(sending: Promise<T>): Promise<T> => {
    try {
      const answer = await sending;
      retried += (answer.$metadata.attempts ?? 1) - 1;
      return answer;
    } catch (error) {
      retried += ((error as Partial<T>).$metadata?.attempts ?? 1) - 1;
      throw error;
    }
  };
  /** Does `work` again, after a pause, when it ended in something the SDK leaves to its caller and that may pass. */
  const again = async <T>(work: () => Promise<T>, passing: (error: unknown) => boolean): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (attempt >= ATTEMPTS || !passing(error)) throw error;
        retried++;
        await sleep((options.pauseMs ?? FIRST_PAUSE_MS) * 2 ** (attempt - 1));
      }
    }
  };
  const at = (name: string): { Bucket: string; Key: string } => ({ Bucket: bucket, Key: prefix + name });

  const store: ObjectStore = {
    place: `${elsewhere ? `${elsewhere}/` : 's3://'}${bucket}${prefix && `/${prefix.slice(0, -1)}`}`,
    get retried() {
      return retried;
    },

    async check() {
      try {
        await counted(client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 1 })));
        await tryConditions(store);
      } catch (error) {
        throw explained(error, bucket, prefix, store.place);
      }
    },

    async get(name) {
      try {
        return await again(
          async () => {
            const { Body, ETag } = await counted(client.send(new GetObjectCommand(at(name))));
            if (!Body || !ETag) throw new Error(`${store.place}: an answer without a body or an etag.`);
            const bytes = await Body.transformToByteArray().catch((error: Error) => {
              throw new BrokenOff(`${store.place}/${name} broke off: ${error.message}`, { cause: error });
            });
            return { bytes, etag: ETag };
          },
          (error) => error instanceof BrokenOff,
        );
      } catch (error) {
        // Only a missing object is an answer: with the bucket gone, nothing would seem to be kept at all.
        if (error instanceof S3ServiceException && error.name === 'NoSuchKey') return null;
        throw error;
      }
    },

    async put(name, bytes, { match, type } = {}) {
      try {
        const input = { ...at(name), Body: bytes, ContentType: type ?? 'application/octet-stream', ...(match === null ? { IfNoneMatch: '*' } : match === undefined ? {} : { IfMatch: match }) };
        // 409: another write or a delete of the object was under way. The condition still holds for the next try, or is
        // refused then.
        const { ETag } = await again(
          () => counted(client.send(new PutObjectCommand(input))),
          (error) => statusOf(error) === 409,
        );
        return { etag: ETag ?? '' };
      } catch (error) {
        // An unmet condition is 412, or a missing key where the object had to be there.
        if (match !== undefined && (statusOf(error) === 412 || (error instanceof S3ServiceException && error.name === 'NoSuchKey'))) return null;
        throw error;
      }
    },

    async delete(name) {
      await counted(client.send(new DeleteObjectCommand(at(name))));
    },

    async *list(start) {
      for await (const page of paginateListObjectsV2({ client }, { Bucket: bucket, Prefix: prefix + start })) {
        for (const { Key } of page.Contents ?? []) if (Key) yield Key.slice(prefix.length);
      }
    },
  };
  return store;
}

/** Writes, reads and deletes an object of its own, and throws when a write goes through that had to be refused. */
export async function tryConditions(store: ObjectStore): Promise<void> {
  const name = `check-${randomBytes(8).toString('hex')}`;
  const refuse = (): never => {
    throw new ConfigError(
      'OA_ARTIFACTS_URL',
      `${store.place} does not keep to the conditions of a write (If-Match, If-None-Match), and without them two hosts could write over each other: use Amazon S3 or a service that has conditional writes.`,
    );
  };
  const [one, two, never] = ['one', 'two', 'never'].map((text) => Buffer.from(text)) as [Buffer, Buffer, Buffer];
  try {
    // Null where the answer to a first try was lost: it is there all the same.
    const first = (await store.put(name, one, { match: null })) ?? (await store.get(name));
    if (!first) return refuse();
    if (await store.put(name, never, { match: null })) refuse();
    if (await store.put(name, never, { match: '"00000000000000000000000000000000"' })) refuse();
    await store.put(name, two, { match: first.etag });
    if (!two.equals((await store.get(name))?.bytes ?? never)) refuse();
  } catch (error) {
    await store.delete(name).catch(() => undefined);
    if (statusOf(error) === 501) refuse();
    throw error;
  }
  await store.delete(name);
}

/** What a failed check says: the setting behind it and what to do, where that is known. */
function explained(error: unknown, bucket: string, prefix: string, place: string): unknown {
  if (error instanceof ConfigError || !(error instanceof Error)) return error;
  const { name, message } = error;
  if (name === 'CredentialsProviderError') {
    return new ConfigError('OA_ARTIFACTS_URL', `needs a way to sign in to S3: run the host with an IAM role (in a container on EC2, the instance's metadata hop limit has to be 2), or set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (${message}).`);
  }
  // Missing, or empty: what Compose makes of a variable that is not set.
  if (/^Region (is missing|not accepted)/.test(message)) return new ConfigError('AWS_REGION', "is required with an s3:// OA_ARTIFACTS_URL: the bucket's region, for example eu-west-1.");
  if (name === 'NoSuchBucket') return new ConfigError('OA_ARTIFACTS_URL', `there is no bucket ${bucket}.`);
  if (name === 'PermanentRedirect' || name === 'AuthorizationHeaderMalformed') return new ConfigError('AWS_REGION', `is not the region of the bucket ${bucket} (${message}).`);
  const status = statusOf(error);
  if (status === 401 || status === 403) {
    return new ConfigError('OA_ARTIFACTS_URL', `S3 refused this host (${name}: ${message}). It needs s3:ListBucket on ${bucket}, and s3:GetObject, s3:PutObject and s3:DeleteObject on ${bucket}/${prefix}*.`);
  }
  // A refused connection to a name with two addresses has no message, only a code.
  return new Error(`${place} cannot be used now: ${message || (error as NodeJS.ErrnoException).code || name}`, { cause: error });
}
