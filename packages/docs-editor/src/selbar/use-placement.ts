/** Keeps a floating element of the page's layer beside a range of the text, through scrolling and resizing. */
import { visibleRoom, watchVisibleRoom } from '@openartifactsai/runtime';
import type { EditorView } from 'prosemirror-view';
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { drawnBox } from '../code/code-view.ts';
import { type BarStand, type Box, type Placement, SYSTEM_MENU_ROOM, intersect, placeBeside, standsStill } from './placement.ts';
import type { TextRange } from './watch.ts';

/** The range's box on screen: one line's span, or the text's full width when it wraps. */
export function rangeBox(view: EditorView, range: TextRange): Box | null {
  const drawn = drawnBox(view, range);
  if (drawn) return drawn;
  try {
    const start = view.coordsAtPos(range.from, 1);
    const end = view.coordsAtPos(range.to, -1);
    if (Math.abs(start.top - end.top) < 3 || range.from === range.to)
      return { left: Math.min(start.left, end.left), right: Math.max(start.right, end.right), top: Math.min(start.top, end.top), bottom: Math.max(start.bottom, end.bottom) };
    const text = view.dom.getBoundingClientRect();
    return { left: text.left, right: text.right, top: start.top, bottom: end.bottom };
  } catch {
    return null;
  }
}

interface LayerPlacement extends Placement {
  maxWidth: number;
}

/** The cards over the top of the page. A phone's mode is at its foot instead. */
const topCards = (page: Document): Box[] =>
  [...page.querySelectorAll('[data-doc-page-card="tabs"], [data-doc-page-card="view"]')].map(card => card.getBoundingClientRect());

const sameSpot = (a: LayerPlacement | null, b: LayerPlacement | null) =>
  a === b || (!!a && !!b && Math.round(a.left) === Math.round(b.left) && Math.round(a.top) === Math.round(b.top) && a.below === b.below && a.maxWidth === b.maxWidth);

/**
 * Where `element` goes in `.doc-page` (its offset parent) to sit over the range, or below it when there's no room in
 * the visible part of the scroll area; null while it can't be placed (the range is out of sight). A toolbar on a touch
 * screen leaves room for the system's own menu between it and the range. A toolbar stands still while its selection
 * grows (`standsStill`).
 */
export function useLayerPlacement(
  view: EditorView | null,
  range: TextRange | null,
  element: RefObject<HTMLElement | null>,
  key: unknown,
  kind: 'toolbar' | 'touch-toolbar' | 'link' = 'link',
): LayerPlacement | null {
  const [placement, setPlacement] = useState<LayerPlacement | null>(null);
  /** Where the toolbar stands, from the first frame it is drawn in. */
  const stand = useRef<BarStand | null>(null);
  const standFrame = useRef(0);
  const from = range?.from ?? -1;
  const to = range?.to ?? -1;

  const measure = useCallback(() => {
    const node = element.current;
    const page = view?.dom.closest('.doc-page');
    const scroller = view?.dom.closest('[data-doc-scroll]');
    if (!view || from < 0 || !node || !page || !scroller) {
      setPlacement(null);
      return;
    }
    const target = rangeBox(view, { from, to });
    if (!target) {
      setPlacement(null);
      return;
    }
    const pageBox = page.getBoundingClientRect();
    const viewport: Box = { left: 0, right: window.innerWidth, ...visibleRoom() };
    // The toolbar can extend into the margins, up to the tab and comment panels.
    const scrollBox = scroller.getBoundingClientRect();
    const left = scrollBox.left + scroller.clientLeft;
    const bounds = intersect({ left, right: left + scroller.clientWidth, top: scrollBox.top, bottom: scrollBox.bottom }, viewport, 8);
    const maxWidth = Math.max(0, bounds.right - bounds.left);
    if (kind === 'link') {
      const across = intersect(pageBox, viewport, 8);
      bounds.left = across.left;
      bounds.right = across.right;
    }
    const size = { width: node.offsetWidth, height: node.offsetHeight };
    // In the page's own coordinates, which scrolling leaves alone.
    const over: Box = { left: target.left - pageBox.left, right: target.right - pageBox.left, top: target.top - pageBox.top, bottom: target.bottom - pageBox.top };
    const room = [bounds.left - pageBox.left, bounds.right - pageBox.left] as const;
    const kept = stand.current && standsStill(stand.current, over, size.width, room) ? stand.current.left : undefined;
    const placed =
      kind === 'link'
        ? placeBeside(target, size, bounds)
        : placeBeside(target, size, bounds, 10, topCards(node.ownerDocument), kind === 'touch-toolbar' ? SYSTEM_MENU_ROOM : 0, kept === undefined ? undefined : kept + pageBox.left);
    cancelAnimationFrame(standFrame.current);
    if (kind !== 'link' && placed && kept === undefined && size.width > 0) {
      const now: BarStand = { target: over, left: placed.left - pageBox.left, width: size.width, room };
      standFrame.current = requestAnimationFrame(() => {
        stand.current = now;
      });
    }
    const next = placed ? { left: placed.left - pageBox.left, top: placed.top - pageBox.top, below: placed.below, maxWidth } : null;
    setPlacement(before => (sameSpot(before, next) ? before : next));
  }, [view, from, to, element, kind]);

  useLayoutEffect(measure, [measure, key]);

  useEffect(() => {
    const scroller = view?.dom.closest('[data-doc-scroll]');
    if (!scroller) return undefined;
    let frame = 0;
    const later = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          measure();
        });
    };
    scroller.addEventListener('scroll', later, { passive: true });
    const controller = new AbortController();
    watchVisibleRoom(later, controller.signal);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(later);
    if (element.current) observer?.observe(element.current);
    observer?.observe(scroller);
    if (view) observer?.observe(view.dom);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', later);
      controller.abort();
      observer?.disconnect();
    };
  }, [view, measure, element]);

  return placement;
}
