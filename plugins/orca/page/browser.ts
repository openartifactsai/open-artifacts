/**
 * What the shared library page expects of a browser and an Orca plugin's frame does not do, done with Orca's own means:
 * `fetch` and events of the daemon's (bridge.ts), links and windows in the system browser, files saved with Orca's save
 * dialog, and the clipboard. Put in place before the page's modules load (boot.ts).
 */
import type { Bridge } from './bridge.ts';
import type { OrcaFrame } from './orca.ts';

const outside = (url: string) => /^(?:https?|mailto):/i.test(url);

/** Copies text. The frame has no clipboard of its own to write to; a copy command counts shortly after a click. */
export async function copyText(text: string): Promise<void> {
  const area = document.createElement('textarea');
  area.value = text;
  area.style.cssText = 'position:fixed;opacity:0';
  // Inside an open dialog, which may keep the focus to itself.
  const at = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  (at?.closest('[role=dialog],dialog') ?? document.body).append(area);
  area.select();
  const done = document.execCommand('copy');
  area.remove();
  at?.focus({ preventScroll: true });
  if (!done) throw new Error('the clipboard refused it');
}

/** Opens an address in the system browser: Orca asks the person first for a host it does not know. */
export async function openOutside(orca: OrcaFrame, url: string): Promise<boolean> {
  if (!orca.shell || !outside(url)) return false;
  return (await orca.shell.openExternal(url)).opened;
}

export function adaptBrowser(orca: OrcaFrame, bridge: Bridge): void {
  const ownFetch = window.fetch.bind(window);
  window.fetch = (input, init) => bridge.fetchRoute(input, init) ?? ownFetch(input, init);
  window.open = (url) => {
    if (url) void openOutside(orca, String(url)).catch(() => false);
    return null;
  };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copyText } });
  document.addEventListener(
    'click',
    (event) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link) return;
      if (link.hasAttribute('download')) {
        event.preventDefault();
        void save(orca, link).catch((error: unknown) => console.error(error));
      } else if (outside(link.href)) {
        event.preventDefault();
        void openOutside(orca, link.href).catch((error: unknown) => console.error(error));
      }
    },
    // Before the page's own handlers, which may take the link away.
    true,
  );
}

/** Saves what a download link points at (`blob:`) with Orca's save dialog. */
async function save(orca: OrcaFrame, link: HTMLAnchorElement): Promise<void> {
  const name = link.download || 'download';
  const blob = await (await fetch(link.href)).blob();
  await orca.files?.saveAs({ suggestedName: name, mimeType: blob.type || 'application/octet-stream', data: await blob.arrayBuffer() });
}
