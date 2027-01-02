/**
 * The Orca plugin's worker (src/worker.mjs) against a fake Orca and the kit's fake daemon: it attaches the agents of
 * local workspaces under their own harness, tells the daemon what it needs to wake them (`session.attach`'s `orca`),
 * types nothing itself, counts what waits, and asks the daemon for the line when the person does; it opens pages
 * through Orca's command line and answers the panel.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createHarness, readDaemon } from '@openartifactsai/harness-kit';
import { startFakeDaemon } from '@openartifactsai/harness-kit/testing';
import { createWorker } from '../src/worker.mjs';

/** An Orca `activate` object that records what the worker does. */
function fakeOrca({ workspaces = [], agents = {}, settings = {}, context = null, listFails = false, truncated = false, openFails = false } = {}) {
  const state = { workspaces, agents, settings, context, listFails, truncated, openFails, settingsChanged: null };
  const handlers = {};
  const events = {};
  const commands = {};
  const status = [];
  const notes = [];
  const posts = [];
  const logs = [];
  const calls = [];
  const orca = {
    log: (line) => logs.push(line),
    host: {
      has: () => true,
      async call(method, params) {
        calls.push([method, params]);
        switch (method) {
          case 'settings.get':
            return { settings: state.settings };
          case 'workspace.list':
            if (state.listFails) throw Object.assign(new Error('workspace.list is not available'), { code: 'unavailable' });
            return { workspaces: state.workspaces, truncated: state.truncated };
          case 'agents.list':
            return { agents: state.agents[params.workspaceId] ?? [] };
          case 'statusBar.update':
            status.push(params);
            return { ok: true };
          case 'notifications.show':
            notes.push(params);
            return {};
          case 'workspace.readContext':
            return state.context;
          case 'workspace.open':
            if (state.openFails) throw Object.assign(new Error('no such workspace'), { code: 'not_found' });
            return { ok: true };
          default:
            throw Object.assign(new Error(`unknown method ${method}`), { code: 'unknown_method' });
        }
      },
    },
    events: {
      on(event, handler) {
        events[event] = handler;
        return { dispose: () => delete events[event] };
      },
    },
    settings: {
      onDidChange(handler) {
        state.settingsChanged = handler;
        return { dispose: () => (state.settingsChanged = null) };
      },
    },
    commands: {
      register(id, fn) {
        commands[id] = fn;
        return { dispose: () => delete commands[id] };
      },
    },
    panels: {
      handle: (name, fn) => (handlers[name] = fn),
      post: (event, payload) => posts.push([event, payload]),
    },
  };
  return {
    orca,
    state,
    status,
    notes,
    posts,
    logs,
    calls,
    emit: (event, payload) => events[event]?.(payload),
    request: (name, input) => handlers[name](input, { panel: 'p1', signal: new AbortController().signal }),
    command: (id) => commands[id]({}, { signal: new AbortController().signal }),
  };
}

const ws = (id, path, extra = {}) => ({ id, kind: 'worktree', name: id, path, branch: 'main', hostId: 'local', ...extra });
const agent = (agentKind, sessionId, terminalId, state = 'done', title = `${agentKind} ${terminalId}`) => ({ terminalId, title, agent: agentKind, state, stateStartedAt: 0, sessionId });

async function until(check, ms = 3000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((done) => setTimeout(done, 10));
  }
}
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

const FAST = { syncMs: 60_000, overdueMs: 60_000, tickMs: 60_000, settingsMs: 0, refreshMs: 10, changedMs: 10 };

const stops = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A fake daemon, a fake Orca and a worker that uses both. */
async function setUp(orcaOptions = {}, { daemon = {}, runCli = null, cli = null, api, timing = {}, before = () => undefined } = {}) {
  const fake = await startFakeDaemon(daemon);
  before(fake);
  stops.push(() => fake.close());
  const o = fakeOrca(orcaOptions);
  const worker = createWorker(o.orca, {
    createHarness,
    readDaemon,
    ensureDaemon: async () => readDaemon(fake.home),
    api: api ?? (async () => ({ artifacts: [] })),
    runCli,
    cli,
    home: fake.home,
    reconnect: { minMs: 20, maxMs: 50 },
    timing: { ...FAST, ...timing },
  });
  worker.activate();
  stops.push(() => worker.deactivate());
  return { fake, o, worker };
}

describe('sessions', () => {
  it('attaches the agents of local workspaces under their own harness, with their status', async () => {
    const { fake, worker } = await setUp({
      workspaces: [ws('w1', '/repo/one'), ws('w2', '/repo/two', { hostId: 'ssh:box' }), ws('w3', '//wsl.localhost/Ubuntu/repo'), ws('w4', '/repo/four', { status: { state: 'inactive', terminalCount: 0 } })],
      agents: {
        w1: [agent('codex', 'thread-1', 't1', 'working'), agent('pi', 'pi-1', 't2'), agent('gemini', 'gm-1', 't3'), agent('codex', null, 't4'), agent('opencode', 'ses_1', 't8')],
        w2: [agent('codex', 'remote-1', 't5')],
        w3: [agent('codex', 'wsl-1', 't6')],
        w4: [agent('antigravity', 'chat-1', null)],
      },
    });
    await until(() => fake.sessions.has('codex:thread-1') && fake.sessions.has('antigravity:chat-1'));
    const attached = fake.sessions.get('codex:thread-1');
    assert.equal(attached.workspace, '/repo/one');
    assert.equal(attached.status, 'running');
    assert.deepEqual([...worker.entries().keys()], ['codex:thread-1', 'antigravity:chat-1'], 'pi and opencode have their own adapters, gemini is not taken by default, remote and WSL agents are not this daemon; a workspace with only chats counts no terminal');
  });

  it('follows agent.status.changed: the status goes to the daemon, a closed terminal is detached', async () => {
    const attachReply = Promise.withResolvers();
    const { fake, o, worker } = await setUp(
      { workspaces: [ws('w1', '/repo/one')], agents: { w1: [agent('codex', 'thread-1', 't1', 'working')] } },
      {
        daemon: {
          handle(method, params) {
            if (method === 'session.attach' && params.session === 'thread-1') return attachReply.promise;
          },
        },
      },
    );
    const attach = await fake.waitFor('session.attach');
    assert.equal(attach.params.status, 'running');
    const key = 'codex:thread-1';
    fake.sessions.set(key, attach.params);
    o.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'tab:leaf', terminalId: 't1', state: 'done', receivedAt: 1, sessionId: 'thread-1' });
    attachReply.resolve({ key, inbox: [] });
    const call = await fake.waitFor('session.status');
    assert.equal(call.params.status, 'idle');

    // A new session in the same terminal (the agent started over): the workspace is read again.
    o.state.agents.w1 = [agent('codex', 'thread-2', 't1', 'done')];
    o.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'tab:leaf', terminalId: 't1', state: 'done', receivedAt: 2, sessionId: 'thread-2' });
    await until(() => fake.sessions.has('codex:thread-2') && !fake.sessions.has('codex:thread-1'));

    o.state.agents.w1 = [];
    await worker.sync();
    await until(() => fake.sessions.size === 0);
  });

  it('the agents setting picks the agents; otherAgents attaches the rest as orca, by pane key', async () => {
    const { fake, o, worker } = await setUp({
      workspaces: [ws('w1', '/repo/one')],
      agents: { w1: [agent('codex', 'thread-1', 't1'), agent('gemini', 'gm-1', 't3'), agent('opencode', 'ses_1', 't8')] },
      settings: { agents: 'claude', otherAgents: true },
    });
    await worker.sync();
    assert.equal(worker.entries().size, 0, 'codex is not in the list; gemini has no pane key yet');
    o.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'tab-8:leaf-8', terminalId: 't8', state: 'done', receivedAt: 1 });
    o.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'tab-3:leaf-3', terminalId: 't3', state: 'done', receivedAt: 2 });
    await until(() => fake.sessions.has('orca:tab-3:leaf-3'));
    await worker.sync();
    assert.deepEqual([...worker.entries().keys()], ['orca:tab-3:leaf-3'], 'opencode has its own adapter, even with other agents on');
  });
});

describe('wakes', () => {
  const calls = (fake, method) => fake.calls.filter((call) => call.method === method);
  const one = (kind, session, terminal, state) => ({ workspaces: [ws('w1', '/repo/one')], agents: { w1: [agent(kind, session, terminal, state)] } });

  it('the daemon is told the terminal, the switch and the command line; a message stays with it, and counts until it is taken', async () => {
    const { fake, o, worker } = await setUp(one('codex', 'thread-1', 't1', 'done'), { cli: '/opt/orca' });
    await until(() => fake.sessions.has('codex:thread-1'));
    assert.deepEqual(fake.sessions.get('codex:thread-1').orca, { wake: true, terminal: 't1', cli: '/opt/orca' });
    const answer = await fake.wake({ session: 'thread-1', workspace: '/repo/one', artifact: 'open-artifacts://artifact/a1', artifactId: 'a1', text: 'Make the title bigger' });
    assert.equal(answer.status, 'failed', 'the daemon keeps it and starts the turn');
    assert.ok(worker.pending().has('a1'));
    fake.emit({ type: 'wake/state', artifactId: 'a1', via: 'inbox' });
    assert.equal((await fake.wake({ session: 'someone-else', artifactId: 'a2', text: 'x' })).status, 'failed');
    assert.deepEqual([...worker.pending().keys()], ['a1'], 'a session the worker does not know is not counted');
    fake.emit({ type: 'wake/state', artifactId: 'a1', via: 'taken' });
    await until(() => worker.pending().size === 0);
    assert.ok(!o.calls.some(([method]) => method.startsWith('terminal.')), 'the worker types nothing');
  });

  it("an agent in one of Orca's chats has no terminal: its hooks name the chat", async () => {
    const { fake, worker } = await setUp(one('antigravity', 'chat-1', null, 'done'));
    await until(() => fake.sessions.has('antigravity:chat-1'));
    assert.deepEqual(fake.sessions.get('antigravity:chat-1').orca, { wake: true });
    assert.equal((await fake.wake({ session: 'chat-1', artifactId: 'a1', text: 'x' })).status, 'failed');
    assert.ok(worker.pending().has('a1'), 'it counts as one in a terminal does');
  });

  it('a changed setting, or another terminal, is told at once', async () => {
    const { fake, o, worker } = await setUp(one('codex', 'thread-1', 't1', 'done'));
    await until(() => fake.sessions.has('codex:thread-1'));
    o.state.settings = { wakeIdleAgents: false, wakeLine: 'Handle the artifact messages.' };
    o.state.settingsChanged({ key: 'wakeIdleAgents' });
    await until(() => fake.sessions.get('codex:thread-1').orca.wake === false);
    assert.deepEqual(fake.sessions.get('codex:thread-1').orca, { wake: false, terminal: 't1', line: 'Handle the artifact messages.' });
    o.state.agents.w1 = [agent('codex', 'thread-1', 't2', 'done')];
    await worker.sync();
    await until(() => fake.sessions.get('codex:thread-1').orca.terminal === 't2');
    const attached = calls(fake, 'session.attach').length;
    await worker.sync();
    await pause(50);
    assert.equal(calls(fake, 'session.attach').length, attached, 'nothing changed: not attached again');
  });

  it('an Orca without settings events: the change goes along with the next message', async () => {
    const { fake, o } = await setUp(one('codex', 'thread-1', 't1', 'done'));
    await until(() => fake.sessions.has('codex:thread-1'));
    o.state.settings = { wakeIdleAgents: false };
    assert.equal((await fake.wake({ session: 'thread-1', artifactId: 'a1', text: 'x' })).status, 'failed');
    assert.equal(fake.sessions.get('codex:thread-1').orca.wake, false, 'before the daemon decides about waking');
  });

  it('the daemon hears that the agent is idle, also when it only leaves a prompt', async () => {
    const { fake, o } = await setUp(one('cursor', 'c-1', 't1', 'blocked'));
    await until(() => fake.sessions.has('cursor:c-1'));
    await fake.wake({ session: 'c-1', artifactId: 'a1', text: 'x' });
    await until(() => o.status.some((item) => item.visible === true), 1000);
    o.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'k', terminalId: 't1', state: 'done', receivedAt: 2, sessionId: 'c-1' });
    assert.equal((await fake.waitFor('session.status')).params.status, 'idle');
  });

  it('the person asks: the panel names the session, the command takes every idle agent a message waits for', async () => {
    const { fake, o } = await setUp({ workspaces: [ws('w1', '/repo/one')], agents: { w1: [agent('antigravity', 'agy-1', 't1', 'done'), agent('antigravity', 'agy-2', 't2', 'blocked'), agent('antigravity', 'chat-1', null, 'done')] } });
    await until(() => fake.sessions.size === 3);
    for (const [session, artifactId] of [['agy-1', 'a1'], ['agy-2', 'a2'], ['chat-1', 'a3']]) await fake.wake({ session, artifactId, text: 'x' });
    const asked = () => calls(fake, 'session.wake').map((call) => call.params.session).sort();
    assert.deepEqual(asked(), [], 'the daemon decides by itself');
    assert.deepEqual(await o.request('oa.nudge', { session: 'antigravity:agy-2' }), { ok: false, reason: 'blocked' });
    assert.deepEqual(await o.request('oa.nudge', { session: 'antigravity:gone' }), { ok: false, reason: 'unknown' });
    assert.deepEqual(await o.request('oa.nudge', { session: 'antigravity:chat-1' }), { ok: true });
    assert.deepEqual(asked(), ['chat-1']);
    assert.deepEqual(await o.command('nudgeWaiting'), { asked: 2 });
    assert.deepEqual(asked(), ['agy-1', 'chat-1', 'chat-1']);
  });

  it('what waited when the session attached counts too, and stays in the inbox', async () => {
    const { worker } = await setUp(one('codex', 'thread-1', 't1', 'working'), { before: (fake) => fake.queueInbox('thread-1', { text: 'Make it blue', artifactId: 'a7' }) });
    await until(() => worker.pending().has('a7'));
    assert.equal(worker.pending().get('a7').key, 'codex:thread-1');
  });

  it('a daemon without session.orca: what its answer took out of the inbox goes back, and the panel says it needs an update', async () => {
    const { fake, o } = await setUp(one('codex', 'thread-1', 't1', 'done'), {
      daemon: { features: ['wake.held', 'inbox.return'] },
      before: (fake) => fake.queueInbox('thread-1', { text: 'Make it blue', artifactId: 'a7' }),
    });
    const returned = await fake.waitFor('inbox.return');
    assert.equal(returned.params.session, 'thread-1');
    assert.deepEqual(returned.params.messages.map((item) => item.artifactId), ['a7']);
    await fake.wake({ session: 'thread-1', artifactId: 'a8', text: 'x' });
    assert.equal((await o.request('oa.status', {})).outdated, true);
    assert.deepEqual(await o.request('oa.nudge', { session: 'codex:thread-1' }), { ok: false, reason: 'outdated' });
  });

  it('a long wait is said once, in a notification and the status bar', async () => {
    const { fake, o, worker } = await setUp(one('codex', 'thread-1', 't1', 'working'), { timing: { overdueMs: 50 } });
    await until(() => fake.sessions.has('codex:thread-1'));
    await fake.wake({ session: 'thread-1', artifactId: 'a1', text: 'x' });
    await pause(80);
    await worker.tick();
    await worker.tick();
    assert.equal(o.notes.length, 1);
    assert.equal(o.status.at(-1).visible, true);
    fake.emit({ type: 'wake/state', artifactId: 'a1', via: 'taken' });
    await until(() => o.status.at(-1).visible === false);
  });

  it('a workspace without a terminal is read once, then left until an agent comes there', async () => {
    const { fake, o, worker } = await setUp({ workspaces: [ws('w1', '/repo/one', { status: { state: 'inactive', terminalCount: 0 } })] });
    const reads = () => o.calls.filter(([method]) => method === 'agents.list').length;
    await until(() => reads() === 1);
    await worker.sync();
    await worker.sync();
    assert.equal(reads(), 1, 'Orca is not asked again and again');
    o.state.agents.w1 = [agent('antigravity', 'chat-1', null, 'working')];
    // As Orca says it: the workspace's identity too, which is not the id its list gives a folder.
    o.emit('agent.status.changed', { workspaceId: 'w1', workspaceListId: 'identity:wt2:local:w1', paneKey: 'k', state: 'working', receivedAt: 1, sessionId: 'chat-1' });
    await until(() => fake.sessions.has('antigravity:chat-1'));
    await worker.sync();
    assert.ok(worker.entries().has('antigravity:chat-1'));

    // One whose ids are both new to the list: every workspace is read again.
    o.state.workspaces = [...o.state.workspaces, ws('w2', '/repo/two', { status: { state: 'inactive', terminalCount: 0 } })];
    await worker.sync();
    o.state.agents.w2 = [agent('antigravity', 'chat-2', null, 'working')];
    o.emit('agent.status.changed', { workspaceId: 'other-form-of-w2', paneKey: 'k2', state: 'working', receivedAt: 2, sessionId: 'chat-2' });
    await until(() => fake.sessions.has('antigravity:chat-2'));
    o.state.agents = {};
    await worker.sync();
    await until(() => fake.sessions.size === 0);
  });
});

describe('pages and the panel', () => {
  it('host.open opens the page in the session workspace, through tab create', async () => {
    const runs = [];
    const runCli = async (args) => {
      runs.push(args);
      if (args[1] === 'list') return { ok: true, result: { tabs: [] } };
      return { ok: true, result: { browserPageId: 'page-1' } };
    };
    const { fake } = await setUp({ workspaces: [ws('w1', '/repo/one')], agents: { w1: [agent('codex', 'thread-1', 't1')] } }, { runCli });
    await until(() => fake.sessions.has('codex:thread-1'));
    assert.ok(fake.hellos.at(-1).caps.open, 'it shows pages');
    const answer = await fake.open({ session: 'thread-1', url: 'open-artifacts://artifact/a1', view_url: 'http://127.0.0.1:7777/a/a1' });
    assert.equal(answer.opened, true);
    assert.deepEqual(runs.at(-1), ['tab', 'create', '--url', 'http://127.0.0.1:7777/a/a1', '--worktree', 'path:/repo/one', '--json', '--focus']);
  });

  it('host.open switches to a tab that shows the artifact already; openInOrca off leaves it to the daemon', async () => {
    const runs = [];
    const runCli = async (args) => {
      runs.push(args);
      if (args[1] === 'list') return { ok: true, result: { tabs: [{ browserPageId: 'page-9', url: 'http://127.0.0.1:7777/a/a1?x=1', index: 0, title: 'A', active: false }] } };
      return { ok: true, result: { switched: 0, browserPageId: 'page-9' } };
    };
    const { fake, o } = await setUp({ workspaces: [ws('w1', '/repo/one')], agents: { w1: [agent('codex', 'thread-1', 't1')] } }, { runCli });
    await until(() => fake.sessions.has('codex:thread-1'));
    assert.equal((await fake.open({ session: 'thread-1', url: 'open-artifacts://artifact/a1', view_url: 'http://127.0.0.1:7777/a/a1' })).opened, true);
    assert.deepEqual(runs.at(-1).slice(0, 4), ['tab', 'switch', '--page', 'page-9']);
    o.state.settings = { openInOrca: false };
    const count = runs.length;
    assert.equal((await fake.open({ session: 'thread-1', url: 'open-artifacts://artifact/a1', view_url: 'http://127.0.0.1:7777/a/a1' })).opened, false);
    assert.equal(runs.length, count);
  });

  it('without the command line it does not claim to show pages', async () => {
    const { fake } = await setUp({ workspaces: [ws('w1', '/repo/one')], agents: { w1: [agent('codex', 'thread-1', 't1')] } });
    await until(() => fake.sessions.has('codex:thread-1'));
    assert.equal(fake.hellos.at(-1).caps.open, undefined);
  });

  it('oa.list gives the focused workspace artifacts, newest first, with what waits', async () => {
    const artifacts = [
      { id: 'a1', url: 'open-artifacts://artifact/a1', title: 'Deck', type: 'slides', typeTitle: 'Slides', root: '/repo/one/deck', view_url: 'http://x/a/a1', updatedAt: '2026-01-01T00:00:00Z', owner: { harness: 'codex', session: 'thread-1', workspace: '/repo/one', status: 'idle', live: true } },
      { id: 'a2', url: 'open-artifacts://artifact/a2', title: 'Board', type: 'whiteboard', root: '/elsewhere/board', view_url: 'http://x/a/a2', updatedAt: '2026-02-01T00:00:00Z', owner: null },
      { id: 'a3', url: 'open-artifacts://artifact/a3', title: 'Doc', type: 'doc', root: '/repo/one-more/doc', view_url: 'http://x/a/a3', updatedAt: '2026-03-01T00:00:00Z', owner: null },
      { id: 'a4', url: 'open-artifacts://artifact/a4', title: 'Old', type: 'doc', root: '/repo/one/old', view_url: 'http://x/a/a4', updatedAt: '2026-04-01T00:00:00Z', owner: null, trashedAt: '2026-04-02T00:00:00Z' },
    ];
    const { fake, o } = await setUp(
      { workspaces: [ws('w1', '/repo/one')], agents: { w1: [agent('codex', 'thread-1', 't1', 'working')] }, context: { workspaceId: 'w1', branch: 'main', displayName: 'w1', terminals: [] } },
      { api: async (_state, name) => (name === 'artifacts' ? { artifacts } : null) },
    );
    await until(() => fake.sessions.has('codex:thread-1'));
    await fake.wake({ session: 'thread-1', artifactId: 'a1', text: 'x' });
    const answer = await o.request('oa.list', {});
    assert.equal(answer.workspace.path, '/repo/one');
    assert.equal(answer.remote, undefined, 'a local workspace is listed as before');
    assert.deepEqual(
      answer.artifacts.map((a) => [a.id, a.type, a.waiting, a.session]),
      [['a1', 'Slides', 1, 'codex:thread-1']],
    );
    const status = await o.request('oa.status', {});
    assert.equal(status.daemon.url, fake.url);
    assert.deepEqual(status.connected, ['codex']);
  });

  it('oa.list for a workspace on another computer: remote, and no artifacts from this daemon', async () => {
    const asked = [];
    const artifacts = [{ id: 'a1', url: 'open-artifacts://artifact/a1', title: 'Deck', type: 'slides', root: '/srv/work/repo/deck', view_url: 'http://x/a/a1', updatedAt: '2026-01-01T00:00:00Z', owner: null }];
    const { fake, o } = await setUp(
      {
        workspaces: [ws('w1', '/repo/one'), ws('srv', '/srv/work/repo', { hostId: 'runtime:srv' }), ws('box', '/srv/repo', { hostId: 'ssh:x' }), ws('wsl', '\\\\wsl.localhost\\Ubuntu\\repo', { hostId: 'local' })],
        agents: { w1: [agent('codex', 'thread-1', 't1')], srv: [agent('codex', 'remote-1', 't2')] },
        context: { workspaceId: 'srv', branch: 'main', displayName: 'srv', terminals: [] },
      },
      { api: async (_state, name) => (asked.push(name), name === 'artifacts' ? { artifacts } : null) },
    );
    await until(() => fake.sessions.has('codex:thread-1'));
    assert.deepEqual(await o.request('oa.list', {}), {
      daemon: true,
      workspace: { id: 'srv', name: 'srv', path: '/srv/work/repo' },
      remote: { kind: 'runtime' },
      artifacts: [],
    });
    assert.equal((await o.request('oa.list', { workspaceId: 'box' })).remote.kind, 'ssh');
    assert.equal((await o.request('oa.list', { workspaceId: 'wsl' })).remote.kind, 'wsl');
    assert.deepEqual(asked, [], 'this computer\'s daemon is not asked for its artifacts');
    assert.ok(!fake.sessions.has('codex:remote-1'), 'the server\'s agents are not attached here');

    // The same workspace by its name and branch, when the context gives no id.
    o.state.context = { branch: 'main', displayName: 'box', terminals: [] };
    assert.equal((await o.request('oa.list', {})).remote.kind, 'ssh');

    // A local one is listed as before.
    const local = await o.request('oa.list', { workspaceId: 'w1' });
    assert.equal(local.remote, undefined);
    assert.equal(local.workspace.path, '/repo/one');
    assert.deepEqual(asked, ['artifacts']);
  });
  // 2026-12-07 (issue #133): a workspace on a paired Orca server is not in Orca's workspace.list on the desktop, and
  // readContext gives the server's own id; the panel matched it by name and branch to a local one, or to none.
  it('oa.list: a focused workspace Orca does not list is on a paired server, even with a local twin of its name', async () => {
    const asked = [];
    const artifacts = [{ id: 'a1', url: 'open-artifacts://artifact/a1', title: 'Mac deck', type: 'slides', root: '/Users/me/main/deck', view_url: 'http://x/a/a1', updatedAt: '2026-01-01T00:00:00Z', owner: null }];
    const { o } = await setUp(
      {
        workspaces: [ws('identity:wt2:local:1', '/Users/me/main', { name: 'main' }), ws('folder:2', '/Users/me/notes', { name: 'notes', hostId: null, branch: null })],
        context: { workspaceId: 'repo-1::/srv/work/main', branch: 'main', displayName: 'main', terminals: [] },
      },
      { api: async (_state, name) => (asked.push(name), name === 'artifacts' ? { artifacts } : null) },
    );
    assert.deepEqual(await o.request('oa.list', {}), {
      daemon: true,
      workspace: { id: 'repo-1::/srv/work/main', name: 'main', path: null },
      remote: { kind: 'runtime' },
      artifacts: [],
    });
    o.state.context = { workspaceId: 'repo-1::/srv/work/kelpfish', branch: 'feature', displayName: 'kelpfish', terminals: [] };
    assert.deepEqual((await o.request('oa.list', {})).remote, { kind: 'runtime' });
    assert.deepEqual(asked, [], 'this computer\'s daemon is not asked for its artifacts');

    // The local one of the same name is listed as before.
    o.state.context = { workspaceId: 'identity:wt2:local:1', branch: 'main', displayName: 'main', terminals: [] };
    const local = await o.request('oa.list', {});
    assert.equal(local.remote, undefined);
    assert.deepEqual(local.artifacts.map((a) => a.title), ['Mac deck']);
  });

  it('oa.list: a workspace made since the last read is read again and listed here; a list cut short decides nothing', async () => {
    const artifacts = [{ id: 'a1', url: 'open-artifacts://artifact/a1', title: 'New deck', type: 'slides', root: '/repo/new/deck', view_url: 'http://x/a/a1', updatedAt: '2026-01-01T00:00:00Z', owner: null }];
    const { o } = await setUp({ workspaces: [ws('w1', '/repo/one')], context: { workspaceId: 'w1', branch: 'main', displayName: 'w1', terminals: [] } }, { api: async (_state, name) => (name === 'artifacts' ? { artifacts } : null) });
    assert.equal((await o.request('oa.list', {})).workspace.id, 'w1');
    o.state.workspaces = [...o.state.workspaces, ws('w2', '/repo/new')];
    o.state.context = { workspaceId: 'w2', branch: 'main', displayName: 'w2', terminals: [] };
    const fresh = await o.request('oa.list', {});
    assert.equal(fresh.remote, undefined);
    assert.equal(fresh.workspace.path, '/repo/new');
    assert.deepEqual(fresh.artifacts.map((a) => a.title), ['New deck']);

    o.state.truncated = true;
    o.state.context = { workspaceId: 'repo-1::/srv/work/far', branch: 'main', displayName: 'far', terminals: [] };
    const unsure = await o.request('oa.list', {});
    assert.equal(unsure.remote, undefined, 'not said to be elsewhere');
    assert.equal(unsure.workspace, null, 'every artifact, as for no workspace');
  });
});

describe('an artifact opened from the library page', () => {
  /** The worker with three workspaces, an artifact `a1` changed by `change`, and what it ran. */
  async function library({ change = {}, tabs = [], runCli = true, ...options } = {}) {
    const runs = [];
    const artifact = { id: 'a1', title: 'Deck', root: '/elsewhere/deck', view_url: 'http://127.0.0.1:7777/a/a1', owner: null, ...change };
    const run = async (args) => {
      runs.push(args);
      return { ok: true, result: args[1] === 'list' ? { tabs } : { browserPageId: 'page-1' } };
    };
    const { fake, o } = await setUp(
      {
        workspaces: [ws('w1', '/repo/one'), ws('w2', '/repo/one/.worktrees/two'), ws('far', '/srv/repo', { hostId: 'ssh:box' })],
        agents: { w1: [agent('codex', 'thread-1', 't1')] },
        context: { workspaceId: 'w2', branch: 'main', displayName: 'w2', terminals: [] },
        ...options,
      },
      { runCli: runCli ? run : null, api: async (_state, name, _body, { query } = {}) => (name === 'artifact' && query.id === 'a1' ? artifact : name === 'artifact' ? Promise.reject(new Error('There is no such artifact.')) : { artifacts: [] }) },
    );
    await until(() => fake.sessions.has('codex:thread-1'));
    runs.length = 0;
    const fronted = () => o.calls.filter(([method]) => method === 'workspace.open').map(([, params]) => params.workspaceId);
    return { o, runs, fronted, show: (input = { id: 'a1' }) => o.request('oa.show', input) };
  }
  const viewUrl = 'http://127.0.0.1:7777/a/a1';
  const worktree = (runs) => runs.at(-1)[runs.at(-1).indexOf('--worktree') + 1];

  it('opens in the workspace of the session that made it, and brings that to the front', async () => {
    const { runs, fronted, show } = await library({ change: { root: '/repo/one/.worktrees/two/deck', owner: { harness: 'codex', session: 'thread-1', workspace: '/repo/one' } } });
    assert.deepEqual(await show(), { opened: true, viewUrl });
    assert.deepEqual(runs.at(-1), ['tab', 'create', '--url', viewUrl, '--worktree', 'path:/repo/one', '--json', '--focus']);
    assert.deepEqual(fronted(), ['w1']);
  });

  it('without that session, in the closest workspace around its session’s folder, else around its own; else the focused one', async () => {
    const gone = await library({ change: { root: '/repo/one/.worktrees/two/deck', owner: { harness: 'codex', session: 'gone', workspace: '/repo/one/app' } } });
    assert.equal((await gone.show()).opened, true);
    assert.deepEqual([worktree(gone.runs), gone.fronted()], ['path:/repo/one', ['w1']]);
    const none = await library({ change: { root: '/repo/one/.worktrees/two/deck' } });
    await none.show();
    assert.deepEqual([worktree(none.runs), none.fronted()], ['path:/repo/one/.worktrees/two', ['w2']]);
    const elsewhere = await library({ change: { root: '/repo/one-more/deck' }, context: { workspaceId: 'w1', branch: 'main', displayName: 'w1', terminals: [] } });
    await elsewhere.show();
    assert.deepEqual([worktree(elsewhere.runs), elsewhere.fronted()], ['path:/repo/one', ['w1']]);
  });

  it('with no workspace on this computer to show it in, the address is answered for the system browser', async () => {
    for (const context of [null, { workspaceId: 'far', branch: 'main', displayName: 'far', terminals: [] }]) {
      const { runs, fronted, show } = await library({ context });
      assert.deepEqual(await show(), { opened: false, viewUrl, reason: 'no-workspace' });
      // A path on another computer is not the same folder here.
      const { show: remote } = await library({ context, change: { root: '/srv/repo/deck' } });
      assert.equal((await remote()).reason, 'no-workspace');
      assert.deepEqual([runs, fronted()], [[], []]);
    }
  });

  it('so it is when the person turned Orca’s browser off, or there is no command line', async () => {
    const off = await library({ settings: { openInOrca: false }, change: { root: '/repo/one/deck' } });
    assert.deepEqual(await off.show(), { opened: false, viewUrl, reason: 'system' });
    assert.deepEqual(off.runs, []);
    const none = await library({ runCli: false, change: { root: '/repo/one/deck' } });
    assert.deepEqual(await none.show({ id: 'a1', share: true }), { opened: false, viewUrl: `${viewUrl}?panel=share`, reason: 'no-cli' });
  });

  it('with its Share panel: a tab that shows it already goes there', async () => {
    const { runs, show } = await library({ change: { root: '/repo/one/deck' }, tabs: [{ browserPageId: 'page-9', url: `${viewUrl}#slide=2`, index: 0 }] });
    assert.equal((await show({ id: 'a1', share: true })).opened, true);
    assert.deepEqual(runs.slice(1).map((args) => args.slice(0, 4)), [['tab', 'switch', '--page', 'page-9'], ['browser', 'goto', '--url', `${viewUrl}?panel=share`]]);
    runs.length = 0;
    await show();
    assert.deepEqual(runs.map((args) => args[1]), ['list', 'switch'], 'opened plainly, it stays where it was');
  });

  it('a workspace that does not come to the front leaves it open behind the page; an unknown artifact says why', async () => {
    const { o, show } = await library({ change: { root: '/repo/one/deck' }, openFails: true });
    assert.deepEqual(await show(), { opened: true, viewUrl, behind: true });
    assert.ok(o.logs.some((line) => /workspace\.open w1/.test(line)));
    assert.deepEqual(await show({ id: 'a2' }), { opened: false, reason: 'There is no such artifact.' });
    assert.deepEqual(await show({}), { opened: false, reason: 'invalid' });
  });
});

describe('the panel without a daemon', () => {
  /** A worker with no daemon running and none to start. */
  function bare(orcaOptions) {
    const o = fakeOrca(orcaOptions);
    const worker = createWorker(o.orca, {
      createHarness: async () => {
        throw new Error('no runtime');
      },
      readDaemon: async () => null,
      ensureDaemon: async () => {
        throw new Error('no runtime');
      },
      api: async () => {
        throw new Error('no daemon');
      },
      runCli: null,
      timing: FAST,
    });
    worker.activate();
    stops.push(() => worker.deactivate());
    return { o, worker };
  }

  it('a workspace on a paired server is remote, with this computer\'s daemon not running', async () => {
    const { o } = bare({
      workspaces: [ws('srv', '/srv/work/repo', { hostId: 'runtime:srv' })],
      context: { workspaceId: 'srv', branch: 'main', displayName: 'srv', terminals: [] },
    });
    assert.deepEqual(await o.request('oa.list', {}), {
      daemon: false,
      workspace: { id: 'srv', name: 'srv', path: '/srv/work/repo' },
      remote: { kind: 'runtime' },
      artifacts: [],
    });
  });

  it('a local workspace, or one Orca cannot list, is not running as before', async () => {
    const { o } = bare({ workspaces: [ws('w1', '/repo/one')], context: { workspaceId: 'w1', branch: 'main', displayName: 'w1', terminals: [] } });
    assert.deepEqual(await o.request('oa.list', {}), { daemon: false, workspace: null, artifacts: [] });
    const failing = bare({ listFails: true, context: { workspaceId: 'w1', branch: 'main', displayName: 'w1', terminals: [] } });
    assert.deepEqual(await failing.o.request('oa.list', {}), { daemon: false, workspace: null, artifacts: [] });
    assert.ok(failing.o.logs.some((line) => line.includes('workspace.list')));
  });
});
