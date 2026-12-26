/**
 * Where artifacts' folders are kept. Everything on the host works on an artifact as a plain folder on this computer
 * ({@link ArtifactFolders.rootOf}); this says how the folder gets there and where it is safe.
 *
 * - {@link localFolders}: `<dataDir>/artifacts/<id>` is the artifact, as it always was.
 * - {@link keptFolders}: the artifact is kept in an object store (`OA_ARTIFACTS_URL`), and the folder here is a copy
 *   while it is in use. It is fetched when something opens the artifact, what is written goes to the store about a
 *   second later, and it is dropped once nobody has used it for a while.
 *
 * In the store, an artifact is `artifacts/<id>/index.json` (each file's path, SHA-256, size and time) and
 * `artifacts/<id>/files/<sha256>`. A save writes the new contents first, then the index over the one it was made from
 * (`If-Match`), then deletes what the index no longer names: a reader finds a whole artifact at any moment, and a host
 * that is no longer the active one cannot write over the next one's work.
 *
 * What is written is found by looking at the folder, not by asking who wrote: the type server, the frame core, a Link
 * push and an agent all write plain files. A hint ({@link ArtifactFolders.changed}) makes the look happen soon, and an
 * artifact in use is looked at every few seconds anyway. A folder that is gone from this disk is never read as "every
 * file was deleted".
 *
 * `<dataDir>/artifact-copies/<id>.json` remembers what each copy was last saved as, and the saves whose answer never
 * came: one of those may be what the store has. After a crash on a disk that survived, a copy with changes that never
 * reached the store is saved then. A copy is only deleted when the store is known to have what it holds: if the artifact
 * has moved on in the store meanwhile, or is gone from it, the copy is set aside (`<dataDir>/set-aside/`).
 */

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ARTIFACT_ID, isRefusal, keptHashHolds, steadily, type KeptFileHash } from '@openartifactsai/protocol';
import { readAtOnce } from '@openartifactsai/protocol/workspace-files';
import { httpError } from '../core/http.ts';
import type { SiteLease } from './lease.ts';
import { eachOf, type ObjectStore } from './object-store.ts';

export interface ArtifactFolders {
  /** The artifact's folder on this computer, whether it is there or not. Refuses anything but an artifact id. */
  rootOf(id: string): string;
  /** Makes sure the folder is here, and says whether the artifact has one. To be asked before each use of it. */
  ready(id: string): Promise<boolean>;
  /** Everything in the folder now is safe when this settles; it fails when that cannot be said. */
  saved(id: string): Promise<void>;
  /** Something was written in the folder. */
  changed(id: string): void;
  /** Keeps the folder here until the answer is called (a long read of it). */
  hold(id: string): () => void;
  /** Its files (path → SHA-256 and size) when the folder is not here, without fetching it; null: read the folder. */
  listing(id: string): Promise<Map<string, { sha256: string; size: number }> | null>;
  /** Deletes the artifact for good. */
  remove(id: string): Promise<void>;
  /** Makes room for a new artifact under this id: what is there belongs to none, and is set aside. Not on a site's own disk. */
  clear?(id: string): Promise<void>;
  /** Tells which artifacts are open now, which are not dropped however long ago they were asked for. */
  watchOpen(open: () => Promise<Iterable<string>>): void;
  /** Saves what is not saved yet, and ends. */
  stop(): Promise<void>;
}

/** The folder of artifact `id` under `<dataDir>/artifacts`. */
function rootIn(dataDir: string, id: string): string {
  if (!ARTIFACT_ID.test(id)) throw httpError('invalid_argument', `Not an artifact id: ${id}`);
  return join(dataDir, 'artifacts', id);
}

/** Whether a folder is there. Throws when the disk refuses to say: an artifact would pass for gone. */
export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await steadily(() => stat(path))).isDirectory();
  } catch (error) {
    if (isRefusal(error)) throw error;
    return false;
  }
}

/** What this process has made, or is making, under an id. */
interface Making {
  running: number;
  made: boolean;
  /** One was refused after it was made, and may have reached the store all the same. */
  left: boolean;
}
const makings = new WeakMap<ArtifactFolders, Map<string, Making>>();

/**
 * Puts a new artifact's folder in place with `make`, and has it kept before it is answered for. One that cannot be kept
 * is not left behind, here or in the store: whoever tries again with its id must not find it taken.
 *
 * `orphan` says whether no artifact is listed under the id. A folder that is there all the same is what a host left that
 * ended before it listed it, and makes room; one that this process made is about to be listed.
 */
export async function makeFolder<T>(folders: ArtifactFolders, id: string, make: (root: string) => Promise<T>, orphan?: () => Promise<boolean>): Promise<T> {
  let ids = makings.get(folders);
  if (!ids) makings.set(folders, (ids = new Map()));
  const making = ids.get(id) ?? { running: 0, made: false, left: false };
  ids.set(id, making);
  making.running++;
  try {
    const alone = making.running === 1;
    if (making.left && alone) {
      await folders.remove(id);
      making.left = false;
    }
    // One that exists already is brought here, for `make` to find.
    let existed = await folders.ready(id);
    if (existed && alone && !making.made && folders.clear && (await orphan?.())) {
      await folders.clear(id);
      existed = false;
    }
    const made = await make(folders.rootOf(id));
    try {
      await folders.saved(id);
    } catch (error) {
      if (!existed) {
        making.left = true;
        await folders.remove(id).then(
          () => void (making.left = false),
          () => rm(folders.rootOf(id), { recursive: true, force: true }),
        );
      }
      throw error;
    }
    making.made = true;
    return made;
  } finally {
    making.running--;
    if (making.running === 0 && !making.made && !making.left) ids.delete(id);
  }
}

/** Artifacts on this computer's own disk. */
export function localFolders(dataDir: string): ArtifactFolders {
  const rootOf = (id: string): string => rootIn(dataDir, id);
  return {
    rootOf,
    ready: async (id) => isDirectory(rootOf(id)),
    saved: async () => undefined,
    changed: () => undefined,
    hold: () => () => undefined,
    listing: async () => null,
    // A folder replaced by a symbolic link loses only the link, never what it points at.
    remove: (id) => rm(rootOf(id), { recursive: true, force: true }),
    watchOpen: () => undefined,
    stop: async () => undefined,
  };
}

/** An artifact as the store's index has it. */
interface FolderIndex {
  openArtifacts: 'folder';
  v: 1;
  id: string;
  /** Names this save: how a host knows its own index again. */
  save: string;
  at: string;
  files: Record<string, { sha256: string; size: number; mtime: number }>;
  /** Folders with nothing in them, which no file's path tells of. */
  dirs: string[];
}

/** A file of a copy: its hash, and when that was read. */
interface CopyFile extends KeptFileHash {
  sha256: string;
}

/** A folder as it was looked at. */
interface Look {
  files: Map<string, CopyFile>;
  dirs: string[];
}

/** What `<dataDir>/artifact-copies/<id>.json` holds. */
interface CopyRecord {
  /** The store this is about ({@link ObjectStore.place}): another one knows nothing of the copy. */
  place: string;
  /** The last save the store is known to have taken; null: none yet. */
  saved: string | null;
  /** Saves sent after it whose answer is not known: the store may have any of them. */
  tried: string[];
  /** What the copy held at the latest of these. */
  files: Record<string, CopyFile>;
  dirs: string[];
}

interface Copy {
  id: string;
  /** The store's index this copy was last saved as or fetched from; null: the store has none yet. */
  etag: string | null;
  save: string | null;
  /** Saves sent since, whose answer is not known. With any, the store may hold something else than `kept`. */
  tried: string[];
  kept: Look;
  /** Contents known to be in the store, by hash. */
  stored: Set<string>;
  /** When it was last asked for. */
  usedAt: number;
  holds: number;
  timer: NodeJS.Timeout | null;
  /** Saves that failed one after the other, and how long the last one took that the store took at once, ms. */
  failures: number;
  tookMs: number;
}

export interface KeptFoldersOptions {
  dataDir: string;
  store: ObjectStore;
  /** Asked before an index is written: a host that is no longer the active one writes none. */
  lease?: Pick<SiteLease, 'confirm'>;
  log?: (line: string) => void;
  /** The store has a save of this artifact another host made while this one held it: this one has to end. */
  onTakenOver?: (error: Error) => void;
  /** Copies on this disk take at most about this many bytes; the ones used longest ago go first. */
  maxBytes?: number;
  /** Shorter times, for tests. */
  times?: { settleMs?: number; lookMs?: number; keepMs?: number };
}

/** After a hint, how long to wait for more of the same change, ms. */
const SETTLE_MS = 1_000;
const LONGEST_SETTLE_MS = 15_000;
/** How often an artifact in use is looked at without a hint, ms, and how long one counts as in use after it was asked for. */
const LOOK_MS = 5_000;
const IN_USE_MS = 60_000;
/** A copy nobody asked for in this long goes, ms: longer than a room stays open without use (`ROOM_IDLE_CLOSE_MS`). */
const KEEP_MS = 20 * 60_000;
const CACHE_BYTES = 1024 * 1024 * 1024;
const LONGEST_RETRY_MS = 30_000;
/** Transfers at a time for one artifact, and the bytes held in memory for all of them. */
const TRANSFERS = 8;
const MEMORY_BYTES = 64 * 1024 * 1024;
/** Artifacts worked on at a time when many are (at the start and the end). */
const AT_ONCE = 6;

const SHA256 = /^[0-9a-f]{64}$/;
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/**
 * A file being written beside its final name, as the type server, the frame core and the host name theirs (a random or
 * process number before `.tmp`): it is renamed or removed in a moment, so it is looked at again after one. If it is still
 * there, it is a file like any other: a page may call its own what it likes.
 */
const TEMPORARY = /^\.tmp-[0-9a-f]+$|\.(?:[0-9a-f]{8}|[0-9a-f]{16}|[0-9a-f-]{36}|\d+(?:\.[0-9a-z]+)?)\.tmp$/;
const TEMPORARY_MS = 100;
const plainPath = (path: string): boolean => path.length > 0 && !/[\\\0]/.test(path) && path.split('/').every((step) => step !== '' && step !== '.' && step !== '..');

/** A file's hash and size, both of the bytes that were read: it may be written meanwhile. */
async function hashFile(file: string): Promise<{ sha256: string; size: number }> {
  const whole = readAtOnce(file);
  if (whole) return { sha256: sha256(whole), size: whole.byteLength };
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).byteLength;
  }
  return { sha256: hash.digest('hex'), size };
}

/**
 * Looks at a folder: every plain file's hash (`known`'s where the file has not changed since) and the empty folders.
 * Null when the folder is not there. Symbolic links and files being written are left out.
 */
async function look(root: string, known: Map<string, CopyFile>): Promise<Look | null> {
  const files = new Map<string, CopyFile>();
  const dirs: string[] = [];
  const visit = async (at: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(at ? join(root, ...at.split('/')) : root, { withFileTypes: true });
    } catch (error) {
      if (at && isMissing(error)) return;
      throw error;
    }
    let empty = true;
    await eachOf(entries, 16, async (entry) => {
      const path = at ? `${at}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        empty = false;
        return visit(path);
      }
      if (!entry.isFile() || !plainPath(path)) return;
      const file = join(root, ...path.split('/'));
      try {
        if (TEMPORARY.test(entry.name) && !known.has(path)) await sleep(TEMPORARY_MS);
        const { size, mtimeMs } = await lstat(file);
        empty = false;
        const before = known.get(path);
        if (keptHashHolds(before, size, mtimeMs)) return void files.set(path, before!);
        const readAt = Date.now();
        files.set(path, { ...(await hashFile(file)), mtimeMs, readAt });
      } catch (error) {
        // Gone between the listing and here.
        if (!isMissing(error)) throw error;
      }
    });
    if (at && empty) dirs.push(at);
  };
  try {
    await visit('');
  } catch (error) {
    if (isMissing(error) && !(await isDirectory(root))) return null;
    throw error;
  }
  return { files, dirs: dirs.sort() };
}

/** Whether two looks hold the same contents (times aside). */
function same(a: Look, b: { files: Map<string, { sha256: string }>; dirs: string[] }): boolean {
  if (a.files.size !== b.files.size || a.dirs.length !== b.dirs.length) return false;
  for (const [path, file] of a.files) if (b.files.get(path)?.sha256 !== file.sha256) return false;
  return a.dirs.every((dir, i) => dir === b.dirs[i]);
}

/** Bytes in memory across every transfer: waits while there would be too many; one larger than all goes alone. */
class Memory {
  #used = 0;
  #waiting: (() => void)[] = [];
  readonly #most: number;
  constructor(most: number) {
    this.#most = most;
  }
  async with<T>(bytes: number, work: () => Promise<T>): Promise<T> {
    while (this.#used > 0 && this.#used + bytes > this.#most) await new Promise<void>((go) => this.#waiting.push(go));
    this.#used += bytes;
    try {
      return await work();
    } finally {
      this.#used -= bytes;
      for (const go of this.#waiting.splice(0)) go();
    }
  }
}

/** Artifacts kept in an object store, with copies here of the ones in use. */
export interface KeptFolders extends ArtifactFolders {
  /**
   * Takes up what an earlier run left on this disk: copies with changes that were never saved, and folders from before
   * the site kept them in the store.
   */
  recover(): Promise<void>;
  /** Drops the copy here, once it is saved (a command that made an artifact for the host to serve). */
  drop(id: string): Promise<void>;
}

export function keptFolders(options: KeptFoldersOptions): KeptFolders {
  const { dataDir, store } = options;
  const log = options.log ?? (() => undefined);
  const { settleMs = SETTLE_MS, lookMs = LOOK_MS, keepMs = KEEP_MS } = options.times ?? {};
  const maxBytes = options.maxBytes ?? CACHE_BYTES;
  const recordsDir = join(dataDir, 'artifact-copies');
  const asideDir = join(dataDir, 'set-aside');
  /** Folders on their way in or out, this run's own: whole ones move from or to their place in one step. */
  const allPassingDir = join(dataDir, 'artifacts-passing');
  const passingDir = join(allPassingDir, randomBytes(6).toString('hex'));
  const copies = new Map<string, Copy>();
  const memory = new Memory(MEMORY_BYTES);
  let stopping = false;
  let openNow: () => Promise<Iterable<string>> = async () => [];

  const rootOf = (id: string): string => rootIn(dataDir, id);
  const recordOf = (id: string): string => join(recordsDir, `${id}.json`);
  const indexKey = (id: string): string => `artifacts/${id}/index.json`;
  const fileKey = (id: string, hash: string): string => `artifacts/${id}/files/${hash}`;

  // ---- one thing at a time per artifact ----------------------------------------------------------------------------

  const lanes = new Map<string, Promise<unknown>>();
  const lane = <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const next = (lanes.get(id) ?? Promise.resolve()).then(work, work);
    const settled = next.catch(() => undefined).then(() => {
      if (lanes.get(id) === settled) lanes.delete(id);
    });
    lanes.set(id, settled);
    return next;
  };

  // ---- the store's side --------------------------------------------------------------------------------------------

  const readIndex = async (id: string): Promise<{ index: FolderIndex; etag: string } | null> => {
    const got = await store.get(indexKey(id));
    if (!got) return null;
    const index = JSON.parse(Buffer.from(got.bytes).toString('utf8')) as FolderIndex;
    if (index.openArtifacts !== 'folder' || index.v !== 1 || index.id !== id) throw new Error(`${store.place}/${indexKey(id)} is not an artifact's index this version reads.`);
    // It names files to write here: nothing but plain paths inside the folder.
    for (const [path, file] of Object.entries(index.files)) if (!plainPath(path) || !SHA256.test(file.sha256)) throw new Error(`${store.place}/${indexKey(id)} names a file that cannot be: ${JSON.stringify(path)}.`);
    for (const dir of index.dirs) if (!plainPath(dir)) throw new Error(`${store.place}/${indexKey(id)} names a folder that cannot be: ${JSON.stringify(dir)}.`);
    return { index, etag: got.etag };
  };
  const filesOf = (index: FolderIndex): Map<string, { sha256: string; size: number; mtime: number }> => new Map(Object.entries(index.files));

  // ---- this disk's side --------------------------------------------------------------------------------------------

  const writeRecord = async (id: string, record: CopyRecord): Promise<void> => {
    await mkdir(recordsDir, { recursive: true, mode: 0o700 });
    const temp = `${recordOf(id)}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temp, JSON.stringify(record), { mode: 0o600 });
    await steadily(() => rename(temp, recordOf(id)));
  };
  const readRecord = async (id: string): Promise<CopyRecord | null> => {
    try {
      const record = JSON.parse(await readFile(recordOf(id), 'utf8')) as CopyRecord;
      return typeof record.place === 'string' && Array.isArray(record.tried) && record.files && Array.isArray(record.dirs) ? record : null;
    } catch {
      return null;
    }
  };
  const lookOf = (record: CopyRecord): Look => ({ files: new Map(Object.entries(record.files)), dirs: record.dirs });

  /** Takes a folder out of its place in one step, to be deleted; answers where it is now. */
  const takeAway = async (id: string): Promise<string> => {
    await mkdir(passingDir, { recursive: true, mode: 0o700 });
    const away = join(passingDir, `${id}-${randomBytes(4).toString('hex')}`);
    await rename(rootOf(id), away);
    await rm(recordOf(id), { force: true });
    return away;
  };
  /** `why`: what is said of it in the log. */
  const setAside = async (id: string, why: string): Promise<void> => {
    // Straight to where it stays: what is on its way through `passingDir` goes at the next start.
    await mkdir(asideDir, { recursive: true, mode: 0o700 });
    const kept = join(asideDir, `${id}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    await rename(rootOf(id), kept);
    await rm(recordOf(id), { force: true });
    log(`Artifact ${id} ${why}: the copy that was on this disk is in ${kept}.`);
  };

  const copyOf = (id: string, given: Pick<Copy, 'etag' | 'save' | 'kept' | 'stored'> & { tried?: string[] }): Copy => {
    const copy: Copy = { id, tried: [], ...given, usedAt: Date.now(), holds: 0, timer: null, failures: 0, tookMs: 0 };
    copies.set(id, copy);
    return copy;
  };

  /** Brings an artifact here from the store. */
  const fetchFolder = async (id: string, { index, etag }: { index: FolderIndex; etag: string }): Promise<Copy> => {
    await mkdir(passingDir, { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, 'artifacts'), { recursive: true });
    const temp = join(passingDir, `${id}-${randomBytes(4).toString('hex')}`);
    const kept: Look = { files: new Map(), dirs: [...index.dirs] };
    const stored = new Set<string>();
    try {
      await mkdir(temp);
      for (const dir of index.dirs) await mkdir(join(temp, ...dir.split('/')), { recursive: true });
      await eachOf(filesOf(index), TRANSFERS, ([path, { sha256: hash, size, mtime }]) =>
        memory.with(size, async () => {
          const got = await store.get(fileKey(id, hash));
          if (!got) throw new Error(`${path} of artifact ${id} is missing in ${store.place} (${fileKey(id, hash)}).`);
          if (sha256(got.bytes) !== hash) throw new Error(`${path} of artifact ${id} is damaged in ${store.place} (${fileKey(id, hash)}).`);
          const file = join(temp, ...path.split('/'));
          await mkdir(dirname(file), { recursive: true });
          const readAt = Date.now();
          await writeFile(file, got.bytes);
          await utimes(file, mtime / 1000, mtime / 1000);
          const info = await lstat(file);
          kept.files.set(path, { sha256: hash, size: info.size, mtimeMs: info.mtimeMs, readAt });
          stored.add(hash);
        }),
      );
      // What is not in the folder is taken for deleted from then on, and then deleted from the store: it has to be whole.
      const whole = await look(temp, kept.files);
      if (!whole || !same(whole, { files: filesOf(index), dirs: index.dirs })) throw new Error(`the files of artifact ${id} did not all arrive on this disk as ${store.place} has them.`);
      await writeRecord(id, { place: store.place, saved: index.save, tried: [], files: Object.fromEntries(kept.files), dirs: kept.dirs });
      await rename(temp, rootOf(id));
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
    return copyOf(id, { etag, save: index.save, kept, stored });
  };

  /** The copy of an artifact nothing here knows of yet: what is on this disk, squared with the store, or fetched. */
  const load = async (id: string): Promise<Copy | null> => {
    const remote = await readIndex(id);
    if (!(await isDirectory(rootOf(id)))) return remote ? fetchFolder(id, remote) : null;
    const record = await readRecord(id);
    const base = record ? lookOf(record) : null;
    const here = record?.place === store.place;
    if (!remote) {
      if (!record || !here || record.saved === null) {
        // Made just now, or before the site kept its artifacts in this store, or its first save did not get through.
        const copy = copyOf(id, { etag: null, save: null, tried: here ? [...record.tried] : [], kept: { files: new Map(), dirs: [] }, stored: new Set() });
        try {
          await save(copy);
        } catch (error) {
          forget(copy);
          throw error;
        }
        return copy;
      }
      // It was in the store and is not any more. This may be the only copy there is: it is not for this code to delete.
      await setAside(id, `is gone from ${store.place}`);
      return null;
    }
    const there = { files: filesOf(remote.index), dirs: remote.index.dirs };
    const stored = new Set([...there.files.values()].map((file) => file.sha256));
    if (record && (record.saved === remote.index.save || record.tried.includes(remote.index.save))) {
      // This disk's own last save, and perhaps changes after it.
      const kept: Look = { files: new Map(), dirs: remote.index.dirs };
      for (const [path, file] of there.files) {
        const known = base!.files.get(path);
        kept.files.set(path, known?.sha256 === file.sha256 ? known : { sha256: file.sha256, size: file.size, mtimeMs: -1, readAt: 0 });
      }
      // A save sent after the one the store has may still arrive: it would be this disk's own, too.
      const copy = copyOf(id, { etag: remote.etag, save: remote.index.save, tried: record.tried.slice(record.tried.indexOf(remote.index.save) + 1), kept, stored });
      schedule(copy, 0);
      return copy;
    }
    const now = await look(rootOf(id), base?.files ?? new Map());
    if (now && same(now, there)) return copyOf(id, { etag: remote.etag, save: remote.index.save, kept: now, stored });
    // As the store had it once, and nothing since: only then is the copy no loss.
    const superseded = !now || (here && record!.tried.length === 0 && same(now, base!));
    if (superseded) await rm(await takeAway(id), { recursive: true, force: true });
    else await setAside(id, 'was changed elsewhere while this computer held changes of its own that were not saved');
    return fetchFolder(id, remote);
  };

  // ---- saving ------------------------------------------------------------------------------------------------------

  /** Brings the store up to what the folder holds now. In the artifact's lane. */
  const save = async (copy: Copy): Promise<void> => {
    const { id } = copy;
    const started = Date.now();
    const { retried } = store;
    const now = await look(rootOf(id), copy.kept.files);
    if (!now) {
      log(`The copy of artifact ${id} is gone from this disk; it is fetched again from ${store.place} when it is next opened.`);
      forget(copy);
      return;
    }
    if (copy.etag !== null && copy.tried.length === 0 && same(now, copy.kept)) {
      copy.kept = now;
      return;
    }
    // Contents by hash, each once; what is sent is what was hashed, whatever happened to the file since the look.
    let moved = false;
    const seen = new Map<string, string[]>();
    for (const [path, file] of now.files) if (!copy.stored.has(file.sha256)) seen.set(file.sha256, [...(seen.get(file.sha256) ?? []), path]);
    await eachOf(seen, TRANSFERS, async ([hash, paths]) => {
      for (const path of paths) {
        if (copy.stored.has(hash)) return;
        const known = now.files.get(path)!;
        await memory.with(known.size, async () => {
          let bytes: Uint8Array;
          const readAt = Date.now();
          try {
            const file = join(rootOf(id), ...path.split('/'));
            bytes = readAtOnce(file) ?? (await readFile(file));
          } catch (error) {
            if (!isMissing(error)) throw error;
            now.files.delete(path);
            moved = true;
            return;
          }
          const is = sha256(bytes);
          if (is !== hash) {
            now.files.set(path, { sha256: is, size: bytes.byteLength, mtimeMs: known.mtimeMs, readAt: Math.min(readAt, known.readAt) });
            moved = true;
          }
          if (copy.stored.has(is)) return;
          await store.put(fileKey(id, is), bytes);
          copy.stored.add(is);
        });
      }
    });

    const next = randomBytes(12).toString('hex');
    const index: FolderIndex = {
      openArtifacts: 'folder',
      v: 1,
      id,
      save: next,
      at: new Date().toISOString(),
      files: Object.fromEntries([...now.files].map(([path, file]) => [path, { sha256: file.sha256, size: file.size, mtime: Math.round(file.mtimeMs) }])),
      dirs: now.dirs,
    };
    const body = Buffer.from(JSON.stringify(index));
    const note = (): Promise<void> => writeRecord(id, { place: store.place, saved: copy.save, tried: copy.tried, files: Object.fromEntries(now.files), dirs: now.dirs });
    // Noted first: whatever becomes of this, the index in the store is still known as this disk's own.
    copy.tried.push(next);
    await note();
    await options.lease?.confirm();
    let etag: string | undefined;
    while (etag === undefined) {
      etag = (await store.put(indexKey(id), body, { match: copy.etag, type: 'application/json' }))?.etag;
      if (etag !== undefined) break;
      // Not over what this copy was made from. Ours all the same when this or an earlier save got through and only its
      // answer was lost.
      const there = await readIndex(id);
      const mine = there ? copy.tried.indexOf(there.index.save) : -1;
      if (there && there.index.save === next) etag = there.etag;
      else if (there && mine >= 0) {
        // This one goes over it. Those before it cannot get through any more, so this comes to an end.
        copy.etag = there.etag;
        copy.save = there.index.save;
        copy.tried = copy.tried.slice(mine + 1);
        for (const { sha256: hash } of filesOf(there.index).values()) copy.stored.add(hash);
      } else if (there && there.etag === copy.etag) throw new Error(`${store.place} did not take the index of artifact ${id}.`);
      else {
        const error = new Error(`Artifact ${id} was saved to ${store.place} by another host while this one was using it.`);
        options.onTakenOver?.(error);
        throw error;
      }
    }
    copy.etag = etag;
    copy.save = next;
    copy.tried = [];
    copy.kept = now;
    // What the artifact's saves cost, which sets how often there is one: not what waiting for the store came to, nor what
    // had piled up meanwhile.
    if (store.retried === retried && copy.failures === 0) copy.tookMs = Date.now() - started;
    await note();
    const named = new Set([...now.files.values()].map((file) => file.sha256));
    const stale = [...copy.stored].filter((hash) => !named.has(hash));
    // Nothing names them any more; one that stays behind costs space, nothing else.
    await eachOf(stale, TRANSFERS, async (hash) => {
      copy.stored.delete(hash);
      await store.delete(fileKey(id, hash));
    }).catch((error: unknown) => log(`Old files of artifact ${id} stay in ${store.place}: ${messageOf(error)}`));
    if (moved) schedule(copy);
  };

  const forget = (copy: Copy): void => {
    if (copy.timer) clearTimeout(copy.timer);
    copy.timer = null;
    if (copies.get(copy.id) === copy) copies.delete(copy.id);
  };

  /** Saves asked for and not begun yet: whoever asks meanwhile waits for the same one. */
  const queued = new Map<string, Promise<void>>();
  const saveSoon = (copy: Copy): Promise<void> => {
    let next = queued.get(copy.id);
    if (!next) {
      next = lane(copy.id, async () => {
        queued.delete(copy.id);
        if (copy.timer) clearTimeout(copy.timer);
        copy.timer = null;
        if (copies.get(copy.id) !== copy) return;
        try {
          await save(copy);
          if (copy.failures > 0) log(`Artifact ${copy.id} is saved to ${store.place} again.`);
          copy.failures = 0;
        } catch (error) {
          if (copy.failures++ === 0) log(`Artifact ${copy.id} is not saved to ${store.place}: ${messageOf(error)}. It is tried again.`);
          schedule(copy, Math.min(LONGEST_RETRY_MS, settleMs * 2 ** copy.failures));
          throw error;
        }
      });
      queued.set(copy.id, next);
    }
    return next;
  };
  /** Saves after a while: longer where a save takes long, so that a large artifact in constant change is not always being sent. */
  const schedule = (copy: Copy, after = Math.min(LONGEST_SETTLE_MS, Math.max(settleMs, copy.tookMs * 4))): void => {
    if (copy.timer || stopping) return;
    copy.timer = setTimeout(() => {
      copy.timer = null;
      saveSoon(copy).catch(() => undefined);
    }, after);
    copy.timer.unref();
  };

  // ---- dropping what nobody uses -----------------------------------------------------------------------------------

  const drop = async (copy: Copy, mayGo: () => boolean): Promise<void> =>
    lane(copy.id, async () => {
      if (copies.get(copy.id) !== copy || !mayGo()) return;
      await save(copy);
      // Asked for while it was saved: it stays. From here to its removal nothing else runs, and whoever asks then waits
      // for this lane and fetches it again.
      if (copies.get(copy.id) !== copy || !mayGo()) return;
      forget(copy);
      let away: string;
      try {
        away = await takeAway(copy.id);
      } catch (error) {
        // Something still has it open (Windows): another time.
        copies.set(copy.id, copy);
        throw error;
      }
      await rm(away, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    });

  const sizeOf = (copy: Copy): number => [...copy.kept.files.values()].reduce((sum, file) => sum + file.size, 0);

  let looking: Promise<void> | null = null;
  const lookAround = async (): Promise<void> => {
    const open = new Set(await openNow());
    const at = Date.now();
    const inUse = (copy: Copy): boolean => open.has(copy.id) || copy.holds > 0 || Date.now() - copy.usedAt < IN_USE_MS;
    await eachOf([...copies.values()], AT_ONCE, async (copy) => {
      if (copy.timer || !inUse(copy)) return;
      await saveSoon(copy).catch(() => undefined);
    });
    let bytes = [...copies.values()].reduce((sum, copy) => sum + sizeOf(copy), 0);
    for (const copy of [...copies.values()].sort((a, b) => a.usedAt - b.usedAt)) {
      const { usedAt } = copy;
      const idle = !open.has(copy.id) && copy.holds === 0;
      if (!idle || !(at - usedAt > keepMs || (bytes > maxBytes && at - usedAt > Math.min(IN_USE_MS, keepMs)))) continue;
      bytes -= sizeOf(copy);
      await drop(copy, () => copy.usedAt === usedAt && copy.holds === 0).catch((error: unknown) => log(`The copy of artifact ${copy.id} stays on this disk: ${messageOf(error)}`));
    }
  };
  const round = setInterval(() => {
    if (looking || stopping) return;
    looking = lookAround()
      .catch((error: unknown) => log(`artifact copies: ${messageOf(error)}`))
      .finally(() => {
        looking = null;
      });
  }, lookMs);
  round.unref();

  /** Deletes an artifact from the store. The index first: from then on it is gone, and a failure further on only leaves files nobody names. */
  const removeKept = async (id: string): Promise<void> => {
    await store.delete(indexKey(id));
    await eachOf(store.list(`artifacts/${id}/`), TRANSFERS, (key) => store.delete(key));
  };

  const unavailable = (id: string, error: unknown): Error => {
    log(`Artifact ${id}: ${messageOf(error)}`);
    return httpError('unavailable', "The artifact's files cannot be reached right now. Try again in a moment.", { status: 503 });
  };

  const folders: KeptFolders = {
    rootOf,

    async ready(id) {
      rootOf(id);
      const have = copies.get(id);
      if (have) {
        have.usedAt = Date.now();
        return true;
      }
      try {
        return await lane(id, async () => {
          const copy = copies.get(id) ?? (await load(id));
          if (copy) copy.usedAt = Date.now();
          return copy !== null;
        });
      } catch (error) {
        throw unavailable(id, error);
      }
    },

    async saved(id) {
      const have = copies.get(id);
      if (!have) {
        // Not known yet: a folder made just now. Taking it up saves it.
        if (!(await folders.ready(id))) throw httpError('not_found', `Artifact ${id} has no folder on this host.`, { status: 404 });
        return;
      }
      have.usedAt = Date.now();
      try {
        await saveSoon(have);
      } catch (error) {
        throw unavailable(id, error);
      }
    },

    changed(id) {
      const copy = copies.get(id);
      if (copy) schedule(copy);
    },

    hold(id) {
      const copy = copies.get(id);
      if (!copy) return () => undefined;
      copy.holds++;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        copy.holds--;
        copy.usedAt = Date.now();
      };
    },

    async listing(id) {
      if (copies.has(id) || lanes.has(id) || (await isDirectory(rootOf(id)))) return null;
      try {
        const remote = await readIndex(id);
        return remote && new Map([...filesOf(remote.index)].map(([path, { sha256: hash, size }]) => [path, { sha256: hash, size }]));
      } catch (error) {
        throw unavailable(id, error);
      }
    },

    remove(id) {
      const root = rootOf(id);
      return lane(id, async () => {
        const copy = copies.get(id);
        if (copy) forget(copy);
        await options.lease?.confirm();
        await store.delete(indexKey(id));
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
        await rm(recordOf(id), { force: true, maxRetries: 5, retryDelay: 40 });
        await removeKept(id);
      });
    },

    async clear(id) {
      // Brought here first, to be set aside; one that cannot be brought whole is no use to anybody.
      await folders.ready(id).catch(() => false);
      await lane(id, async () => {
        const copy = copies.get(id);
        if (copy) forget(copy);
        await options.lease?.confirm();
        if (await isDirectory(rootOf(id))) await setAside(id, 'was listed nowhere, and an artifact with its id is being published');
        await removeKept(id);
      });
    },

    watchOpen(open) {
      openNow = open;
    },

    async recover() {
      // What an earlier run left on its way. This run's own are in use: somebody may be opening an artifact already.
      for (const name of await readdir(allPassingDir).catch(() => [])) {
        if (join(allPassingDir, name) !== passingDir) await rm(join(allPassingDir, name), { recursive: true, force: true });
      }
      const names = await readdir(join(dataDir, 'artifacts')).catch(() => []);
      const ids = names.filter((name) => ARTIFACT_ID.test(name));
      if (ids.length === 0) return;
      log(`${ids.length} artifact folder(s) on this disk: checking them against ${store.place}.`);
      let failed = 0;
      let aside = 0;
      await eachOf(ids, AT_ONCE, async (id) => {
        if (stopping || copies.has(id)) return;
        await folders.ready(id).then(
          (kept) => void (kept || aside++),
          () => void failed++,
        );
      });
      if (stopping) return;
      if (failed > 0) log(`${failed} artifact folder(s) could not be checked; each is tried again when it is opened.`);
      else log(aside > 0 ? `The other artifact folders on this disk are in the store; ${aside} were set aside.` : 'The artifact folders on this disk are in the store.');
    },

    async drop(id) {
      const copy = copies.get(id);
      if (copy) await drop(copy, () => true);
    },

    async stop() {
      stopping = true;
      clearInterval(round);
      await looking;
      const unsaved: string[] = [];
      await eachOf([...copies.values()], AT_ONCE, async (copy) => {
        // The store may be away for a moment, and this is the last chance.
        for (let attempt = 1; ; attempt++) {
          try {
            return await saveSoon(copy);
          } catch {
            if (attempt === 3) return void unsaved.push(copy.id);
            await sleep(settleMs);
          }
        }
      });
      for (const copy of [...copies.values()]) forget(copy);
      if (unsaved.length > 0) log(`Not saved to ${store.place}, and only on this disk (${join(dataDir, 'artifacts')}): ${unsaved.join(', ')}`);
    },
  };
  return folders;
}
