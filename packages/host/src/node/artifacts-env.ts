/**
 * Where `OA_ARTIFACTS_URL` keeps the artifacts: Azure Blob Storage (`https://…`, `azure-blob.ts`) or S3 (`s3://…`,
 * `s3.ts`, which loads the AWS SDK and so is loaded only when it is used).
 */

import { ConfigError } from '../core/config.ts';
import { openBlobStore, parseBlobEnv, type BlobSettings } from './azure-blob.ts';
import type { ObjectStore } from './object-store.ts';

/** The region, another service's address and the credentials are the AWS SDK's to find, in its usual places. */
export interface S3Settings {
  bucket: string;
  /** What every key starts with: empty, or ending in a slash. */
  prefix: string;
}

export type ArtifactsSettings = BlobSettings | S3Settings;

/** The store's settings, or null when artifacts stay in the data folder. */
export function parseArtifactsEnv(env: Record<string, string | undefined>): ArtifactsSettings | null {
  const text = env.OA_ARTIFACTS_URL?.trim() ?? '';
  const refuse = (why: string): never => {
    throw new ConfigError('OA_ARTIFACTS_URL', why);
  };
  if (/^https?:\/\/[^/]*\.amazonaws\.com(\.cn)?(\/|$)/i.test(text)) refuse('names an S3 bucket by its web address: write s3://<bucket>.');
  if (!/^s3:/i.test(text)) return parseBlobEnv(env);

  const parsed = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])((?:\/[A-Za-z0-9._-]+)*)\/?$/i.exec(text);
  if (!parsed || parsed[1] !== parsed[1]!.toLowerCase()) return refuse('must be s3://<bucket>, with a folder after it if you like (letters, digits, ".", "_" and "-").');
  const folders = parsed[2]!.split('/').filter((part) => part !== '');
  if (folders.some((part) => part === '.' || part === '..')) refuse('has "." or ".." for a folder.');
  if (env.OA_ARTIFACTS_KEY?.trim()) throw new ConfigError('OA_ARTIFACTS_KEY', 'is for Azure Blob Storage: for S3, set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or run the host with an IAM role.');
  return { bucket: parsed[1]!, prefix: folders.map((part) => `${part}/`).join('') };
}

export async function openArtifactsStore(settings: ArtifactsSettings): Promise<ObjectStore> {
  return 'bucket' in settings ? (await import('./s3.ts')).openS3Store(settings) : openBlobStore(settings);
}
