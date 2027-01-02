/**
 * The library page's calls, from the page's half (page/bridge.ts) through an Orca that holds to its limits
 * (orca-host.mjs) and the worker's half (src/library.ts) to a daemon's HTTP API.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { createBridge, routeOf } from '../page/bridge.ts';
import { createLibrary, PAGE_ROUTES, UPLOAD_MAX_BYTES } from '../src/library.ts';
import { ASK, UPLOAD_PART_BYTES } from '../src/wire.ts';
import { orcaHost } from './orca-host.mjs';

const API = '/api/open-artifacts.';
const stops = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

async function until(check, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((done) => setTimeout(done, 5));
  }
}

/** A daemon's HTTP side: `routes[name](request, response, { query, body })`; anything without the token is 401. */
async function daemonAt(routes, { token = 'secret-token', port = 0 } = {}) {
  const asked = [];
  const streams = new Set();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://daemon.invalid');
    const route = url.pathname.slice(API.length);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    asked.push({ route, method: request.method, query: Object.fromEntries(url.searchParams), type: request.headers['content-type'], body, token: request.headers.authorization });
    if (request.headers.authorization !== `Bearer ${token}`) return response.writeHead(401).end();
    if (route === 'events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(': hello\n\n');
      streams.add(response);
      response.on('close', () => streams.delete(response));
      return;
    }
    const answer = await routes[route]?.({ query: Object.fromEntries(url.searchParams), body, method: request.method });
    if (answer === undefined) return response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":"not_found"}}');
    const { status = 200, type = 'application/json', data = answer } = answer?.type || answer?.status ? answer : {};
    response.writeHead(status, { 'content-type': type }).end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  });
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  const state = { url: `http://127.0.0.1:${server.address().port}`, token };
  const close = async () => {
    for (const stream of streams) stream.destroy();
    server.closeAllConnections();
    if (server.listening) await new Promise((done) => server.close(done));
  };
  stops.push(close);
  return { state, asked, streams, close, say: (event) => streams.forEach((stream) => stream.write(`data: ${JSON.stringify(event)}\n\n`)) };
}

const FAST = { gather: 5, reopen: 20 };

/** The whole way: page, Orca, worker, daemon. */
async function wired(routes, { limits, timing = {}, rate, ...options } = {}) {
  const daemon = await daemonAt(routes, options);
  const now = { state: daemon.state, reads: 0 };
  const library = createLibrary({
    readDaemon: async () => {
      now.reads += 1;
      return now.state;
    },
    timing: { ...FAST, ...timing },
  });
  stops.push(() => library.close());
  const orca = orcaHost(
    {
      [ASK.call]: library.call,
      [ASK.wait]: library.wait,
      [ASK.part]: library.part,
      [ASK.upload]: library.upload,
      [ASK.pictures]: library.pictures,
      [ASK.events]: (input, context) => library.events(input, context.signal),
    },
    limits,
  );
  const downs = [];
  const bridge = createBridge({ request: orca.request, onDown: () => downs.push(1), timing: { gather: 2, again: 5, reopen: 10 }, ...(rate ? { rate } : {}) });
  return { daemon, now, library, orca, bridge, downs };
}

const post = (body, type = 'application/json') => ({ method: 'POST', headers: { 'Content-Type': type }, body });
const json = async (promise) => (await promise).json();

describe('the calls of the library page', () => {
  it('a route of the page goes to the daemon with its token, which the page never sees', async () => {
    const { daemon, bridge, orca } = await wired({ artifacts: () => ({ artifacts: [{ id: 'a1', title: 'Résumé “draft”' }] }), 'artifacts.update': ({ body }) => ({ ok: JSON.parse(body) }) });
    const list = await bridge.fetchRoute(`${API}artifacts?trash=1&q=${encodeURIComponent('a b&c')}`);
    assert.equal(list.status, 200);
    assert.equal(list.headers.get('content-type'), 'application/json');
    assert.deepEqual(await list.json(), { artifacts: [{ id: 'a1', title: 'Résumé “draft”' }] });
    assert.deepEqual(await json(bridge.fetchRoute(`${API}artifacts.update`, post('{"id":"a1","title":"Plan"}'))), { ok: { id: 'a1', title: 'Plan' } });
    assert.deepEqual(daemon.asked.map(({ route, method, query, type }) => [route, method, query, type]), [
      ['artifacts', 'GET', { trash: '1', q: 'a b&c' }, undefined],
      ['artifacts.update', 'POST', {}, 'application/json'],
    ]);
    assert.ok(daemon.asked.every((one) => one.token === 'Bearer secret-token'));
    assert.ok(!JSON.stringify([await orca.request(ASK.call, { route: 'artifacts', method: 'GET' }), await orca.request(ASK.events, {})]).includes('secret-token'));
  });

  it('no other route, method or address goes on', async () => {
    const { daemon, bridge, orca } = await wired({});
    const refused = [
      { route: 'tools.call', method: 'POST', body: '{}' },
      { route: 'hook', method: 'POST', body: '{}' },
      { route: 'events', method: 'GET' },
      { route: 'artifacts.publish', method: 'GET' },
      { route: 'artifacts.delete', method: 'GET' },
      { route: '../a/art_1', method: 'GET' },
      { route: 'artifacts/../tools.call', method: 'GET' },
      { route: 'http://127.0.0.1:1/x', method: 'GET' },
      { route: '__proto__', method: 'GET' },
      {},
    ];
    for (const input of refused) assert.equal((await orca.request(ASK.call, input)).failed, 'refused', JSON.stringify(input));
    // Only from a link: a folder or an upload could hold what the page was not given.
    for (const body of ['{"folder":"/etc"}', '{"url":"file:///etc"}', '{"url":"https://example.com/a","folder":"/etc"}', 'nonsense']) {
      assert.equal((await orca.request(ASK.call, { route: 'artifacts.import', method: 'POST', body })).failed, 'refused', body);
    }
    assert.equal((await orca.request(ASK.pictures, { items: [{ route: 'artifacts', query: {} }] })).pictures[0], null, 'a picture route answers pictures only');
    assert.deepEqual(daemon.asked, []);
    assert.equal(bridge.fetchRoute('https://example.com/api/other'), undefined, 'not the Library API: not the bridge’s');
    assert.equal(routeOf('/a/art_1'), null);
    for (const [name, methods] of PAGE_ROUTES) assert.match(`${name} ${methods}`, /^[\w.-]+ (?:GET|POST|GET,POST)$/);
  });

  it('a long answer comes in parts, text or bytes, and no message is past what Orca takes', async () => {
    const rows = Array.from({ length: 12_000 }, (_, at) => ({ id: `a${at}`, title: `"Quoted" title\n${at}` }));
    const picture = Buffer.from(Array.from({ length: 1_300_000 }, (_, at) => at % 251));
    const { bridge, orca } = await wired({ artifacts: () => ({ artifacts: rows }), 'artifacts.thumbnail': () => ({ type: 'image/png', data: picture }) });
    assert.deepEqual((await json(bridge.fetchRoute(`${API}artifacts`))).artifacts, rows);
    const got = await bridge.fetchRoute(`${API}artifacts.thumbnail?id=a1`);
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), picture);
    assert.ok(orca.count(ASK.part) >= 5);
    assert.deepEqual(orca.refused, []);
  });

  it('an empty answer and a refusal of the daemon’s are passed on as they are', async () => {
    const { bridge } = await wired({ 'artifacts.open': () => ({ status: 204, data: Buffer.alloc(0) }), 'artifacts.delete': () => ({ status: 409, data: { error: { code: 'conflict', message: 'No.' } } }) });
    const empty = await bridge.fetchRoute(`${API}artifacts.open`, post('{}'));
    assert.deepEqual([empty.status, await empty.text()], [204, '']);
    const refused = await bridge.fetchRoute(`${API}artifacts.delete`, post('{}'));
    assert.deepEqual([refused.status, (await refused.json()).error.code], [409, 'conflict']);
  });

  it('a call that takes long is asked for again until it is there', async () => {
    const { daemon, bridge, orca } = await wired({ 'types.install': async () => (await new Promise((done) => setTimeout(done, 120)), { ok: true }) }, { timing: { hold: 25 } });
    assert.deepEqual(await json(bridge.fetchRoute(`${API}types.install`, post('{"source":"x"}'))), { ok: true });
    assert.ok(orca.count(ASK.wait) >= 2);
    assert.equal(daemon.asked.length, 1, 'the daemon is asked once');
  });

  it('a file goes up in parts and arrives whole; an unfinished or oversized one does not go on', async () => {
    const file = Buffer.from(Array.from({ length: UPLOAD_PART_BYTES * 3 + 17 }, (_, at) => (at * 7) % 256));
    const { daemon, bridge, orca } = await wired({ 'artifacts.source': ({ body }) => ({ bytes: body.length }) });
    assert.deepEqual(await json(bridge.fetchRoute(`${API}artifacts.source?id=a1&name=talk.pdf`, post(new Blob([file]), 'application/pdf'))), { bytes: file.length });
    assert.deepEqual([daemon.asked[0].type, daemon.asked[0].body.equals(file)], ['application/pdf', true]);
    assert.equal(orca.count(ASK.upload), 4);
    assert.ok(orca.seen.every((one) => one.bytes <= 64 * 1024));
    const long = JSON.stringify({ text: 'é'.repeat(60_000) });
    assert.deepEqual(await json(bridge.fetchRoute(`${API}artifacts.source`, post(long))), { bytes: Buffer.byteLength(long) });

    const part = { parts: 2, part: 0, data: 'AAAA' };
    assert.deepEqual(await orca.request(ASK.upload, { ...part, id: 'half' }), { ok: true });
    assert.equal((await orca.request(ASK.call, { route: 'artifacts.source', method: 'POST', upload: 'half' })).failed, 'expired');
    assert.equal((await orca.request(ASK.call, { route: 'artifacts.source', method: 'POST', upload: 'never' })).failed, 'expired');
    for (const bad of [{ ...part, id: 'big', parts: Math.ceil(UPLOAD_MAX_BYTES / UPLOAD_PART_BYTES) + 2 }, { ...part, id: 'x', part: 2 }, { ...part, id: '../x' }, { ...part, id: 'x', data: 7 }]) {
      assert.equal((await orca.request(ASK.upload, bad)).failed, 'refused', JSON.stringify(bad));
    }
    assert.equal(daemon.asked.length, 2);
  });

  it('a daemon that restarted elsewhere is found again; a write is sent twice only when it never arrived', async () => {
    const routes = { artifacts: () => ({ artifacts: [] }), 'artifacts.update': () => ({ ok: true }) };
    const { daemon, now, bridge, downs } = await wired(routes);
    await bridge.fetchRoute(`${API}artifacts`);
    await bridge.fetchRoute(`${API}artifacts`);
    assert.equal(now.reads, 1, 'daemon.json is read once');

    const other = await daemonAt(routes, { token: 'other-token' });
    now.state = other.state;
    await daemon.close();
    // The closed connection is noticed.
    await new Promise((done) => setTimeout(done, 20));
    assert.equal((await bridge.fetchRoute(`${API}artifacts.update`, post('{}'))).status, 200, 'it never connected, so it goes to the one that runs now');
    assert.equal((await bridge.fetchRoute(`${API}artifacts`)).status, 200);

    // The same place, with another token: 401, then the new one.
    const again = await daemonAt(routes, { token: 'third-token' });
    now.state = { ...again.state, token: 'old' };
    await other.close();
    assert.equal((await bridge.fetchRoute(`${API}artifacts`)).status, 401);
    now.state = again.state;
    assert.equal((await bridge.fetchRoute(`${API}artifacts`)).status, 200);

    now.state = null;
    await again.close();
    assert.deepEqual(downs, []);
    await assert.rejects(bridge.fetchRoute(`${API}artifacts`), { name: 'BridgeError', failed: 'no-daemon' });
    assert.deepEqual(downs, [1], 'the page is told that it is not running');
  });

  it('a write whose connection broke after it was sent is not sent again', async () => {
    let times = 0;
    const server = createServer((request) => {
      times += 1;
      request.socket.destroy();
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    stops.push(() => new Promise((done) => server.close(done)));
    const library = createLibrary({ readDaemon: async () => ({ url: `http://127.0.0.1:${server.address().port}`, token: 't' }), timing: FAST });
    stops.push(() => library.close());
    assert.equal((await library.call({ route: 'artifacts.create', method: 'POST', body: '{}' })).failed, 'failed');
    assert.equal(times, 1);
  });
});

describe('pictures', () => {
  const PNG = (size, fill) => ({ type: 'image/png', data: Buffer.alloc(size, fill) });

  it('two hundred cards take few messages, each below what Orca takes, and each picture is its own', async () => {
    const { bridge, orca, daemon } = await wired({
      artifacts: () => ({ artifacts: [] }),
      'artifacts.thumbnail': ({ query }) => (query.id === 'none' ? undefined : PNG(40_000 + Number(query.id), Number(query.id) % 256)),
    });
    const first = Array.from({ length: 200 }, (_, at) => at);
    const urls = await Promise.all([...first.map((id) => bridge.picture(`${API}artifacts.thumbnail?id=${id}&v=1`)), bridge.picture(`${API}artifacts.thumbnail?id=none`), bridge.fetchRoute(`${API}artifacts`)]);
    assert.equal(urls[200], null);
    for (const id of [0, 7, 131, 199]) {
      const bytes = Buffer.from(await (await fetch(urls[id])).arrayBuffer());
      assert.deepEqual([bytes.length, bytes[0]], [40_000 + id, id % 256], `picture ${id}`);
    }
    assert.ok(orca.seen.length < 40, `${orca.seen.length} messages`);
    assert.deepEqual(orca.refused, []);
    const before = daemon.asked.length;
    assert.equal(await bridge.picture(`${API}artifacts.thumbnail?id=7&v=1`), urls[7], 'kept');
    assert.equal(daemon.asked.length, before);
    for (const url of urls) if (typeof url === 'string') URL.revokeObjectURL(url);
  });

  it('one too big for an answer with others comes alone; one still being made is asked for again', async () => {
    let asked = 0;
    const { bridge, orca } = await wired(
      {
        'artifacts.thumbnail': ({ query }) => (query.id === 'big' ? PNG(900_000, 3) : PNG(10, 1)),
        'marketplaces.image': async () => (asked++ === 0 && (await new Promise((done) => setTimeout(done, 80))), PNG(20, 2)),
      },
      { timing: { picture: 25 } },
    );
    const [big, small, slow] = await Promise.all([bridge.picture(`${API}artifacts.thumbnail?id=big`), bridge.picture(`${API}artifacts.thumbnail?id=small`), bridge.picture(`${API}marketplaces.image?path=1.png`)]);
    const size = async (url) => (await (await fetch(url)).arrayBuffer()).byteLength;
    assert.deepEqual([await size(big), await size(small), await size(slow)], [900_000, 10, 20]);
    assert.ok(asked >= 2);
    assert.deepEqual(orca.refused, []);
  });

  it('what is not a picture is none', async () => {
    const { bridge } = await wired({ 'artifacts.thumbnail': () => ({ type: 'text/html', data: Buffer.from('<script>') }) });
    assert.equal(await bridge.picture(`${API}artifacts.thumbnail?id=1`), null);
    assert.equal(await bridge.picture('https://example.com/1.png'), null);
  });
});

describe('events', () => {
  /** An `EventSource` of the page's, with what it heard. */
  const listen = (bridge) => {
    const heard = { opens: 0, errors: 0, events: [] };
    const source = new bridge.Events();
    source.onopen = () => (heard.opens += 1);
    source.onerror = () => (heard.errors += 1);
    source.onmessage = (event) => heard.events.push(JSON.parse(event.data));
    stops.push(() => source.close());
    return { source, heard };
  };

  it('one stream to the daemon for the page’s two; what happens reaches both, in order, and no request is made meanwhile', async () => {
    const { daemon, bridge, orca } = await wired({});
    const one = listen(bridge);
    const two = listen(bridge);
    await until(() => one.heard.opens === 1 && two.heard.opens === 1);
    assert.equal(daemon.streams.size, 1);
    const quiet = orca.count(ASK.events);
    await new Promise((done) => setTimeout(done, 60));
    assert.ok(orca.count(ASK.events) <= quiet + 1, 'it is held while nothing happens');
    for (let at = 0; at < 30; at++) daemon.say({ at });
    await until(() => one.heard.events.length === 30 && two.heard.events.length === 30);
    assert.deepEqual(one.heard.events.map((event) => event.at), Array.from({ length: 30 }, (_, at) => at));
    assert.ok(orca.count(ASK.events) < quiet + 12, 'a burst comes in few messages');
  });

  it('a stream that broke is opened again, and the page is told to read its list again', async () => {
    const { daemon, bridge, downs } = await wired({});
    const { heard, source } = listen(bridge);
    await until(() => heard.opens === 1);
    for (const stream of daemon.streams) stream.destroy();
    await until(() => heard.opens === 2);
    assert.ok(heard.errors >= 1);
    daemon.say({ after: true });
    await until(() => heard.events.length === 1);
    assert.ok(downs.length >= 1, 'it looked whether the daemon still runs');
    source.close();
  });

  it('a page that reads late hears that it missed some; the stream closes when no page asks', async () => {
    const daemon = await daemonAt({});
    const library = createLibrary({ readDaemon: async () => daemon.state, timing: { ...FAST, gather: 0, idle: 40 } });
    stops.push(() => library.close());
    const first = await library.events({ cursor: null });
    assert.deepEqual([first.open, first.again, first.events], [true, true, []]);
    daemon.say({ n: 1 });
    const next = await library.events({ cursor: first.cursor });
    assert.deepEqual([next.again, next.events], [false, ['{"n":1}']]);
    for (let n = 0; n < 450; n++) daemon.say({ n });
    await new Promise((done) => setTimeout(done, 30));
    const late = await library.events({ cursor: next.cursor });
    assert.deepEqual([late.again, late.events], [true, []]);
    await until(() => daemon.streams.size === 0);
  });
});

describe('Orca’s limit on requests', () => {
  it('the page waits on its own below it, what the person asked for first', async () => {
    const order = [];
    const { bridge, orca } = await wired(
      { artifacts: ({ query }) => (order.push(query.n), {}), 'artifacts.source': () => ({}) },
      { limits: { most: 12, perMs: 200 }, rate: { most: 10, perMs: 210 } },
    );
    await Promise.all(Array.from({ length: 35 }, (_, n) => bridge.fetchRoute(`${API}artifacts?n=${n}`)));
    assert.equal(order.length, 35);
    assert.deepEqual(orca.refused, []);
  });

  it('refused all the same (the sidebar panel asked too), a request goes again after the time Orca names', async () => {
    const { bridge, orca, daemon } = await wired({ 'artifacts.create': () => ({ id: 'new' }) }, { limits: { most: 3, perMs: 120 } });
    const all = await Promise.all(Array.from({ length: 8 }, () => json(bridge.fetchRoute(`${API}artifacts.create`, post('{}')))));
    assert.equal(all.length, 8);
    assert.ok(orca.refused.some((one) => one.code === 'rate_limited'));
    assert.equal(daemon.asked.length, 8, 'a refused request never reached the worker, so nothing was made twice');
  });

  it('a request given up is not sent', async () => {
    const { bridge, daemon } = await wired({ artifacts: () => ({}) });
    const gone = AbortSignal.abort();
    await assert.rejects(bridge.fetchRoute(`${API}artifacts`, { signal: gone }), { name: 'AbortError' });
    assert.deepEqual(daemon.asked, []);
  });
});
