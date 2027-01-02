/**
 * Tells the page how much of its frame an on-screen keyboard covers (`page_cover`): a keyboard makes only the outermost
 * window's visual viewport shorter, which a page with an origin of its own cannot read. Said when it changes, and again
 * to each document of the page that loads under a keyboard.
 */
import type { PageCover, ShellToPage } from '@openartifactsai/protocol';
import { frameCover, watchVisibleRoom } from '@openartifactsai/runtime';

export interface PageCoverEnds {
  /** The page's frame, while mounted. */
  frame(): Element | null;
  toPage(message: Extract<ShellToPage, { openArtifacts: 'page_cover' }>): void;
}

export interface PageCoverWatch {
  /** Watches the window from now on; returns what stops it. */
  start(): () => void;
  /** The page frame loaded a document, or its editor connected. */
  pageLoaded(): void;
}

const NOTHING: PageCover = { top: 0, bottom: 0 };

export function createPageCover({ frame, toPage }: PageCoverEnds, view?: Window): PageCoverWatch {
  /** What the page's document knows: until it is told, that all of it shows. */
  let told = NOTHING;
  const tell = (): void => {
    const element = frame();
    if (!element) return;
    const cover = frameCover(element, view);
    if (cover.top === told.top && cover.bottom === told.bottom) return;
    told = cover;
    toPage({ openArtifacts: 'page_cover', ...cover });
  };
  return {
    start() {
      const controller = new AbortController();
      watchVisibleRoom(tell, controller.signal, view);
      return () => controller.abort();
    },
    pageLoaded() {
      told = NOTHING;
      tell();
    },
  };
}
