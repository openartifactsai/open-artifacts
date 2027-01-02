/**
 * The Orca plugin's worker: the Open Artifacts adapter for the agents that run in Orca's terminals and chats.
 *
 * - **Sessions.** It lists Orca's workspaces and their agents (`workspace.list`, `agents.list`) and follows
 *   `agent.status.changed`, and attaches each agent's session to the daemon under the agent's own harness
 *   (`agents.mjs`), with its status: `running` while the agent works, `idle` otherwise. A session that leaves Orca is
 *   detached. One `createHarness` connection per harness name: the daemon knows a session by `<harness>:<session>`.
 * - **Wakes.** The daemon starts an idle agent's turn when a page's messages wait for it, by typing one fixed line into
 *   its terminal or sending it to its chat with Orca's command line (`packages/daemon/src/orca-wake.ts`). The worker
 *   types nothing: Orca lets a plugin type only into the workspace in front. It tells the daemon what it needs with each
 *   session (`session.attach`'s `orca`): the agent's terminal, whether the person lets idle agents be woken here, and
 *   their line. What waits never leaves the session's inbox: the agent's hooks hand it over at the start of the turn.
 * - **Pages.** `host.open` shows the page in Orca's browser, through Orca's command line (`cli.mjs`).
 * - **The library page.** Its frame has no network, so `library.ts` makes its calls to the daemon for it.
 * - **The panel and the status bar.** `oa.*` requests for the panel; the `waiting` status bar item shows while a
 *   message waits on an agent that needs the person, or has waited long.
 *
 * Everything outside is passed in (`deps`), so the tests run it against a fake daemon and a fake Orca.
 */

import { OTHER_HARNESS, harnessOf, isLocalWorkspace, ownWakeLine, sessionStatus, workspaceHost, DEFAULT_AGENTS, DEFAULT_WAKE_LINE } from './agents.mjs';
import { openTab } from './cli.mjs';
import { createLibrary } from './library.ts';
import { ASK } from './wire.ts';

/** The settings when the person has not changed them (`contributes.settings` gives the same defaults). */
export const DEFAULT_SETTINGS = Object.freeze({
  openInOrca: true,
  wakeIdleAgents: true,
  wakeLine: DEFAULT_WAKE_LINE,
  agents: DEFAULT_AGENTS,
  otherAgents: false,
  cliPath: '',
});

/** Timings, ms; tests shorten them. */
export const TIMING = Object.freeze({
  /** How often the whole agent list is read again. */
  syncMs: 60_000,
  /** A message waiting this long gets a notification, and the status bar item. */
  overdueMs: 5 * 60_000,
  /** How often waiting messages are checked. */
  tickMs: 30_000,
  /** How long settings are read once for. */
  settingsMs: 5_000,
  /** How long a workspace's agents are listed again after an event. */
  refreshMs: 300,
  /** How long the panel's `oa.changed` waits for more changes. */
  changedMs: 500,
});

/** A message that waits for an agent is dropped from the count after this long (it still waits in the daemon's inbox). */
const FORGET_MS = 24 * 60 * 60_000;

/** The id of the status bar item (`contributes.statusBarItems`). */
const STATUS_ITEM = 'waiting';

const keyOf = (harness, session) => `${harness}:${session}`;

/** Whether `path` is `root` or inside it. */
function under(path, root) {
  if (typeof path !== 'string' || typeof root !== 'string' || !path || !root) return false;
  const norm = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const a = norm(path);
  const b = norm(root);
  const fold = /^[a-z]:\//i.test(b);
  const [x, y] = fold ? [a.toLowerCase(), b.toLowerCase()] : [a, b];
  return x === y || x.startsWith(`${y}/`);
}

const message = (error) => String(error?.message ?? error ?? 'unknown error');

/**
 * One worker. `deps`: `createHarness`, `readDaemon`, `ensureDaemon`, `api` (the kit's), `runCli(args)` or `null`
 * (Orca's command line, found), `cli` (its path), `home` (an Open Artifacts home, tests), `timing`, `timers`
 * (`setTimeout`/`clearTimeout`/`setInterval`/`clearInterval`), `now`, `reconnect`.
 */
export function createWorker(orca, deps) {
  const timing = { ...TIMING, ...deps.timing };
  const timers = deps.timers ?? globalThis;
  const now = deps.now ?? Date.now;
  const home = deps.home;
  const log = (line) => {
    try {
      orca.log(`open-artifacts: ${line}`);
    } catch {
      // logging must not break anything
    }
  };

  let stopped = false;
  /** Sessions in Orca's terminals, by `<harness>:<session>`. */
  const entries = new Map();
  /** Orca's `paneKey` of a terminal (from `agent.status.changed`): an `orca` agent's session. */
  const paneKeys = new Map();
  /** Orca's workspaces, by id (`workspace.list`). */
  let workspaces = new Map();
  /** One daemon connection per harness name. */
  const connections = new Map();
  /** The connection whose events the worker follows (one is enough: every connection gets the same events). */
  let listening = null;
  /** Messages that wait for an agent, by artifact id. */
  const pending = new Map();
  let settingsRead = { at: -Infinity, value: { ...DEFAULT_SETTINGS } };
  let daemonError = null;
  let statusShown = null;
  const owned = new Set();
  const refreshes = new Map();
  /** Workspaces without a terminal whose agents were read once, and the settings that said which agents to take. */
  const looked = new Set();
  let lookedFor = '';
  let changedTimer = null;

  const later = (fn, ms) => {
    const timer = timers.setTimeout(() => {
      owned.delete(timer);
      if (!stopped) fn();
    }, ms);
    owned.add(timer);
    return timer;
  };

  const call = (method, params) => orca.host.call(method, params);

  const library = createLibrary({ readDaemon: () => deps.readDaemon(home), log, ...(deps.library ?? {}) });

  // ---- settings ----

  async function settings({ fresh = false } = {}) {
    if (!fresh && now() - settingsRead.at < timing.settingsMs) return settingsRead.value;
    let given = {};
    try {
      const answer = await call('settings.get', {});
      given = answer?.settings && typeof answer.settings === 'object' ? answer.settings : {};
    } catch (error) {
      log(`settings.get: ${message(error)}`);
    }
    const value = { ...DEFAULT_SETTINGS };
    for (const key of Object.keys(DEFAULT_SETTINGS)) if (typeof given[key] === typeof DEFAULT_SETTINGS[key]) value[key] = given[key];
    settingsRead = { at: now(), value };
    return value;
  }

  // ---- daemon connections ----

  function connection(name) {
    let slot = connections.get(name);
    if (slot) return slot;
    slot = { name, harness: null };
    connections.set(name, slot);
    void Promise.resolve()
      .then(() =>
        deps.createHarness({
          harness: name,
          wake: (params) => wake(name, params),
          ...(deps.runCli ? { open: (request) => open(name, request) } : {}),
          autoStart: true,
          ...(home ? { home } : {}),
          ...(deps.reconnect ? { reconnect: deps.reconnect } : {}),
          log: (line) => log(`[${name}] ${line}`),
        }),
      )
      .then(
        (made) => {
          if (stopped || connections.get(name) !== slot) {
            made.close();
            return;
          }
          slot.harness = made;
          daemonError = null;
          made.on('state', () => void postStatus());
          if (!listening) follow(slot);
          for (const entry of entries.values()) if (entry.harness === name) void attach(entry);
          log(`connected as ${name}`);
          void postStatus();
        },
        (error) => {
          // No runtime, or the daemon would not start: the next sync tries again.
          if (connections.get(name) === slot) connections.delete(name);
          daemonError = message(error);
          log(`could not connect as ${name}: ${daemonError}`);
          void postStatus();
        },
      );
    return slot;
  }

  /** Follows one connection's events: waiting messages taken, artifacts changing. */
  function follow(slot) {
    listening = slot;
    slot.harness.on('event', (event) => onDaemonEvent(event));
    slot.harness.on('artifact', () => changed());
  }

  /** Whether the daemon behind this connection starts the turns of agents in Orca (feature `session.orca`). */
  const wakes = (made) => !!made?.features.includes('session.orca');

  /** What the daemon needs to wake the entry's agent here (`session.attach`'s `orca`). */
  function orcaOf(entry, values) {
    const line = ownWakeLine(values.wakeLine);
    return {
      wake: values.wakeIdleAgents,
      ...(entry.terminalId ? { terminal: entry.terminalId } : {}),
      ...(line ? { line } : {}),
      ...(deps.cli ? { cli: deps.cli } : {}),
    };
  }

  async function attach(entry) {
    const values = await settings();
    // A new connection attaches all current entries once it is ready.
    const made = connection(entry.harness).harness;
    if (!made || entry.attaching || entries.get(entry.key) !== entry) return;
    const status = sessionStatus(entry.state);
    const place = orcaOf(entry, values);
    entry.said = JSON.stringify(place);
    entry.attaching = true;
    try {
      const { inbox, waiting = [] } = await made.attach({
        session: entry.session,
        workspace: entry.workspace,
        ...(entry.title ? { title: entry.title } : {}),
        status,
        orca: place,
      });
      await giveBack(made, entry, inbox);
      if (entries.get(entry.key) !== entry) return;
      entry.attached = true;
      if (status !== sessionStatus(entry.state)) restate(entry);
      for (const id of waiting) if (!pending.has(id)) hold(entry, id);
    } catch (error) {
      // Not connected, or it would not: the next read of the list attaches it.
      log(`attach ${entry.key}: ${message(error)}`);
      return;
    } finally {
      entry.attaching = false;
    }
    // Its terminal or a setting changed meanwhile.
    await renew(entry);
  }

  /** An older daemon gives what waited with its answer, out of the inbox: it goes back there, for the agent's hooks. */
  async function giveBack(made, entry, inbox) {
    if (!inbox.length) return;
    try {
      if (!made.features.includes('inbox.return')) throw new Error('this Open Artifacts cannot take them back');
      await made.client.request('inbox.return', { session: entry.session, workspace: entry.workspace, messages: inbox });
    } catch (error) {
      log(`${inbox.length} message(s) for ${entry.key} are not in its inbox any more: ${message(error)}`);
    }
  }

  /** Attaches the entry again when its terminal or the person's settings are not what the daemon was told, or it was not told yet. */
  async function renew(entry) {
    const place = JSON.stringify(orcaOf(entry, await settings()));
    if (entry.attached ? place !== entry.said : connections.get(entry.harness)?.harness?.connected) await attach(entry);
  }

  function detach(entry) {
    const made = connections.get(entry.harness)?.harness;
    if (made) void made.detach(entry.session).catch(() => undefined);
  }

  function restate(entry) {
    const made = connections.get(entry.harness)?.harness;
    if (made && entry.attached) void made.status(entry.session, sessionStatus(entry.state)).catch(() => undefined);
  }

  // ---- Orca's agents ----

  /** Adds or updates one session; answers its entry. */
  function upsert(fields, seen) {
    const key = keyOf(fields.harness, fields.session);
    seen?.add(key);
    const entry = entries.get(key);
    if (!entry) {
      const made = { key, attached: false, attaching: false, said: '', ...fields };
      entries.set(key, made);
      void attach(made);
      return made;
    }
    const was = entry.state;
    Object.assign(entry, fields);
    moved(entry, was);
    void renew(entry);
    return entry;
  }

  /** The entry's state moved from `was`. The daemon hears of every `done`: the agent may have been at a prompt, which is idle too. */
  function moved(entry, was) {
    if (sessionStatus(was) !== sessionStatus(entry.state) || (entry.state === 'done' && was !== 'done')) restate(entry);
    if (entry.state !== was) void showStatus();
  }

  function drop(entry) {
    entries.delete(entry.key);
    detach(entry);
    // Its messages wait in the daemon's inbox for the session's next start; nothing here can start it now.
    for (const [id, item] of pending) if (item.key === entry.key) forget(id);
  }

  /** The agents of one workspace, as entries; `seen` collects their keys. */
  async function listWorkspace(row, values, seen) {
    let agents = [];
    try {
      agents = (await call('agents.list', { workspaceId: row.id }))?.agents ?? [];
    } catch (error) {
      log(`agents.list ${row.id}: ${message(error)}`);
      return false;
    }
    for (const agent of agents) {
      const harness = harnessOf(agent?.agent, values);
      if (!harness) continue;
      const terminalId = typeof agent.terminalId === 'string' ? agent.terminalId : null;
      const session = harness === OTHER_HARNESS ? (terminalId ? paneKeys.get(terminalId) : null) : agent.sessionId;
      if (typeof session !== 'string' || !session) continue;
      upsert(
        {
          harness,
          session,
          agent: agent.agent,
          workspace: row.path,
          workspaceId: row.id,
          terminalId,
          title: typeof agent.title === 'string' ? agent.title : null,
          state: agent.state,
        },
        seen,
      );
    }
    return true;
  }

  /** Reads every local workspace's agents again: attaches the new sessions, detaches the gone ones. */
  async function sync() {
    if (stopped) return;
    const values = await settings({ fresh: true });
    let rows;
    try {
      rows = (await call('workspace.list', { includeStatus: true }))?.workspaces ?? [];
    } catch (error) {
      log(`workspace.list: ${message(error)}`);
      return;
    }
    workspaces = new Map(rows.map((row) => [row.id, row]));
    const agentsWanted = JSON.stringify([values.agents, values.otherAgents]);
    if (agentsWanted !== lookedFor) looked.clear();
    lookedFor = agentsWanted;
    const inhabited = new Set([...entries.values()].map((entry) => entry.workspaceId));
    const seen = new Set();
    const failed = new Set();
    for (const row of rows) {
      if (!isLocalWorkspace(row)) continue;
      // Without a terminal there can still be chats, which Orca does not count. Reading a workspace's agents is work for
      // Orca, so one that had none of ours is not read each time: a chat that comes there later says so with its status.
      if (row.status?.terminalCount === 0 && looked.has(row.id) && !inhabited.has(row.id)) continue;
      if (await listWorkspace(row, values, seen)) looked.add(row.id);
      else failed.add(row.id);
    }
    if (stopped) return;
    for (const entry of [...entries.values()]) if (!seen.has(entry.key) && !failed.has(entry.workspaceId)) drop(entry);
    void showStatus();
  }

  /**
   * Lists the agents of an event's workspace again, soon (events come in bursts). `ids`: what the event calls it; Orca's
   * list uses one of them, not always the same.
   */
  function refreshSoon(...ids) {
    const named = ids.filter((id) => typeof id === 'string' && id);
    if (!named.length || refreshes.has(named[0])) return;
    refreshes.set(
      named[0],
      later(async () => {
        refreshes.delete(named[0]);
        const row = named.map((id) => workspaces.get(id)).find(Boolean);
        if (!row) {
          // An agent is in a workspace this does not know: it may be any of them, those without a terminal too.
          looked.clear();
          await sync();
          return;
        }
        if (!isLocalWorkspace(row)) return;
        const seen = new Set();
        if (!(await listWorkspace(row, await settings(), seen))) return;
        for (const entry of [...entries.values()]) if (entry.workspaceId === row.id && !seen.has(entry.key)) drop(entry);
        void showStatus();
      }, timing.refreshMs),
    );
  }

  function onAgentStatus(event) {
    if (!event || typeof event !== 'object') return;
    const { terminalId, paneKey, state } = event;
    if (typeof terminalId === 'string' && typeof paneKey === 'string') paneKeys.set(terminalId, paneKey);
    let entry = null;
    for (const candidate of entries.values()) {
      if ((terminalId && candidate.terminalId === terminalId) || (paneKey && candidate.harness === OTHER_HARNESS && candidate.session === paneKey)) {
        entry = candidate;
        break;
      }
    }
    // The same session still: take the state as it is. Anything else (a new pane, a new session id in the same
    // terminal) is read from `agents.list`, which also says what kind of agent it is.
    if (entry && (entry.harness === OTHER_HARNESS || !event.sessionId || event.sessionId === entry.session)) {
      const was = entry.state;
      if (typeof state === 'string') entry.state = state;
      if (typeof event.title === 'string' && event.title) entry.title = event.title;
      moved(entry, was);
      return;
    }
    refreshSoon(event.workspaceListId, event.workspaceId);
  }

  function onWorkspaceRemoved(event) {
    const ids = new Set([event?.workspaceId, event?.workspaceListId].filter(Boolean));
    for (const entry of [...entries.values()]) if (ids.has(entry.workspaceId) || (event?.path && entry.workspace === event.path)) drop(entry);
    for (const id of ids) workspaces.delete(id);
    void showStatus();
  }

  // ---- wakes ----

  /**
   * `wake.deliver`: always `failed`, which leaves the message in the session's inbox, and the daemon starts the turn that
   * takes it. The worker counts it for the bell and the panel, and sees to it that the daemon has the person's settings.
   */
  async function wake(name, params) {
    const entry = params?.session ? entries.get(keyOf(name, params.session)) : null;
    if (!entry) return 'failed';
    const id = String(params.artifactId ?? '');
    if (id) hold(entry, id);
    await renew(entry);
    return 'failed';
  }

  /** Messages from the page of artifact `id` wait for the entry's agent. */
  function hold(entry, id) {
    pending.set(id, { id, key: entry.key, since: now(), notified: false });
    waitingChanged();
  }

  function forget(id) {
    if (pending.delete(id)) waitingChanged();
  }

  function onDaemonEvent(event) {
    if (!event || event.type !== 'wake/state' || typeof event.artifactId !== 'string') return;
    // The owner session took its inbox (a hook, a tool call, a wait): nothing waits anymore.
    if (event.via === 'taken' || event.via === 'live') forget(event.artifactId);
  }

  /** Has the daemon start the turn of the entry's idle agent now: the person asked (the panel, the command). */
  async function ask(entry) {
    const made = connections.get(entry.harness)?.harness;
    if (!made?.connected) return { ok: false, reason: 'no-daemon' };
    if (!wakes(made)) return { ok: false, reason: 'outdated' };
    if (entry.state !== 'done') return { ok: false, reason: entry.state };
    try {
      return await made.client.request('session.wake', { session: entry.session, workspace: entry.workspace });
    } catch (error) {
      log(`session.wake ${entry.key}: ${message(error)}`);
      return { ok: false, reason: message(error) };
    }
  }

  /** Messages waiting on an agent that needs the person, or for longer than `overdueMs`. */
  function stuck() {
    const list = [];
    for (const item of pending.values()) {
      const entry = entries.get(item.key);
      if (!entry) continue;
      if (entry.state === 'blocked' || entry.state === 'waiting' || now() - item.since >= timing.overdueMs) list.push({ item, entry });
    }
    return list;
  }

  /** Checks the waiting messages: forgets old ones, says once when one has waited long. */
  async function tick() {
    for (const item of [...pending.values()]) if (now() - item.since >= FORGET_MS) forget(item.id);
    for (const { item, entry } of stuck()) {
      if (item.notified || now() - item.since < timing.overdueMs) continue;
      item.notified = true;
      const minutes = Math.round((now() - item.since) / 60_000);
      const who = entry.title || entry.agent || 'an agent';
      try {
        await call('notifications.show', { title: 'Open Artifacts', body: `Messages from an artifact page have waited ${minutes} min for ${who}.` });
      } catch (error) {
        log(`notifications.show: ${message(error)}`);
      }
    }
    await showStatus();
  }

  // ---- status bar and panel ----

  async function showStatus() {
    const list = stuck();
    const next = list.length ? `${list.length}` : '';
    if (next === statusShown) return;
    statusShown = next;
    try {
      await call(
        'statusBar.update',
        list.length
          ? { id: STATUS_ITEM, visible: true, text: list.length === 1 ? '1 message waiting' : `${list.length} messages waiting`, tooltip: 'Open Artifacts: messages from artifact pages are waiting for an agent', tone: 'warning' }
          : { id: STATUS_ITEM, visible: false },
      );
    } catch (error) {
      log(`statusBar.update: ${message(error)}`);
    }
  }

  function post(event, payload) {
    try {
      orca.panels.post(event, payload);
    } catch {
      // no panel open
    }
  }

  function waitingChanged() {
    post('oa.waiting', { waiting: pending.size });
    void showStatus();
  }

  function changed() {
    if (changedTimer) return;
    changedTimer = later(() => {
      changedTimer = null;
      post('oa.changed', {});
    }, timing.changedMs);
  }

  async function postStatus() {
    post('oa.status', await status());
  }

  async function status() {
    const state = await deps.readDaemon(home).catch(() => null);
    const connected = [...connections.values()].filter((slot) => slot.harness?.connected);
    return {
      daemon: state ? { url: state.url, version: state.version ?? null } : null,
      error: state ? null : daemonError,
      cli: !!deps.runCli,
      connected: connected.map((slot) => slot.name),
      // It cannot start the turns of agents in Orca: it needs an update.
      outdated: connected.some((slot) => !wakes(slot.harness)),
      sessions: entries.size,
      waiting: pending.size,
    };
  }

  /**
   * The workspace in front: its `workspace.list` row. One whose id Orca's list does not have, read again now and not
   * cut short, is on another computer: Orca lists this computer's workspaces only, and a paired Orca server's are not
   * among them (`workspace.readContext` gives the server's own id). Such a one comes back as `{ elsewhere: true }`, with
   * the name Orca shows. Only an older Orca, whose context gives no id, is matched by name and branch.
   */
  async function focusedWorkspace() {
    let context;
    try {
      context = await call('workspace.readContext', {});
    } catch {
      return null;
    }
    if (!context) return null;
    const id = typeof context.workspaceId === 'string' && context.workspaceId ? context.workspaceId : null;
    if (!id) return [...workspaces.values()].find((row) => row.name === context.displayName && (row.branch ?? '') === (context.branch ?? '')) ?? null;
    const known = workspaces.get(id);
    if (known) return known;
    // Made since the last read, or not on this computer: read the list again.
    let answer;
    try {
      answer = await call('workspace.list', {});
    } catch (error) {
      log(`workspace.list: ${message(error)}`);
      return null;
    }
    const rows = Array.isArray(answer?.workspaces) ? answer.workspaces : [];
    const row = rows.find((candidate) => candidate?.id === id);
    if (row) return row;
    // A list cut short says nothing about what it left out.
    if (answer?.truncated === true) return null;
    return { id, name: typeof context.displayName === 'string' && context.displayName ? context.displayName : null, path: null, elsewhere: true };
  }

  /**
   * The artifacts of a workspace (else of every workspace), newest first, for the panel. A workspace on another
   * computer (a paired Orca server, an SSH host, WSL) gets `remote` and no artifacts: its agents use the daemon there,
   * and this computer's would list its own.
   */
  async function list(input) {
    if (!workspaces.size) {
      try {
        await sync();
      } catch (error) {
        log(`sync: ${message(error)}`);
      }
    }
    const workspace = (input?.workspaceId && workspaces.get(input.workspaceId)) || (await focusedWorkspace());
    const state = await deps.readDaemon(home).catch(() => null);
    // Not in Orca's list of this computer's workspaces: on a paired Orca server, the one host Orca leaves out of it.
    const where = workspace?.elsewhere ? 'runtime' : workspaceHost(workspace);
    if (where && where !== 'local') return { daemon: !!state, workspace: { id: workspace.id, name: workspace.name, path: workspace.path }, remote: { kind: where }, artifacts: [] };
    if (!state) return { daemon: false, workspace: null, artifacts: [] };
    let artifacts = [];
    try {
      artifacts = (await deps.api(state, 'artifacts'))?.artifacts ?? [];
    } catch (error) {
      return { daemon: true, workspace: null, artifacts: [], error: message(error) };
    }
    const mine = artifacts.filter((artifact) => !artifact.trashedAt && (!workspace || under(artifact.root, workspace.path) || under(artifact.owner?.workspace, workspace.path)));
    mine.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return {
      daemon: true,
      workspace: workspace ? { id: workspace.id, name: workspace.name, path: workspace.path } : null,
      artifacts: mine.slice(0, 100).map((artifact) => {
        const owner = artifact.owner ?? null;
        const entry = owner?.session ? entries.get(keyOf(owner.harness, owner.session)) : null;
        const waiting = pending.has(artifact.id) ? 1 : 0;
        return {
          id: artifact.id,
          url: artifact.url,
          title: artifact.title,
          type: artifact.typeTitle || artifact.type,
          viewUrl: artifact.view_url,
          updatedAt: artifact.updatedAt,
          owner: owner ? { harness: owner.harnessTitle || owner.harness, status: owner.status ?? null, agent: entry?.title ?? null } : null,
          waiting,
          session: entry?.key ?? null,
          canNudge: !!(waiting && entry?.state === 'done' && wakes(connections.get(entry.harness)?.harness)),
        };
      }),
    };
  }

  /** Opens an artifact from the panel: in Orca's browser, or answers its address for the system browser. */
  async function openFromPanel(input) {
    const id = String(input?.id ?? '');
    const state = await deps.readDaemon(home).catch(() => null);
    if (!state || !id) return { opened: false, reason: state ? 'invalid' : 'no-daemon' };
    let artifact;
    try {
      artifact = await deps.api(state, 'artifact', undefined, { query: { id } });
    } catch (error) {
      return { opened: false, reason: message(error) };
    }
    const viewUrl = artifact?.view_url;
    if (typeof viewUrl !== 'string' || !/^https?:\/\//.test(viewUrl)) return { opened: false, reason: 'not-found' };
    if (input?.where === 'system' || !deps.runCli) return { opened: false, viewUrl, reason: deps.runCli ? 'system' : 'no-cli' };
    const owner = artifact.owner?.session ? entries.get(keyOf(artifact.owner.harness, artifact.owner.session)) : null;
    const workspace = owner?.workspace ?? (await focusedWorkspace())?.path ?? null;
    return { opened: await openTab(deps.runCli, { url: viewUrl, workspace }), viewUrl };
  }

  /**
   * Where an artifact opens from the library page: the workspace of the session that made it, else the one it was made
   * in (the closest folder above it, or above its session's), else the one the person was in. Null when that is none, or
   * one on another computer, whose browser is not this computer's.
   */
  async function placeOf(artifact) {
    const owner = artifact.owner?.session ? entries.get(keyOf(artifact.owner.harness, artifact.owner.session)) : null;
    if (owner) return { id: owner.workspaceId, path: owner.workspace };
    if (!workspaces.size) await sync();
    const around = [...workspaces.values()].filter((row) => isLocalWorkspace(row) && row.path);
    for (const folder of [artifact.owner?.workspace, artifact.root]) {
      const [closest] = around.filter((row) => under(folder, row.path)).sort((a, b) => b.path.length - a.path.length);
      if (closest) return closest;
    }
    const focused = await focusedWorkspace();
    return focused?.path && !focused.elsewhere && isLocalWorkspace(focused) ? focused : null;
  }

  /**
   * Opens an artifact from the library page, as the person's setting says: in Orca's browser, in its workspace
   * ({@link placeOf}), which takes the page's place; else it answers the address, for the page to open in the system
   * browser. `share`: with its Share panel open.
   */
  async function openFromLibrary(input) {
    const id = String(input?.id ?? '');
    const state = await deps.readDaemon(home).catch(() => null);
    if (!state || !id) return { opened: false, reason: state ? 'invalid' : 'no-daemon' };
    let artifact;
    try {
      artifact = await deps.api(state, 'artifact', undefined, { query: { id } });
    } catch (error) {
      return { opened: false, reason: message(error) };
    }
    if (typeof artifact?.view_url !== 'string' || !/^https?:\/\//.test(artifact.view_url)) return { opened: false, reason: 'not-found' };
    const address = new URL(artifact.view_url);
    if (input?.share) address.searchParams.set('panel', 'share');
    const viewUrl = address.href;
    if (!(await settings()).openInOrca) return { opened: false, viewUrl, reason: 'system' };
    if (!deps.runCli) return { opened: false, viewUrl, reason: 'no-cli' };
    const place = await placeOf(artifact);
    if (!place) return { opened: false, viewUrl, reason: 'no-workspace' };
    if (!(await openTab(deps.runCli, { url: viewUrl, workspace: place.path, exact: !!input?.share }))) return { opened: false, viewUrl, reason: 'not-opened' };
    try {
      // The tab is open behind the library page: showing its workspace closes the page.
      await call('workspace.open', { workspaceId: place.id });
    } catch (error) {
      log(`workspace.open ${place.id}: ${message(error)}`);
      return { opened: true, viewUrl, behind: true };
    }
    return { opened: true, viewUrl };
  }

  /** `host.open`: shows the page in Orca's browser, in the asking session's workspace. */
  async function open(name, request) {
    const values = await settings();
    if (!values.openInOrca || !deps.runCli) return false;
    const entry = request?.session ? entries.get(keyOf(name, request.session)) : null;
    const url = request?.viewUrl;
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return false;
    const shown = await openTab(deps.runCli, { url, workspace: entry?.workspace ?? null });
    log(`${shown ? 'opened' : 'could not open'} ${url} in Orca`);
    return shown;
  }

  /** The panel's "Ask the agent": the session it names (`oa.list`'s `session`). */
  async function nudge(input) {
    const entry = entries.get(String(input?.session ?? ''));
    return entry ? ask(entry) : { ok: false, reason: 'unknown' };
  }

  /** The command: every idle agent a message waits for. */
  async function nudgeWaiting() {
    const waitingFor = new Set([...pending.values()].map((item) => item.key));
    const answers = await Promise.all([...waitingFor].flatMap((key) => (entries.has(key) ? [ask(entries.get(key))] : [])));
    return { asked: answers.filter((answer) => answer.ok).length };
  }

  async function start() {
    try {
      await deps.ensureDaemon(home ? { home } : {});
    } catch (error) {
      daemonError = message(error);
      return status();
    }
    daemonError = null;
    library.forget();
    await sync();
    return status();
  }

  // ---- life ----

  const disposers = [];
  let syncTimer = null;
  let tickTimer = null;
  let settingsTimer = null;

  /** The person changed a setting (several may come at once): every session is read again, and the daemon told. */
  function settingsChanged() {
    if (settingsTimer) return;
    settingsTimer = later(() => {
      settingsTimer = null;
      void sync();
    }, timing.refreshMs);
  }

  return {
    /** Registers everything and starts the first sync; returns at once. */
    activate() {
      const on = (event, handler) => {
        try {
          disposers.push(orca.events.on(event, handler));
        } catch (error) {
          log(`events.on ${event}: ${message(error)}`);
        }
      };
      on('agent.status.changed', onAgentStatus);
      on('workspace.created', (event) => refreshSoon(event?.workspaceListId, event?.workspaceId));
      on('workspace.removed', onWorkspaceRemoved);
      disposers.push(orca.commands.register('nudgeWaiting', () => nudgeWaiting()));
      // An Orca without it: the next read of the list (`syncMs`) or message finds the change.
      disposers.push(orca.settings?.onDidChange?.(() => settingsChanged()));
      orca.panels.handle('oa.status', () => status());
      orca.panels.handle('oa.list', (input) => list(input));
      orca.panels.handle('oa.open', (input) => openFromPanel(input));
      orca.panels.handle('oa.nudge', (input) => nudge(input));
      orca.panels.handle('oa.start', () => start());
      orca.panels.handle(ASK.show, (input) => openFromLibrary(input));
      orca.panels.handle(ASK.call, (input) => library.call(input));
      orca.panels.handle(ASK.wait, (input) => library.wait(input));
      orca.panels.handle(ASK.part, (input) => library.part(input));
      orca.panels.handle(ASK.upload, (input) => library.upload(input));
      orca.panels.handle(ASK.pictures, (input) => library.pictures(input));
      orca.panels.handle(ASK.events, (input, context) => library.events(input, context?.signal));
      syncTimer = timers.setInterval(() => void sync(), timing.syncMs);
      tickTimer = timers.setInterval(() => void tick(), timing.tickMs);
      void showStatus();
      void sync();
    },
    async deactivate() {
      stopped = true;
      library.close();
      for (const disposer of disposers) disposer?.dispose?.();
      timers.clearInterval(syncTimer);
      timers.clearInterval(tickTimer);
      for (const timer of owned) timers.clearTimeout(timer);
      owned.clear();
      for (const slot of connections.values()) slot.harness?.close();
      connections.clear();
    },
    /** For tests. */
    sync,
    tick,
    entries: () => entries,
    pending: () => pending,
    connections: () => connections,
  };
}
