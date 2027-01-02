/**
 * Mounts the library page in Orca's frame: the page the daemon's home page shows (packages/shell/src/home/library), on
 * the daemon's Library API through the plugin's worker, in Orca's colours and language. An artifact opens in Orca's
 * browser, in its workspace. Before the page there is a daemon to start, and it may stop later: both are said here.
 */
import {
  ArtifactsPage,
  createPageStore,
  EMPTY_SESSIONS,
  EnvProvider,
  injectStyles,
  PAGE_CSS,
  StoreProvider,
  UPDATE_CSS,
  type PageEnv,
  type PageHost,
  type Translate,
} from '@openartifactsai/library-page';
import { useMemo, useRef, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import {
  adoptRuntimeStatus,
  checkForRuntimeUpdate,
  closeRuntimeUpdate,
  laterRuntimeUpdate,
  loadRuntimeStatus,
  reopenRuntimeUpdate,
  restartRuntime,
  setRuntimePolicy,
  startRuntimeUpdate,
  useRuntimeUpdate,
} from '../../../packages/shell/src/home/components/RuntimeUpdate.tsx';
import { browserAddress, daemonApi, daemonChangelog, daemonSettings, libraryHost, runtimeUpdates, syncFolderHash, syncSettingsHash } from '../../../packages/shell/src/home/library/page.ts';
import { libraryText, locale, t as homeWords, type MessageKey } from '../../../packages/shell/src/lib/i18n.ts';
import { browserPlatform } from '../../../packages/shell/src/shell/export-place.ts';
import { ASK, type DaemonStatus, type ShowAnswer } from '../src/wire.ts';
import type { Bridge } from './bridge.ts';
import { copyText, openOutside } from './browser.ts';
import type { OrcaFrame } from './orca.ts';
import { ORCA_CSS } from './theme.ts';
import { orcaWords, type OrcaWord } from './words.ts';

const t: Translate = (key, params) => libraryText(locale, key, params);
const say = (key: OrcaWord, params?: Record<string, string>) => orcaWords(locale, key, params);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How long Open Artifacts is looked for again before the page says that it stopped: an update restarts it. */
const GONE_TRIES = 8;
const GONE_EVERY_MS = 1_500;
/** Starting it may download the runtime first. */
const START_MS = 120_000;

/** What is on screen: the library, or why it is not. */
type Showing = { view: 'library' } | { view: 'starting' } | { view: 'failed'; error: string } | { view: 'stopped' };

export interface MountOptions {
  orca: OrcaFrame;
  bridge: Bridge;
  /** What the worker said of the daemon as the page loaded. */
  status: DaemonStatus;
}

/** Mounts the page; answers what to call when a request found no daemon. */
export function mount({ orca, bridge, status }: MountOptions): () => void {
  document.documentElement.lang = locale;
  injectStyles('open-artifacts-orca/page.css', ORCA_CSS + PAGE_CSS + UPDATE_CSS);

  // ---- the daemon ----

  let daemon = status.daemon;
  let showing: Showing = daemon ? { view: 'library' } : { view: 'starting' };
  const watchers = new Set<() => void>();
  const show = (next: Showing) => {
    showing = next;
    for (const watcher of watchers) watcher();
  };
  const ready = (found: NonNullable<DaemonStatus['daemon']>) => {
    daemon = found;
    show({ view: 'library' });
    void store.getState().reload();
    void loadRuntimeStatus({ forceCheck: true });
  };

  async function start(): Promise<void> {
    show({ view: 'starting' });
    try {
      const answer = await bridge.ask<DaemonStatus>(ASK.start, {}, { timeoutMs: START_MS });
      if (answer.daemon) ready(answer.daemon);
      else show({ view: 'failed', error: answer.error ?? say('noReason') });
    } catch (error) {
      show({ view: 'failed', error: errorText(error) });
    }
  }

  let looking = false;
  /** A request found no daemon: it may be on its way back (an update), or the person stopped it. */
  async function down(): Promise<void> {
    if (looking || showing.view !== 'library') return;
    looking = true;
    try {
      for (let tries = 0; tries < GONE_TRIES; tries++) {
        const answer = await bridge.ask<DaemonStatus>(ASK.status, {}).catch(() => null);
        if (answer?.daemon) {
          daemon = answer.daemon;
          return;
        }
        await new Promise((done) => setTimeout(done, GONE_EVERY_MS));
      }
      show({ view: 'stopped' });
    } finally {
      looking = false;
    }
  }

  // ---- the page ----

  let storage: Storage | null = null;
  try {
    storage = localStorage;
  } catch {
    // Storage blocked: the layout choice lasts the visit.
  }

  const api = { ...daemonApi(undefined, () => null, { EventSource: bridge.Events, shared: null }), picture: bridge.picture };
  const daemonRoutes = daemonSettings(undefined, adoptRuntimeStatus);
  const settings: NonNullable<PageEnv['settings']> = {
    call: daemonRoutes.call,
    imageUrl: (route) => bridge.picture(`/api/open-artifacts.${route}`),
  };

  /** Opens an artifact (`/a/<id>`, `?panel=share`) as the worker does it, or in the system browser. */
  async function open(address: string): Promise<void> {
    const url = new URL(address, 'http://page.invalid');
    const id = /^\/a\/([^/]+)/.exec(url.pathname)?.[1];
    if (!id) return;
    const answer = await bridge.ask<ShowAnswer>(ASK.show, { id: decodeURIComponent(id), share: url.searchParams.get('panel') === 'share' });
    if (answer.opened) {
      if (answer.behind) store.getState().showToast(say('behind'));
    } else if (answer.viewUrl) await openOutside(orca, answer.viewUrl);
    else throw new Error(answer.reason ?? 'unknown');
  }

  let opening: Promise<void> | null = null;
  const shared = libraryHost({
    app: () => null,
    toApp: () => {},
    navigate: (url) => {
      opening = open(url).catch((error: unknown) => store.getState().showToast(say('notOpened', { error: errorText(error) }), 'error'));
    },
    failed: (message) => store.getState().showToast(message, 'error'),
    said: (message) => store.getState().showToast(message),
    words: homeWords,
    platform: () => browserPlatform(navigator.userAgent),
    copy: copyText,
    visible: () => document.visibilityState === 'visible',
    storage,
    untitled: (type) => homeWords('untitledArtifact', { type: type.replace(/\s*[(（].*[)）]\s*$/, '') || type }),
    typeOf: (id) => store.getState().artifacts.find((a) => a.id === id)?.typeTitle ?? '',
  });
  const host: PageHost = {
    ...shared,
    async show(...args) {
      const shown = await shared.show(...args);
      // The card stays busy until Orca has the page: this one stays on screen meanwhile.
      await opening;
      return shown;
    },
    // A folder's place is the daemon's own home page: the daemon may come back at another address.
    folderLink: (id) => `${daemon?.url.replace(/\/$/, '') ?? ''}/#folder/${id}`,
  };
  const store = createPageStore({ api, t, host });

  const updates = runtimeUpdates({
    get: () => useRuntimeUpdate.getState(),
    subscribe: (listener) => useRuntimeUpdate.subscribe(listener),
    start: () => void startRuntimeUpdate(),
    later: laterRuntimeUpdate,
    close: closeRuntimeUpdate,
    reopen: reopenRuntimeUpdate,
    check: () => checkForRuntimeUpdate({ explicit: true }),
    setPolicy: setRuntimePolicy,
    restart: restartRuntime,
    words: (key, params) => homeWords(key as MessageKey, params),
  });

  // ---- the look ----

  const readTheme = (): 'light' | 'dark' => (document.documentElement.classList.contains('dark') ? 'dark' : 'light');
  const watchTheme = (listener: () => void) => {
    const watching = orca.on('theme', listener);
    return () => watching.dispose();
  };
  const watchShowing = (listener: () => void) => {
    watchers.add(listener);
    return () => void watchers.delete(listener);
  };

  function Page() {
    const theme = useSyncExternalStore(watchTheme, readTheme);
    const now = useSyncExternalStore(watchShowing, () => showing);
    const running = useRuntimeUpdate((s) => s.status?.running ?? null);
    // Another version runs: its release notes are read again.
    const lastRunning = useRef<string | null>(null);
    const generation = useRef(0);
    if (running !== null && lastRunning.current !== running) {
      if (lastRunning.current !== null) generation.current += 1;
      lastRunning.current = running;
    }
    const env = useMemo<PageEnv>(() => ({ t, api, sessions: EMPTY_SESSIONS, updates, changelog: daemonChangelog(), settings }), [generation.current]);
    document.documentElement.dataset.theme = theme;
    if (now.view !== 'library') return <NotRunning now={now} start={() => void start()} />;
    return (
      <EnvProvider env={env}>
        <StoreProvider store={store}>
          <ArtifactsPage canCreate theme={theme} createSession={false} gallery />
        </StoreProvider>
      </EnvProvider>
    );
  }

  syncSettingsHash(store, browserAddress(window));
  syncFolderHash(store, browserAddress(window));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && showing.view === 'library') void loadRuntimeStatus();
  });
  createRoot(document.getElementById('root')!).render(<Page />);
  if (daemon) void loadRuntimeStatus({ forceCheck: true });
  else void start();
  return () => void down();
}

function NotRunning({ now, start }: { now: Exclude<Showing, { view: 'library' }>; start(): void }) {
  if (now.view === 'starting') {
    return (
      <div className="oa-orca-state" role="status" data-testid="orca-starting">
        <span className="oa-orca-spin" aria-hidden="true" />
        <h1>{say('starting')}</h1>
        <p>{say('startingNote')}</p>
      </div>
    );
  }
  const failed = now.view === 'failed';
  return (
    <div className="oa-orca-state" role="alert" data-testid={failed ? 'orca-failed' : 'orca-stopped'}>
      <h1>{say(failed ? 'notStarted' : 'stopped')}</h1>
      <p>{failed ? now.error : say('stoppedNote')}</p>
      <button type="button" className="oa-btn" data-primary="true" data-testid="orca-start" onClick={start}>
        {say(failed ? 'retry' : 'start')}
      </button>
    </div>
  );
}
