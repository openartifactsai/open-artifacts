/**
 * Starts Open Artifacts' library page in Orca's main window (`contributes.panels`, `placement: "page"`): the page the
 * daemon's home page, Open Artifacts Desktop and the DSH plugin show (`@openartifactsai/library-page`).
 *
 * In Orca's desktop app only. A browser client of Orca shows a plugin's page without its scripts, and there the plugin
 * runs on the server: this computer's library, and the keys its settings take, are not that page's to handle. So it
 * starts only where Orca gives the page the desktop app's own calls; otherwise the note in index.html stays.
 */
import { SAID_LANGUAGE_KEY } from '../../../packages/shell/src/lib/language.ts';
import { ASK, type DaemonStatus } from '../src/wire.ts';
import { adaptBrowser } from './browser.ts';
import { createBridge } from './bridge.ts';

const { orca } = window;
if (orca?.host.has('shell.openExternal') && orca.shell) {
  let down = () => {};
  const bridge = createBridge({
    request: (name, input, options) => orca.plugin.request(name, input, options),
    onDown: () => down(),
  });
  adaptBrowser(orca, bridge);
  // Orca has said its language by the time it answers; the page's modules read it as they load.
  const status = await bridge.ask<DaemonStatus>(ASK.status, {}).catch((): DaemonStatus => ({ daemon: null, error: null }));
  try {
    sessionStorage.setItem(SAID_LANGUAGE_KEY, orca.locale);
  } catch {
    // No storage: the page speaks the system's language.
  }
  const { mount } = await import('./main.tsx');
  down = mount({ orca, bridge, status });
}
