/**
 * The toolbar docked at the foot of the page, on a touch screen too small for it to float: a strip across the page on top
 * of the keyboard, where the system's own menu for the selected words is not. The words are kept clear of it.
 */
import { visibleRoom } from '@openartifactsai/runtime';
import type { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useKeyboard } from '../app/keyboard.ts';
import { scrollClear } from './placement.ts';
import { useSelbarSignals } from './watch.ts';

/** Where the strip is in the window: across the page, `bottom` px from the foot (the keyboard's height). */
export interface Dock {
  left: number;
  width: number;
  bottom: number;
}

/** A selection being drawn with its handles is not scrolled under the finger: only once it has held still this long. */
const SETTLED_MS = 150;

const scrollerOf = (view: EditorView): HTMLElement | null => view.dom.closest<HTMLElement>('[data-doc-scroll]');

/** The strip's place while `on`, through the keyboard opening and closing. Null when the toolbar floats, or does not fit over the keyboard. */
export function useDock(view: EditorView, state: EditorState, strip: RefObject<HTMLElement | null>, on: boolean): Dock | null {
  const [across, setAcross] = useState<Pick<Dock, 'left' | 'width'> | null>(null);
  const { cover, tight } = useKeyboard();

  useLayoutEffect(() => {
    const scroller = scrollerOf(view);
    if (!on || !scroller) {
      setAcross(null);
      return undefined;
    }
    const measure = () => {
      const { left, width } = scroller.getBoundingClientRect();
      setAcross(now => (now?.left === left && now.width === width ? now : { left, width }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [view, on]);

  const bottom = across && !tight ? cover : undefined;
  useLayoutEffect(() => {
    useSelbarSignals.setState({ docked: bottom === undefined ? 0 : bottom + (strip.current?.offsetHeight ?? 0) });
  }, [bottom, strip]);
  useEffect(() => () => useSelbarSignals.setState({ docked: 0 }), []);

  // Only when the selection or the strip moves: an edit, the person's or someone else's, does not scroll the page.
  const { from, to, head } = state.selection;
  const doc = useRef(state.doc);
  useEffect(() => {
    const edited = doc.current !== state.doc;
    doc.current = state.doc;
    if (bottom === undefined || edited) return undefined;
    const timer = setTimeout(() => {
      const scroller = scrollerOf(view);
      const top = strip.current?.getBoundingClientRect().top;
      if (!scroller || top === undefined || view.isDestroyed || head > view.state.doc.content.size) return;
      const page = scroller.getBoundingClientRect();
      const line = view.coordsAtPos(head, head === from ? 1 : -1);
      const by = scrollClear(line, top, { top: Math.max(page.top, visibleRoom().top), bottom: page.bottom });
      if (by) scroller.scrollBy({ top: by });
    }, SETTLED_MS);
    return () => clearTimeout(timer);
  }, [view, strip, state.doc, bottom, from, to, head]);

  return across && bottom !== undefined ? { ...across, bottom } : null;
}
