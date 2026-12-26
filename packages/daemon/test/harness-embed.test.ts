/**
 * Embedding (`harness-embed.ts`) and view context (`harness-view.ts`): the origins answer, the hosts' origins, the
 * one-time view tickets (single use, bound to their connection, expiring, queued commands), and `view.context`
 * through the type's `context` action with its throttled event. The second half runs a daemon: a URL-entry type with
 * a non-loopback address, a local type server starting and stopping, a type added, and a URL-entry type whose
 * `context` action a stub server answers.
 */

import { TEST_HOME, tempDir, until, untilWatched } from './helpers.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  HARNESS_PATH,
  HARNESS_SUBPROTOCOL,
  MAX_HOST_DESTINATIONS,
  MAX_HOST_TEXT,
  artifactIdOf,
  type DaemonState,
  type EmbedOriginsEvent,
  type EmbedResponse,
  type HarnessEvent,
  type ShellEventParams,
  type ToolCallResult,
  type ViewContextEvent,
} from '@openartifactsai/protocol';
import { api, readDaemon } from '../src/client.ts';
import { startDaemon, type Daemon } from '../src/daemon.ts';
import { EmbedViews, MAX_QUEUED, embedOrigins, hostCommandOf, localArtifactIdOf, shellEventOf, type ViewSink } from '../src/harness-embed.ts';
import { CONTEXT_EVENT_MS, ViewContexts, type ViewRecord } from '../src/harness-view.ts';
import type { AdapterConnection } from '../src/harness.ts';

// ---- units -------------------------------------------------------------------------------------------------------

/** A stand-in adapter connection: what it was called with. */
function conn(caps: Record<string, unknown> = { open: { embed: 'view', origins: ['app://host'] } }): AdapterConnection & { calls: Array<{ method: string; params: unknown }> } {
  const calls: Array<{ method: string; params: unknown }> = [];
  return {
    id: Math.random().toString(36).slice(2),
    authed: true,
    subscribed: true,
    harness: 'host-app',
    caps,
    calls,
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { ok: true };
    },
    notify: () => undefined,
    close: () => undefined,
  } as unknown as AdapterConnection & { calls: typeof calls };
}

function sink(): ViewSink & { got: unknown[]; ended: boolean } {
  const s = { got: [] as unknown[], ended: false, send: (c: unknown) => void s.got.push(c), end: () => void (s.ended = true) };
  return s;
}

const SHELL = 'http://127.0.0.1:4800/a/art_one';

test('embedOrigins: daemon, one frame pattern, local servers with theirs, URL entries with remote marked', () => {
  const out = embedOrigins({
    daemon: 'http://127.0.0.1:4800',
    port: 4800,
    types: [
      { id: 'slides', entry: { kind: 'static' } },
      { id: 'docs', entry: { kind: 'static' } },
      { id: 'far', entry: { kind: 'url', url: 'https://types.example.com/far/{id}' } },
      { id: 'near', entry: { kind: 'url', url: 'http://127.0.0.1:9000/near/{id}' } },
      { id: 'served', entry: { kind: 'server', url: null } },
    ],
    running: [
      { type: 'served', base: 'http://127.0.0.1:5123/' },
      { type: 'faraway', base: 'https://types.example.net:8443/' },
    ],
  });
  assert.deepEqual(out.origins, [
    'http://127.0.0.1:4800',
    'http://*.frame.localhost:4800',
    'https://types.example.com',
    'http://127.0.0.1:9000',
    'http://127.0.0.1:5123',
    'http://*.frame.localhost:5123',
    'https://types.example.net:8443',
  ]);
  assert.deepEqual(out.entries[1], { pattern: 'http://*.frame.localhost:4800', kind: 'frame', remote: false });
  assert.deepEqual(out.entries[2], { origin: 'https://types.example.com', kind: 'url', type: 'far', remote: true });
  assert.deepEqual(out.entries[3], { origin: 'http://127.0.0.1:9000', kind: 'url', type: 'near', remote: false });
  assert.deepEqual(out.entries[4], { origin: 'http://127.0.0.1:5123', kind: 'server', type: 'served', remote: false });
  // A local server's per-artifact origins (frame-host gives each original artifact one); none for a server elsewhere.
  assert.deepEqual(out.entries[5], { pattern: 'http://*.frame.localhost:5123', kind: 'frame', type: 'served', remote: false });
  assert.deepEqual(out.entries[6], { origin: 'https://types.example.net:8443', kind: 'server', type: 'faraway', remote: true });
});

test('EmbedViews: origins change is broadcast once, host origins come from connected adapters', () => {
  const events: HarnessEvent[] = [];
  const conns = [conn(), conn({ open: { embed: 'frame', origins: ['https://app.example.com/', '*', 'null', 'javascript:alert(1)'] } }), conn({ open: true })];
  const views = new EmbedViews({ broadcast: (e) => events.push(e), connections: () => conns });
  try {
    let running = ['http://127.0.0.1:5000/'];
    views.setOrigins(() => embedOrigins({ daemon: 'http://127.0.0.1:4800', port: 4800, types: [], running: running.map((base) => ({ type: 't', base })) }));
    views.originsChanged();
    assert.equal(events.length, 0, 'nothing changed');
    running = [];
    views.originsChanged();
    views.originsChanged();
    assert.equal(events.length, 1);
    assert.deepEqual((events[0] as EmbedOriginsEvent).origins, ['http://127.0.0.1:4800']);
    assert.equal(events[0]!.type, 'embed/origins');
    assert.deepEqual(views.hostOrigins(), ['app://host', 'https://app.example.com']);
  } finally {
    views.close();
  }
});

test('tickets: only for top-level views; single use; bound to the artifact; the key brings a reload back', () => {
  const views = new EmbedViews({ broadcast: () => undefined, connections: () => [] });
  try {
    const framed = views.issue(conn({ open: { embed: 'frame', origins: [] } }), { session: 's', artifactId: 'art_one', shellUrl: SHELL });
    assert.deepEqual(framed, { embed_url: SHELL }, 'a framing adapter gets the plain Shell address');

    const c = conn();
    const { view, embed_url } = views.issue(c, { session: 's1', artifactId: 'art_one', shellUrl: SHELL });
    assert.ok(view && view.length >= 32);
    assert.equal(new URL(embed_url).searchParams.get('oa_view'), view);
    assert.throws(() => views.claim(view!, 'art_two', null, sink()), /No such view/, "another artifact's Shell cannot claim it");
    const first = sink();
    const claimed = views.claim(view!, 'art_one', null, first);
    assert.equal(claimed.session, 's1');
    assert.throws(() => views.claim(view!, 'art_one', null, sink()), /No such view/, 'a used ticket is refused');
    assert.throws(() => views.claim(view!, 'art_one', 'wrong-key', sink()), /No such view/, 'a wrong key is refused');
    // The same Shell back with its key: the old stream ends.
    const again = sink();
    views.claim(view!, 'art_one', claimed.key, again);
    assert.equal(first.ended, true);
  } finally {
    views.close();
  }
});

test('tickets: commands of another connection are refused; commands before the Shell connects wait', () => {
  const views = new EmbedViews({ broadcast: () => undefined, connections: () => [] });
  try {
    const owner = conn();
    const other = conn();
    const { view } = views.issue(owner, { session: null, artifactId: 'art_one', shellUrl: SHELL });
    assert.throws(() => views.command(other, { view, command: { openArtifacts: 'goto', hash: '#x' } }), /No such view of this connection/);
    assert.throws(() => views.command(owner, { view, command: { openArtifacts: 'eval', code: '1' } }), /host_hello or goto/);
    for (let i = 0; i < MAX_QUEUED + 5; i++) views.command(owner, { view, command: { openArtifacts: 'goto', hash: `#${i}` } });
    views.command(owner, { view, command: { openArtifacts: 'host_hello', caps: { sessions: true, evil: true }, agentName: 'A', script: 'x' } });
    const s = sink();
    views.claim(view!, 'art_one', null, s);
    assert.equal(s.got.length, MAX_QUEUED, 'the queue keeps the newest commands');
    assert.deepEqual(s.got.at(-1), { openArtifacts: 'host_hello', caps: { sessions: true }, agentName: 'A' }, 'commands are reduced to their fields');
    views.command(owner, { view, command: { openArtifacts: 'goto', hash: '#live' } });
    assert.deepEqual(s.got.at(-1), { openArtifacts: 'goto', hash: '#live' });
  } finally {
    views.close();
  }
});

test('tickets: expire unclaimed; a view whose Shell left expires after the grace; a dropped connection ends its views', () => {
  let now = 1_000_000;
  const views = new EmbedViews({ broadcast: () => undefined, connections: () => [], ticketMs: 1000, graceMs: 500, now: () => now });
  try {
    const c = conn();
    const late = views.issue(c, { session: null, artifactId: 'art_one', shellUrl: SHELL }).view!;
    now += 1001;
    assert.throws(() => views.claim(late, 'art_one', null, sink()), /No such view/, 'an expired ticket is refused');

    const { view } = views.issue(c, { session: null, artifactId: 'art_one', shellUrl: SHELL });
    const s = sink();
    const { key } = views.claim(view!, 'art_one', null, s);
    now += 60_000;
    views.sweep();
    assert.equal(views.size, 1, 'a connected view does not expire');
    views.detach(view!, s);
    now += 501;
    assert.throws(() => views.event(view!, key, { openArtifacts: 'close' }), /No such view/, 'events after the grace are refused');
    assert.throws(() => views.claim(view!, 'art_one', key, sink()), /No such view/, 'gone after the grace');

    const stale = views.issue(c, { session: null, artifactId: 'art_one', shellUrl: SHELL }).view!;
    const staleSink = sink();
    views.claim(stale, 'art_one', null, staleSink);
    views.detach(stale, staleSink);
    now += 501;
    assert.deepEqual(views.openersOf('art_one'), [], 'expired detached view is swept before listing openers');

    const kept = views.issue(c, { session: null, artifactId: 'art_one', shellUrl: SHELL }).view!;
    const live = sink();
    views.claim(kept, 'art_one', null, live);
    views.dropConnection(c);
    assert.equal(live.ended, true);
    assert.equal(views.size, 0);
  } finally {
    views.close();
  }
});

test('view events: what the Shell says goes to its adapter as shell.event, reduced and with the key only', async () => {
  const views = new EmbedViews({ broadcast: () => undefined, connections: () => [] });
  try {
    const c = conn();
    const { view } = views.issue(c, { session: 'sess', artifactId: 'art_one', shellUrl: SHELL });
    assert.throws(() => views.event(view!, '', { openArtifacts: 'close' }), /No such view/, 'nothing before the claim');
    const { key } = views.claim(view!, 'art_one', null, sink());
    assert.throws(() => views.event(view!, 'nope', { openArtifacts: 'close' }), /No such view/);
    assert.throws(() => views.event(view!, key, { openArtifacts: 'run', code: 'x' }), /a Shell message/);
    assert.throws(() => views.event(view!, key, { openArtifacts: 'open_external', url: 'javascript:alert(1)' }), /a Shell message/);
    views.event(view!, key, { openArtifacts: 'new_session', prompt: 'x'.repeat(MAX_HOST_TEXT + 50), artifact: 'a', extra: 1 });
    await new Promise((done) => setImmediate(done));
    assert.equal(c.calls.length, 1);
    const sent = c.calls[0]!.params as ShellEventParams;
    assert.equal(c.calls[0]!.method, 'shell.event');
    assert.equal(sent.view, view);
    assert.equal(sent.session, 'sess');
    // `openArtifact` too: an adapter on an older harness-kit reads the envelope under that key.
    assert.deepEqual(Object.keys(sent.event), ['openArtifacts', 'prompt', 'artifact', 'openArtifact']);
    assert.equal((sent.event as { openArtifact?: string }).openArtifact, 'new_session');
    assert.equal((sent.event as { prompt: string }).prompt.length, MAX_HOST_TEXT);
  } finally {
    views.close();
  }
});

test('message shapes: destinations capped, theme checked, non-messages dropped', () => {
  const many = Array.from({ length: MAX_HOST_DESTINATIONS + 4 }, (_, i) => ({ id: `d${i}`, label: `Dest ${i}` }));
  const hello = hostCommandOf({ openArtifacts: 'host_hello', caps: {}, destinations: [...many, { id: '', label: 'x' }], theme: { scheme: 'dark', accent: 'red' } });
  assert.ok(hello && hello.openArtifacts === 'host_hello');
  assert.equal(hello.destinations!.length, MAX_HOST_DESTINATIONS);
  assert.deepEqual(hello.theme, { scheme: 'dark' }, 'an accent that is not #rrggbb is left out');
  assert.equal(hostCommandOf({ openArtifacts: 'goto', hash: '' }), null);
  assert.equal(shellEventOf({ openArtifacts: 'saved_file', path: '' }), null);
  assert.deepEqual(shellEventOf({ openArtifacts: 'saved_file', path: '/Users/me/Downloads/deck.pdf' }), { openArtifacts: 'saved_file', path: '/Users/me/Downloads/deck.pdf' });
});

test('message shapes: saved carries a known save state (or null) and leaveLosesWork, else it is dropped', () => {
  assert.deepEqual(shellEventOf({ openArtifacts: 'saved', state: 'saving', leaveLosesWork: true, extra: 1 }), { openArtifacts: 'saved', state: 'saving', leaveLosesWork: true });
  assert.deepEqual(shellEventOf({ openArtifacts: 'saved', state: null }), { openArtifacts: 'saved', state: null, leaveLosesWork: false });
  assert.deepEqual(shellEventOf({ openArtifacts: 'saved', leaveLosesWork: 'yes' }), { openArtifacts: 'saved', state: null, leaveLosesWork: false }, 'only true is true');
  assert.equal(shellEventOf({ openArtifacts: 'saved', state: 'lost' }), null, 'an unknown state');
  assert.equal(shellEventOf({ openArtifacts: 'saved', state: 3 }), null);
  assert.equal(shellEventOf({ openArtifacts: 'some_future_message' }), null, 'a message a reader does not know is dropped: how an older host takes saved');
  assert.deepEqual(hostCommandOf({ openArtifacts: 'host_hello', caps: { switcher: true, toolbar: 'yes' } }), { openArtifacts: 'host_hello', caps: { switcher: true } });
});

test('localArtifactIdOf: open-artifacts:// and the daemon\'s own /a/<id> only', () => {
  const hosts = ['127.0.0.1:4800', 'localhost:4800', '[::1]:4800'];
  const id = 'art_0123456789';
  assert.equal(localArtifactIdOf(`open-artifacts://artifact/${id}`, hosts), id);
  assert.equal(localArtifactIdOf(id, hosts), id, 'a bare id, as artifactIdOf reads it');
  assert.equal(localArtifactIdOf(`http://127.0.0.1:4800/a/${id}`, hosts), id);
  assert.equal(localArtifactIdOf(`http://localhost:4800/a/${id}/?oa_view=x#s2`, hosts), id, 'query and fragment are ignored');
  assert.equal(localArtifactIdOf(`http://[::1]:4800/a/${id}`, hosts), id);
  for (const other of [
    `http://127.0.0.1:4801/a/${id}`,
    `https://127.0.0.1:4800/a/${id}`,
    `http://127.0.0.1.evil.example:4800/a/${id}`,
    `http://me@127.0.0.1:4800/a/${id}`,
    `http://127.0.0.1:4800/a/${id}/page`,
    `http://127.0.0.1:4800/x/a/${id}`,
    `http://127.0.0.1:4800/a/art_nope`,
    `http://127.0.0.1:4800/a/%E0%A4%A`,
    `https://cloud.example.com/a/${id}`,
    `javascript:alert(1)`,
    `file:///a/${id}`,
    '',
    42,
  ]) {
    assert.equal(localArtifactIdOf(other, hosts), null, String(other));
  }
});

test('view.open: no session; a ticket for a top-level view, the plain Shell for a frame; other addresses refused', () => {
  const views = new EmbedViews({ broadcast: () => undefined, connections: () => [] });
  try {
    const id = 'art_0123456789';
    views.setShellUrl((x) => `http://127.0.0.1:4800/a/${x}`);
    views.setArtifacts({ hosts: () => ['127.0.0.1:4800'], artifact: (x) => (x === id ? { title: 'Deck', view_url: `http://127.0.0.1:4800/a/${x}` } : null) });
    const c = conn();
    const opened = views.open(c, { url: `http://127.0.0.1:4800/a/${id}` });
    assert.equal(opened.url, `open-artifacts://artifact/${id}`);
    assert.equal(opened.view_url, `http://127.0.0.1:4800/a/${id}`);
    assert.equal(opened.title, 'Deck');
    assert.ok(opened.view);
    assert.equal(opened.embed_url, `http://127.0.0.1:4800/a/${id}?oa_view=${opened.view}`);
    assert.equal(views.claim(opened.view!, id, null, sink()).session, null, 'the view belongs to no session');

    const framed = views.open(conn({ open: { embed: 'frame', origins: [] } }), { url: `open-artifacts://artifact/${id}` });
    assert.deepEqual(framed, { url: `open-artifacts://artifact/${id}`, view_url: `http://127.0.0.1:4800/a/${id}`, title: 'Deck', embed_url: `http://127.0.0.1:4800/a/${id}` });

    assert.throws(() => views.open(c, { url: `https://evil.example/a/${id}` }), /one of this daemon's artifacts/);
    assert.throws(() => views.open(c, { url: `http://127.0.0.1:4801/a/${id}` }), /one of this daemon's artifacts/);
    assert.throws(() => views.open(c, { url: 'http://127.0.0.1:4800/a/%E0%A4%A' }), /one of this daemon's artifacts/);
    assert.throws(() => views.open(c, {}), /one of this daemon's artifacts/);
    assert.throws(() => views.open(c, { url: 'open-artifacts://artifact/art_9999999999' }), /No artifact/);
  } finally {
    views.close();
  }
});

test('ViewContexts: owner only; nulls without a context action; changed; events throttled per artifact', async () => {
  const events: ViewContextEvent[] = [];
  let now = 10_000;
  const contexts = new ViewContexts({ broadcast: (e) => events.push(e), now: () => now });
  const owner = { harness: 'h', session: 'one', workspace: '/w' };
  const records: Record<string, ViewRecord> = {
    art_aaaaaaaaaa: { id: 'art_aaaaaaaaaa', owner, lastUserEditAt: '2026-01-02T00:00:00.000Z', agentSeenAt: '2026-01-01T00:00:00.000Z' },
    art_bbbbbbbbbb: { id: 'art_bbbbbbbbbb', owner, lastUserEditAt: null, agentSeenAt: '2026-01-01T00:00:00.000Z' },
  };
  contexts.configure({
    record: (url) => records[artifactIdOf(url) ?? url]!,
    context: async (r) => (r.id === 'art_aaaaaaaaaa' ? { at: '2026-01-03T00:00:00.000Z', context: { slide: 2 }, note: 'x' } : null),
  });
  try {
    assert.deepEqual(await contexts.read('open-artifacts://artifact/art_aaaaaaaaaa', owner), { at: '2026-01-03T00:00:00.000Z', context: { slide: 2 }, changed: true });
    assert.deepEqual(await contexts.read('open-artifacts://artifact/art_bbbbbbbbbb', owner), { at: null, context: null, changed: false });
    await assert.rejects(contexts.read('open-artifacts://artifact/art_aaaaaaaaaa', { ...owner, session: 'two' }), /Only the session that owns/);

    contexts.noted('art_aaaaaaaaaa', '2026-01-03T00:00:01.000Z');
    assert.equal(events.length, 1, 'the first change goes at once');
    contexts.noted('art_aaaaaaaaaa', '2026-01-03T00:00:02.000Z');
    contexts.noted('art_aaaaaaaaaa', '2026-01-03T00:00:03.000Z');
    contexts.noted('art_bbbbbbbbbb', '2026-01-03T00:00:03.000Z');
    assert.equal(events.length, 2, 'another artifact is not held back');
    now += CONTEXT_EVENT_MS;
    await until(() => events.length === 3, 3000);
    assert.deepEqual(events[2], { type: 'view/context', url: 'open-artifacts://artifact/art_aaaaaaaaaa', id: 'art_aaaaaaaaaa', at: '2026-01-03T00:00:03.000Z' });
  } finally {
    contexts.close();
  }
});

// ---- a daemon ----------------------------------------------------------------------------------------------------

let daemon: Daemon;
let state: DaemonState;
let stub: Server;
let stubPort = 0;
/** Every `context` action the stub type server was asked. */
const contextCalls: unknown[] = [];

function addType(id: string, files: Record<string, string>): void {
  const dir = join(process.env.OPEN_ARTIFACTS_USER_TYPES!, id);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
}

/** A URL-entry type server that lists a `context` action and answers it. */
function startStub(): Promise<number> {
  stub = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const send = (status: number, body: unknown): void => void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (path === '/ctx/__open-artifacts/actions' && req.method === 'GET') return send(200, { actions: [{ name: 'context', title: 'Context', effect: 'read' }] });
      if (path === '/ctx/__open-artifacts/actions/context' && req.method === 'POST') {
        contextCalls.push(JSON.parse(raw));
        return send(200, { at: '2026-05-01T10:00:00.000Z', context: { selection: 'B2:C4' }, note: 'what the person has selected' });
      }
      send(404, { code: 'not_found', message: path });
    });
  });
  return new Promise((done) => stub.listen(0, '127.0.0.1', () => done((stub.address() as { port: number }).port)));
}

/** A minimal adapter on the Harness API socket. */
async function adapter(harness: string, caps: Record<string, unknown> = {}) {
  const ws = new WebSocket(`${state.url.replace(/^http/, 'ws')}${HARNESS_PATH}`, [HARNESS_SUBPROTOCOL]);
  await new Promise<void>((ok, fail) => {
    ws.addEventListener('open', () => ok(), { once: true });
    ws.addEventListener('error', () => fail(new Error('no connection')), { once: true });
  });
  const answers = new Map<number, { result?: any; error?: { code: number; message: string; data?: { code?: string } } }>();
  const events: HarnessEvent[] = [];
  const calls: Array<{ method: string; params: any }> = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'event') events.push(message.params);
    else if (message.method && message.id !== undefined) {
      calls.push({ method: message.method, params: message.params });
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: message.method === 'host.open' ? { opened: true } : { ok: true } }));
    } else if (message.id !== undefined) answers.set(message.id, message);
  });
  let next = 1;
  const call = async (method: string, params: unknown) => {
    const id = next++;
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    await until(() => answers.has(id), 5000);
    return answers.get(id)!;
  };
  const hello = await call('hello', { harness, token: state.token, caps });
  assert.equal(hello.error, undefined);
  await call('subscribe', { on: true });
  return { ws, call, events, calls, close: () => ws.close() };
}

before(async () => {
  stubPort = await startStub();
  addType('ctxtype', { 'artifact-type.json': JSON.stringify({ name: 'ctxtype', description: 'A URL type with a context action.', entry: { url: `http://127.0.0.1:${stubPort}/ctx/{id}`, actions: true } }) });
  addType('fartype', { 'artifact-type.json': JSON.stringify({ name: 'fartype', description: 'A URL type on the web.', entry: { url: 'https://types.example.com/far/{id}' } }) });
  // Remote (0.0.0.0 is not a loopback name) yet answered by the local stub: creating one needs its address to answer.
  addType('neartype', { 'artifact-type.json': JSON.stringify({ name: 'neartype', description: 'A URL type on another computer, reachable.', entry: { url: `http://0.0.0.0:${stubPort}/far/{id}` } }) });
  addType(
    'srvtype',
    {
      'artifact-type.json': JSON.stringify({ name: 'srvtype', description: 'A local server type.', entry: { start: { command: process.execPath, args: ['server.mjs'] }, open: true } }),
      'server.mjs': `import { createServer } from 'node:http';
const server = createServer((req, res) => {
  if (req.url.startsWith('/__open-artifacts/health')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"openArtifacts":1,"type":"srvtype"}');
  if (req.url.startsWith('/__open-artifacts/open')) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port + '/page' }));
  res.writeHead(404).end();
});
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ openArtifacts: 'ready', url: 'http://127.0.0.1:' + server.address().port })));
`,
    },
  );
  const shellDir = tempDir('open-artifacts-shell-');
  writeFileSync(join(shellDir, 'index.html'), '<!doctype html><title>shell</title>');
  daemon = await startDaemon({ port: 0, quiet: true, shellDir, homeDir: tempDir('open-artifacts-no-home-') });
  state = (await readDaemon())!;
});

after(() => {
  daemon.close();
  stub.close();
});

async function create(type: string, caller: { harness: string; session: string; workspace: string }): Promise<string> {
  const made = await api<ToolCallResult>(state, 'tools.call', { name: 'Artifact', arguments: { action: 'publish', type_url: `open-artifacts://type/${type}`, title: `A ${type}` }, caller });
  assert.equal(made.error, undefined, JSON.stringify(made.error));
  return artifactIdOf(String(made.url))!;
}

test('origins: a URL entry on the web is remote; a server starting and stopping and a new type send embed/origins', async () => {
  const host = await adapter('origins-app', { open: { embed: 'frame', origins: ['app://origins-app'] } });
  try {
    const answer = (await host.call('embed.origins', {})).result as EmbedResponse;
    assert.equal(answer.origins[0], state.url);
    assert.ok(answer.entries.some((e) => e.kind === 'url' && e.type === 'fartype' && e.origin === 'https://types.example.com' && e.remote === true));
    assert.ok(answer.entries.some((e) => e.kind === 'url' && e.type === 'ctxtype' && e.remote === false));
    const http = (await (await fetch(`${state.url}/api/open-artifacts.embed`)).json()) as EmbedResponse;
    assert.deepEqual(http.origins, answer.origins);
    assert.deepEqual(http.hosts, ['app://origins-app'], 'the declared host origins come along');

    // A local server starts: its origin comes, and goes when it stops.
    const id = await create('srvtype', { harness: 'origins-app', session: 'o1', workspace: tempDir('open-artifacts-ws-') });
    await daemon.openPage(daemon.store.require(id));
    const started = await until(() => host.events.find((e): e is EmbedOriginsEvent => e.type === 'embed/origins' && e.entries.some((x) => x.kind === 'server' && x.type === 'srvtype')), 10_000);
    const origin = started.entries.find((x) => x.type === 'srvtype')!.origin!;
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const seen = host.events.length;
    daemon.servers.stop('srvtype');
    await until(() => host.events.slice(seen).some((e) => e.type === 'embed/origins' && !(e as EmbedOriginsEvent).origins.includes(origin)), 5000);

    // A type added (no server started): its address comes.
    const before = host.events.length;
    addType('latetype', { 'artifact-type.json': JSON.stringify({ name: 'latetype', description: 'Added later.', entry: { url: 'https://late.example.org/x/{id}' } }) });
    await untilWatched(process.env.OPEN_ARTIFACTS_USER_TYPES!, () => host.events.slice(before).some((e) => e.type === 'embed/origins' && (e as EmbedOriginsEvent).origins.includes('https://late.example.org')));
  } finally {
    host.close();
  }
});

test('type servers: types.servers lists the running ones; types.restart stops one (403 from an agent or another origin); it comes back', async () => {
  const id = await create('srvtype', { harness: 'servers-app', session: 'r1', workspace: tempDir('open-artifacts-ws-') });
  await daemon.openPage(daemon.store.require(id));
  const list = async () => ((await (await fetch(`${state.url}/api/open-artifacts.types.servers`)).json()) as { servers: Array<{ type: string; state: string; url?: string; pid?: number }> }).servers;
  const running = (await list()).find((s) => s.type === 'srvtype');
  assert.ok(running, 'the server is listed');
  assert.equal(running.state, 'running');
  assert.match(String(running.url), /^http:\/\/127\.0\.0\.1:\d+/);
  assert.ok(running.pid);

  const restart = (headers: Record<string, string>) =>
    fetch(`${state.url}/api/open-artifacts.types.restart`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ id: 'srvtype' }) });
  const agent = await restart({ authorization: `Bearer ${state.token}`, 'x-open-artifacts-agent': 'codex session t-1' });
  assert.equal(agent.status, 403, 'from inside an agent session');
  assert.equal(((await agent.json()) as { code: string }).code, 'not_granted');
  const foreign = await restart({ authorization: `Bearer ${state.token}`, origin: 'http://srv.frame.localhost:1' });
  assert.equal(foreign.status, 403, 'from a page of another origin, even with the token');
  assert.equal((await list()).some((s) => s.type === 'srvtype'), true, 'still running');
  assert.equal((await fetch(`${state.url}/api/open-artifacts.types.restart?id=srvtype`)).status, 405, 'a POST');

  const done = await restart({ origin: state.url });
  assert.equal(done.status, 200);
  assert.deepEqual(await done.json(), { id: 'srvtype', stopped: true });
  assert.equal((await list()).some((s) => s.type === 'srvtype'), false);
  assert.match(readFileSync(join(TEST_HOME, 'logs', 'daemon.log'), 'utf8'), /audit: restarted the server of type srvtype, asked by /);
  const again = await restart({ authorization: `Bearer ${state.token}` });
  assert.deepEqual(await again.json(), { id: 'srvtype', stopped: false }, 'nothing running: nothing stopped');

  // The next page that needs it starts it again.
  await daemon.openPage(daemon.store.require(id));
  const back = await until(async () => (await list()).find((s) => s.type === 'srvtype'), 10_000);
  assert.notEqual(back.pid, running.pid);
});

test("view.context: answered by a URL-entry type's context action, owner only; the type's report sends view/context", async () => {
  const workspace = tempDir('open-artifacts-ws-');
  const host = await adapter('ctx-app');
  try {
    const id = await create('ctxtype', { harness: 'ctx-app', session: 'c1', workspace });
    const url = `open-artifacts://artifact/${id}`;
    const read = await host.call('view.context', { url, session: 'c1', workspace });
    assert.equal(read.error, undefined, JSON.stringify(read.error));
    assert.deepEqual(read.result, { at: '2026-05-01T10:00:00.000Z', context: { selection: 'B2:C4' }, changed: false });
    assert.equal((contextCalls.at(-1) as { id: string }).id, id);
    const other = await host.call('view.context', { url, session: 'c2', workspace });
    assert.equal(other.error?.data?.code, 'not_granted');

    // A type without a context action: nulls.
    const far = await create('neartype', { harness: 'ctx-app', session: 'c1', workspace });
    const none = await host.call('view.context', { url: `open-artifacts://artifact/${far}`, session: 'c1', workspace });
    assert.deepEqual(none.result, { at: null, context: null, changed: false });

    // The type server reports a change: subscribed adapters hear of it.
    const response = await fetch(`${state.url}/api/open-artifacts.type.context`, {
      method: 'POST',
      headers: { authorization: `Bearer ${daemon.typeToken('ctxtype')}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id, at: '2026-05-01T10:00:05.000Z' }),
    });
    assert.equal(response.status, 200);
    const event = await until(() => host.events.find((e): e is ViewContextEvent => e.type === 'view/context'), 3000);
    assert.deepEqual(event, { type: 'view/context', url, id, at: '2026-05-01T10:00:05.000Z' });
  } finally {
    host.close();
  }
});

test('top-level views over the daemon: host.open carries a ticket; the Shell claims it once; events and commands flow', async () => {
  const workspace = tempDir('open-artifacts-ws-');
  const host = await adapter('view-app', { open: { embed: 'view', origins: [] } });
  const other = await adapter('view-other', { open: { embed: 'view', origins: [] } });
  try {
    await host.call('session.attach', { session: 'v1', workspace });
    const id = await create('neartype', { harness: 'view-app', session: 'v1', workspace });
    await fetch(`${state.url}/api/open-artifacts.artifacts.open`, { method: 'POST', headers: { 'content-type': 'application/json', origin: state.url }, body: JSON.stringify({ id }) });
    const open = await until(() => host.calls.find((c) => c.method === 'host.open'), 5000);
    const view = open.params.view as string;
    assert.ok(view);
    assert.equal(open.params.embed_url, `${state.url}/a/${id}?oa_view=${view}`, 'the local Shell, with the ticket');
    assert.deepEqual(open.params.remote, { type: 'neartype', origins: [`http://0.0.0.0:${stubPort}`] }, 'a remote type: where its page comes from');

    // A command before the Shell connects waits.
    assert.equal((await host.call('shell.command', { view, command: { openArtifacts: 'goto', hash: '#s2' } })).result.ok, true);
    const stolen = await other.call('shell.command', { view, command: { openArtifacts: 'goto', hash: '#x' } });
    assert.equal(stolen.error?.data?.code, 'not_found', "another connection cannot use the ticket");

    // A page of another origin cannot claim it.
    const foreign = await fetch(`${state.url}/api/open-artifacts.view?view=${view}&id=${id}`, { headers: { origin: 'https://evil.example' } });
    assert.equal(foreign.status, 403);

    const controller = new AbortController();
    const stream = await fetch(`${state.url}/api/open-artifacts.view?view=${view}&id=${id}`, { signal: controller.signal });
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    let text = '';
    await until(async () => {
      const { value } = await reader.read();
      text += new TextDecoder().decode(value);
      return text.includes('#s2');
    }, 5000);
    const key = JSON.parse(/event: view\ndata: (.*)\n/.exec(text)![1]!).key as string;
    assert.ok(key);
    const again = await fetch(`${state.url}/api/open-artifacts.view?view=${view}&id=${id}`);
    assert.equal(again.status, 404, 'the ticket is used once');

    const post = await fetch(`${state.url}/api/open-artifacts.view`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: state.url },
      body: JSON.stringify({ view, key, event: { openArtifacts: 'place', artifact: `open-artifacts://artifact/${id}`, hash: '#s3' } }),
    });
    assert.equal(post.status, 200);
    const event = await until(() => host.calls.find((c) => c.method === 'shell.event'), 3000);
    assert.deepEqual(event.params, { view, session: 'v1', event: { openArtifacts: 'place', openArtifact: 'place', artifact: `open-artifacts://artifact/${id}`, hash: '#s3' } });
    controller.abort();
  } finally {
    host.close();
    other.close();
  }
});

// 2026-11-26: every view held an event stream, and a browser opens six HTTP connections to one host: the seventh
// tab of an app waited for its page. The Shell claims its view over a WebSocket instead.
test('top-level views over a WebSocket: the claim and the commands come down it; a page of another origin and a used ticket are refused', async () => {
  const workspace = tempDir('open-artifacts-ws-');
  const host = await adapter('socket-app', { open: { embed: 'view', origins: [] } });
  /** A socket to the view route; its messages, and how it ended (`opened`: whether the upgrade was taken). */
  const connect = (query: string, origin: string) => {
    const ws = new WebSocket(`${state.url.replace(/^http/, 'ws')}/api/open-artifacts.view?${query}`, { headers: { origin } } as unknown as string[]);
    const got: Array<{ type: string; key?: string; command?: unknown }> = [];
    const ended = new Promise<{ opened: boolean }>((done) => {
      let opened = false;
      ws.addEventListener('open', () => (opened = true));
      // A refused upgrade ends the socket either way: `error` and then `close` on Node 24, `error` alone on Node 22
      // (its WebSocket sends no `close` after a non-101 answer, and waiting for one never finished the test).
      ws.addEventListener('error', () => done({ opened }));
      ws.addEventListener('close', () => done({ opened }));
    });
    ws.addEventListener('message', (event) => got.push(JSON.parse(String(event.data))));
    return { ws, got, ended };
  };
  try {
    await host.call('session.attach', { session: 's1', workspace });
    const id = await create('neartype', { harness: 'socket-app', session: 's1', workspace });
    const opened = await host.call('view.open', { url: `${state.url}/a/${id}` });
    const view = opened.result.view as string;
    assert.ok(view, JSON.stringify(opened));
    assert.equal((await host.call('shell.command', { view, command: { openArtifacts: 'goto', hash: '#early' } })).result.ok, true);

    const foreign = connect(`view=${view}&id=${id}`, 'https://evil.example');
    assert.deepEqual(await foreign.ended, { opened: false }, 'a page of another origin claims nothing');

    const shell = connect(`view=${view}&id=${id}`, state.url);
    await until(() => shell.got.length >= 2, 5000);
    assert.equal(shell.got[0]!.type, 'view');
    assert.ok(shell.got[0]!.key);
    assert.deepEqual(shell.got[1], { type: 'command', command: { openArtifacts: 'goto', hash: '#early' } }, 'a command sent before the claim');
    assert.equal((await host.call('shell.command', { view, command: { openArtifacts: 'goto', hash: '#later' } })).result.ok, true);
    await until(() => shell.got.length >= 3, 5000);
    assert.deepEqual(shell.got[2], { type: 'command', command: { openArtifacts: 'goto', hash: '#later' } });

    const again = connect(`view=${view}&id=${id}`, state.url);
    assert.deepEqual(await again.ended, { opened: false }, 'the ticket is used once');

    // A reload: the same Shell with its key takes the view over; the old socket ends.
    const back = connect(`view=${view}&id=${id}&key=${shell.got[0]!.key}`, state.url);
    assert.deepEqual(await shell.ended, { opened: true });
    await until(() => back.got.length >= 1, 5000);
    assert.equal(back.got[0]!.type, 'view');
    back.ws.close();
  } finally {
    host.close();
  }
});

test('view.open over the daemon: a ticket with no session and no tool call; the Shell claims it; others refused', async () => {
  const workspace = tempDir('open-artifacts-ws-');
  const host = await adapter('pick-app', { open: { embed: 'view', origins: [] } });
  try {
    const id = await create('neartype', { harness: 'someone-else', session: 'x1', workspace });
    const before = host.calls.length;
    const opened = await host.call('view.open', { url: `${state.url}/a/${id}` });
    assert.equal(opened.error, undefined, JSON.stringify(opened.error));
    const view = opened.result.view as string;
    assert.ok(view);
    assert.equal(opened.result.url, `open-artifacts://artifact/${id}`);
    assert.equal(opened.result.title, 'A neartype');
    assert.equal(opened.result.embed_url, `${state.url}/a/${id}?oa_view=${view}`);
    assert.deepEqual(opened.result.remote, { type: 'neartype', origins: [`http://0.0.0.0:${stubPort}`] });
    assert.equal(host.calls.length, before, 'no host.open: the host asked for it');

    const controller = new AbortController();
    const stream = await fetch(`${state.url}/api/open-artifacts.view?view=${view}&id=${id}`, { signal: controller.signal });
    assert.equal(stream.status, 200, 'the Shell claims it as any view');
    controller.abort();

    const foreign = await host.call('view.open', { url: `https://evil.example/a/${id}` });
    assert.equal(foreign.error?.data?.code, 'invalid_argument');
    const page = await host.call('view.open', { url: `${state.url}/a/${id}/page` });
    assert.equal(page.error?.data?.code, 'invalid_argument');
    const missing = await host.call('view.open', { url: 'open-artifacts://artifact/art_zzzzzzzzzz' });
    assert.equal(missing.error?.data?.code, 'not_found');
  } finally {
    host.close();
  }
});
