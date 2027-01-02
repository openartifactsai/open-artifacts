/** Places a popup of the `layer` slot under a position in the text (above it when there is no room below). */
import { keyboardRoom, watchVisibleRoom } from '@openartifactsai/runtime';
import { type RefObject, useEffect, useLayoutEffect } from 'react';
import type { EditorView } from 'prosemirror-view';

const GAP = 6;
const EDGE = 4;
/** Over a keyboard with room for it on neither side of the line, a popup is made shorter, to this at the least. */
const LEAST_HEIGHT = 96;

interface Box {
  left: number;
  top: number;
  bottom: number;
}

function anchorBox(view: EditorView, pos: number, onNode: boolean): Box | null {
  try {
    if (onNode) {
      const dom = view.nodeDOM(pos);
      if (dom instanceof HTMLElement) return dom.getBoundingClientRect();
    }
    return view.coordsAtPos(Math.min(pos, view.state.doc.content.size));
  } catch {
    return null;
  }
}

function place(view: EditorView, pos: number, el: HTMLElement, onNode: boolean): void {
  const page = view.dom.closest('.doc-page');
  const box = anchorBox(view, pos, onNode);
  if (!page || !box) return;
  const pageBox = page.getBoundingClientRect();
  const scroller = view.dom.closest('[data-doc-scroll]')?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
  const shown = keyboardRoom();
  const highest = Math.max(scroller.top, shown?.top ?? -Infinity) + EDGE;
  const lowest = Math.min(scroller.bottom, shown?.bottom ?? Infinity) - EDGE;
  const below = box.bottom + GAP;
  const over = box.top - GAP - highest;
  const under = lowest - below;
  el.style.removeProperty('max-height');
  el.style.removeProperty('overflow-y');
  let height = el.offsetHeight;
  if (shown !== null && height > Math.max(over, under)) {
    height = Math.max(LEAST_HEIGHT, Math.floor(Math.max(over, under)));
    el.style.maxHeight = `${height}px`;
    el.style.overflowY = 'auto';
  }
  const width = el.offsetWidth;
  const fits = height <= under || height <= over;
  const top = height <= under || (!fits && (shown === null || under >= over)) ? below : box.top - GAP - height;
  const left = Math.max(EDGE, Math.min(box.left - pageBox.left, pageBox.width - width - EDGE));
  el.style.left = `${left}px`;
  el.style.top = `${top - pageBox.top}px`;
  el.style.visibility = 'visible';
}

/** Keeps `ref`'s element at `pos` (under the node there, with `onNode`) on every render, window resize and change of the keyboard. */
export function usePlaceAt(view: EditorView, pos: number, ref: RefObject<HTMLElement | null>, onNode = false): void {
  useLayoutEffect(() => {
    if (ref.current) place(view, pos, ref.current, onNode);
  });
  useEffect(() => {
    const again = () => {
      if (ref.current) place(view, pos, ref.current, onNode);
    };
    const watching = new AbortController();
    watchVisibleRoom(again, watching.signal);
    return () => watching.abort();
  }, [view, pos, ref, onNode]);
}

/** Class of a popup the hook places: drawn once it is placed. */
export const PLACED = 'invisible absolute z-40';
