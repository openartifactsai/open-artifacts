/**
 * The line being written keeps clear of the toolbar at the foot where that lies over the last lines there are to see:
 * in a pane only as tall as another artifact's page made it (one that asked for the writing tools), and on top of an
 * on-screen keyboard.
 */
import type { EditorView } from 'prosemirror-view';
import { inCard } from '../app/embedded.ts';
import { useHost } from '../app/host.ts';
import { footLift, readKeyboard } from '../app/keyboard.ts';

/** Room kept between the line being written and the toolbar. */
export const CARET_GAP = 12;

/** How far the text scrolls up for a caret whose foot is at `caretBottom` to clear a toolbar that starts at `footTop`; 0 when it is clear. */
export function scrollToClear(caretBottom: number, footTop: number, gap = CARET_GAP): number {
  return Math.max(0, Math.ceil(caretBottom - (footTop - gap)));
}

/**
 * The editor's `handleScrollToSelection`: scrolls the caret clear of the toolbar at the foot and says so, or leaves
 * the scrolling to the editor (anywhere but a writing embed or over a keyboard, and whenever the caret is clear already).
 */
export function keepCaretClear(view: EditorView): boolean {
  if (!(inCard && useHost.getState().writing) && !footLift(readKeyboard())) return false;
  const foot = document.querySelector('[data-doc-foot]');
  const scroller = view.dom.closest<HTMLElement>('[data-doc-scroll]');
  if (!foot || !scroller) return false;
  let caretBottom: number;
  try {
    caretBottom = view.coordsAtPos(view.state.selection.head).bottom;
  } catch {
    return false;
  }
  const by = scrollToClear(caretBottom, foot.getBoundingClientRect().top);
  if (!by) return false;
  scroller.scrollTop += by;
  return true;
}
