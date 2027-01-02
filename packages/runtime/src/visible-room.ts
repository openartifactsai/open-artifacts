/**
 * The part of a window that shows while an on-screen keyboard is open. A phone's keyboard does not make a window smaller,
 * only the visual viewport of the outermost one: a page in its frame has a full-height viewport of its own while the
 * keyboard covers its lower half. Where the windows around are of the same origin, they are read. They are not where the
 * page has an origin of its own (on a site, or over remote access): the Shell says there what is covered (`page_cover`).
 */
import type { PageCover } from '@openartifactsai/protocol';

/** Where the part that shows starts and ends, px from the top of the window. */
export interface VisibleRoom {
  top: number;
  bottom: number;
}

const NOTHING: PageCover = { top: 0, bottom: 0 };
/** What the Shell said last is covered of this window. */
let told = NOTHING;
const listeners = new Set<() => void>();

const pixels = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0);

/** Takes the Shell's word on what is covered of this window (`connectShell` has checked who says it). */
export function takePageCover(said: Record<string, unknown>): void {
  told = { top: pixels(said.top), bottom: pixels(said.bottom) };
  for (const listener of [...listeners]) listener();
}

/** The window and the windows it is framed in, innermost first, as far as they are of the same origin. */
function* windowsAround(view: Window): Generator<{ window: Window; frame: Element | null }> {
  let at = view;
  for (;;) {
    let frame: Element | null = null;
    let outer: Window = at;
    try {
      frame = at.frameElement;
      outer = at.parent;
    } catch {
      // Around a window of another origin nothing can be read.
    }
    yield { window: at, frame };
    if (!frame || outer === at) return;
    at = outer;
  }
}

/** What shows of a window. A pinch zoom moves the visual viewport too, and leaves the room as it is. */
export function visibleRoom(view: Window = window): VisibleRoom {
  let { top } = told;
  let bottom = view.innerHeight - told.bottom;
  let offset = 0;
  for (const { window: at, frame } of windowsAround(view)) {
    const viewport = at.visualViewport;
    if (viewport && viewport.scale === 1) {
      // Not `offsetTop`: Safari moves the page up for the field being typed in by scrolling it, and counts that there too.
      const start = viewport.pageTop - at.scrollY - offset;
      top = Math.max(top, start);
      bottom = Math.min(bottom, start + viewport.height);
    }
    if (frame) offset += frame.getBoundingClientRect().top;
  }
  return { top: Math.round(top), bottom: Math.round(Math.max(0, bottom)) };
}

/** A viewport this much shorter than its window has a keyboard under it, px. A scroll bar at the foot takes less. */
const KEYBOARD_LEAST = 30;

/**
 * How tall a window is under any keyboard. Safari takes the way it has moved the page up off `innerHeight`, down to
 * hardly more than what shows, and leaves the height of the page's own window as it was.
 */
function fullHeight({ innerHeight, document }: Window): number {
  // A page in quirks mode tells how long it is there.
  return document.compatMode === 'CSS1Compat' ? Math.max(innerHeight, document.documentElement.clientHeight) : innerHeight;
}

/** Whether an on-screen keyboard is open over one of the windows around, as far as they can be read. */
function keyboardUp(view: Window): boolean {
  for (const { window: at } of windowsAround(view)) {
    const viewport = at.visualViewport;
    if (viewport && viewport.scale === 1 && fullHeight(at) - viewport.height > KEYBOARD_LEAST) return true;
  }
  return false;
}

/**
 * What an on-screen keyboard leaves of a window, or null without one: then a page scrolled partly out of sight in the
 * page around it counts as shown.
 */
export function keyboardRoom(view: Window = window): VisibleRoom | null {
  return told.top > 0 || told.bottom > 0 || keyboardUp(view) ? visibleRoom(view) : null;
}

/**
 * How much of the top and the foot of a frame in `view` an on-screen keyboard keeps out of sight, px. Without one it is
 * nothing, also for a frame that is scrolled partly out of sight: nobody hears when it is scrolled back.
 */
export function frameCover(frame: Element, view: Window = window): PageCover {
  if (!keyboardUp(view)) return NOTHING;
  const room = visibleRoom(view);
  const box = frame.getBoundingClientRect();
  return { top: Math.max(0, Math.round(room.top - box.top)), bottom: Math.max(0, Math.round(box.bottom - room.bottom)) };
}

/** Calls `changed` when the room may have changed, until `signal` aborts. */
export function watchVisibleRoom(changed: () => void, signal: AbortSignal, view: Window = window): void {
  for (const { window: at } of windowsAround(view)) {
    at.visualViewport?.addEventListener('resize', changed, { signal });
    at.visualViewport?.addEventListener('scroll', changed, { signal });
  }
  view.addEventListener('resize', changed, { signal });
  if (signal.aborted) return;
  listeners.add(changed);
  signal.addEventListener('abort', () => listeners.delete(changed), { once: true });
}
