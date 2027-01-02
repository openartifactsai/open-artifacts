/**
 * Where a host keeps files outside its own disk: named objects, written whole. What a cloud's storage has to do for
 * `artifact-folders.ts`; `azure-blob.ts` and `s3.ts` are two, and another service is another implementation of this.
 */
export interface ObjectStore {
  /** Where it is, for the log (no secret). */
  readonly place: string;
  /** How many requests were sent again so far, because the store did not answer or was busy. */
  readonly retried: number;
  /** Throws when the store cannot be used as it is set up. */
  check(): Promise<void>;
  /** An object's bytes and etag, or null when there is none. */
  get(key: string): Promise<{ bytes: Uint8Array; etag: string } | null>;
  /**
   * Writes an object whole. With `match` only over the object that has this etag, or (null) only where there is none:
   * answers null, and writes nothing, when that does not hold.
   */
  put(key: string, bytes: Uint8Array, options?: { match?: string | null; type?: string }): Promise<{ etag: string } | null>;
  /** Deletes an object; one that is not there is not an error. */
  delete(key: string): Promise<void>;
  /** The keys that start with `prefix`. */
  list(prefix: string): AsyncIterable<string>;
}

/** Runs `work` over `items`, at most `atOnce` at a time; the first failure ends it once what is under way is done. */
export async function eachOf<T>(items: Iterable<T> | AsyncIterable<T>, atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  const source = Symbol.asyncIterator in items ? items[Symbol.asyncIterator]() : items[Symbol.iterator]();
  let failed: { error: unknown } | null = null;
  const run = async (): Promise<void> => {
    while (!failed) {
      const next = await source.next();
      if (next.done) return;
      await work(next.value);
    }
  };
  await Promise.all(
    Array.from({ length: atOnce }, () =>
      run().catch((error: unknown) => {
        failed ??= { error };
      }),
    ),
  );
  if (failed) throw (failed as { error: unknown }).error;
}
