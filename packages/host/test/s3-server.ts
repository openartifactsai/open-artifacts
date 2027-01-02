/**
 * The part of S3's REST API the host uses, in this process: whole objects with etags, conditions on writes, listing in
 * pages. `fault` says what goes wrong with the next requests. It checks no signature (Versity S3 Gateway does, in CI).
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { devNull } from 'node:os';

export interface Seen {
  method: string;
  /** The object's key; empty for the bucket itself. */
  name: string;
  headers: IncomingMessage['headers'];
  query: URLSearchParams;
}

/**
 * A status and its error code: answered, and nothing is done. `'lost'`: it is done, and the connection ends before the
 * answer. `'cut'`: the connection ends in the middle of an object. `'stuck'`: an object stops in the middle, and nothing
 * more comes.
 */
type Fault = [status: number, code: string] | 'lost' | 'cut' | 'stuck' | undefined;

export interface S3Server {
  /** `OA_ARTIFACTS_URL` and the AWS SDK's variables for it, with nothing of the person's own `~/.aws`. */
  env: Record<string, string>;
  objects: Map<string, { bytes: Buffer; etag: string }>;
  seen: Seen[];
  /** Asked for each request. */
  fault: ((seen: Seen) => Fault) | null;
  /** Takes the conditions of a write and writes all the same, as some services do. */
  careless: boolean;
  text(name: string): string | undefined;
  names(prefix?: string): string[];
  stop(): Promise<void>;
}

const escapeXml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function startS3Server(options: { bucket?: string; pageSize?: number } = {}): Promise<S3Server> {
  const { bucket = 'acme-site', pageSize = 1_000 } = options;
  const objects = new Map<string, { bytes: Buffer; etag: string }>();
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const [, box, ...rest] = url.pathname.split('/').map(decodeURIComponent);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const one: Seen = { method: req.method!, name: rest.join('/'), headers: req.headers, query: url.searchParams };
    seen.push(one);
    const answer = (status: number, headers: Record<string, string> = {}, body?: Buffer | string): void => void res.writeHead(status, headers).end(body);
    const refuse = (status: number, code: string): void => answer(status, { 'content-type': 'application/xml' }, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}, says the stand-in</Message></Error>`);
    const fault = api.fault?.(one);
    if (Array.isArray(fault)) return refuse(...fault);
    if (fault === 'lost') res.writeHead = (() => res.destroy()) as never;
    if (box !== bucket) return refuse(404, 'NoSuchBucket');
    if (!one.name) {
      const names = api.names(url.searchParams.get('prefix') ?? '');
      const from = Number(url.searchParams.get('continuation-token') || 0);
      const most = Math.min(pageSize, Number(url.searchParams.get('max-keys') || pageSize));
      const more = from + most < names.length;
      const listed = names.slice(from, from + most).map((name) => `<Contents><Key>${escapeXml(name)}</Key><Size>${objects.get(name)!.bytes.byteLength}</Size></Contents>`);
      return answer(200, { 'content-type': 'application/xml' }, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${more}</IsTruncated>${listed.join('')}${more ? `<NextContinuationToken>${from + most}</NextContinuationToken>` : ''}</ListBucketResult>`);
    }
    const have = objects.get(one.name);
    if (req.method === 'GET') {
      if (!have) return refuse(404, 'NoSuchKey');
      if (fault !== 'cut' && fault !== 'stuck') return answer(200, { etag: have.etag }, have.bytes);
      res.writeHead(200, { etag: have.etag, 'content-length': String(have.bytes.byteLength) });
      return void res.write(have.bytes.subarray(0, have.bytes.byteLength >> 1), () => void (fault === 'cut' && res.destroy()));
    }
    if (req.method === 'DELETE') {
      objects.delete(one.name);
      return answer(204);
    }
    if (req.method !== 'PUT') return refuse(405, 'MethodNotAllowed');
    if (!api.careless) {
      if (req.headers['if-none-match'] === '*' && have) return refuse(412, 'PreconditionFailed');
      if (req.headers['if-match'] && !have) return refuse(404, 'NoSuchKey');
      if (req.headers['if-match'] && req.headers['if-match'] !== have?.etag) return refuse(412, 'PreconditionFailed');
    }
    const bytes = Buffer.concat(chunks);
    const etag = `"${createHash('md5').update(bytes).digest('hex')}"`;
    objects.set(one.name, { bytes, etag });
    answer(200, { etag });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const api: S3Server = {
    env: {
      OA_ARTIFACTS_URL: `s3://${bucket}`,
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'test-access',
      AWS_SECRET_ACCESS_KEY: 'test-secret',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
      AWS_EC2_METADATA_DISABLED: 'true',
    },
    objects,
    seen,
    fault: null,
    careless: false,
    text: (name) => objects.get(name)?.bytes.toString('utf8'),
    names: (prefix = '') => [...objects.keys()].filter((name) => name.startsWith(prefix)).sort(),
    async stop() {
      const closed = new Promise<void>((done) => server.close(() => done()));
      server.closeAllConnections();
      await closed;
    },
  };
  return api;
}
