/**
 * The Node host's own settings, beside the shared `HostConfig`:
 * `OA_DATA_DIR` (default `~/.open-artifacts-host`, or `~/.open-artifact-host` from before 0.23), `OA_PORT` (default 4900),
 * `OA_BIND` (default `127.0.0.1`; the host is meant to sit behind a
 * reverse proxy) and `OA_ASSETS_DIR` (default: this checkout's built
 * `dist/server`, with the editors the embedded type server serves). `OA_DATABASE_URL` moves the catalog out of the
 * data folder into Postgres (`database-env.ts`), and `OA_ARTIFACTS_URL` the artifacts into Azure Blob Storage
 * or S3 (`artifacts-env.ts`), with `OA_ARTIFACTS_CACHE_MB` (default 1024) of copies on this disk (`artifact-folders.ts`).
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError } from '../core/config.ts';
import { parseArtifactsEnv, type ArtifactsSettings } from './artifacts-env.ts';
import { parseDatabaseEnv, type PostgresSettings } from './database-env.ts';

export interface NodeHostEnv {
  /** Absolute folder of the catalog database and the artifacts. */
  dataDir: string;
  port: number;
  bind: string;
  /** Absolute folder with `editors/<type>/`, `shell/` and `support.js` (the type server's `assetsDir`). */
  assetsDir: string;
  /** The catalog's Postgres database; absent, it is `<dataDir>/host.db` (SQLite). */
  database?: PostgresSettings | null;
  /** Where the artifacts and published types are kept; absent, in the data folder. */
  artifacts?: ArtifactsSettings | null;
  /** With `artifacts`: how many bytes of copies stay on this disk, about. */
  artifactsCacheBytes?: number;
}

/** The repository's `dist/server`, resolved from this package (`packages/host/src/node/`). */
export const DEFAULT_ASSETS_DIR = fileURLToPath(new URL('../../../../dist/server', import.meta.url));

/**
 * The data folder before 0.23 (when Open Artifacts was "Open Artifact"): a host set up then keeps its catalog and
 * artifacts there, and goes on using it while there is no `~/.open-artifacts-host`.
 */
export const LEGACY_DATA_DIR = '.open-artifact-host';

/**
 * `OA_DATA_DIR` as an absolute folder (default `~/.open-artifacts-host`, or `~/.open-artifact-host` when only that one
 * exists).
 */
export function dataDirOf(env: Record<string, string | undefined>, userHome: string = homedir()): string {
  const named = env.OA_DATA_DIR?.trim();
  if (named) return resolve(named);
  const dir = join(userHome, '.open-artifacts-host');
  const legacy = join(userHome, LEGACY_DATA_DIR);
  return resolve(!existsSync(dir) && existsSync(legacy) ? legacy : dir);
}

export function parseNodeEnv(env: Record<string, string | undefined>): NodeHostEnv {
  const dataDir = dataDirOf(env);
  const portText = env.OA_PORT?.trim() || '4900';
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('OA_PORT', `must be a port number (0-65535), not "${portText}".`);
  const bind = env.OA_BIND?.trim() || '127.0.0.1';
  const given = env.OA_ASSETS_DIR?.trim();
  const assetsDir = resolve(given || DEFAULT_ASSETS_DIR);
  if (!existsSync(join(assetsDir, 'editors'))) {
    throw new ConfigError(
      'OA_ASSETS_DIR',
      given
        ? `${assetsDir} has no editors/ folder: point it at a built dist/server.`
        : `the editors are not built (${join(assetsDir, 'editors')} is missing): run \`npm run build\` in the Open Artifacts checkout first, or set OA_ASSETS_DIR to a built dist/server.`,
    );
  }
  const cache = env.OA_ARTIFACTS_CACHE_MB?.trim() || '1024';
  if (!/^[1-9]\d{0,7}$/.test(cache)) throw new ConfigError('OA_ARTIFACTS_CACHE_MB', `must be a number of megabytes from 1, not "${cache}".`);
  return { dataDir, port, bind, assetsDir, database: parseDatabaseEnv(env), artifacts: parseArtifactsEnv(env), artifactsCacheBytes: Number(cache) * 1024 * 1024 };
}
