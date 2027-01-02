/**
 * Android draws its own toolbar over selected words. While words are selected
 * in an artboard, the selection bar moves out of its way, and opening one of
 * the bar's menus drops the selection for a moment so the toolbar closes.
 */

import { keyboardRoom, watchVisibleRoom } from '@openartifactsai/runtime';
import { useEffect, useRef, useState } from 'react';
import { clearOfSelection, type Band } from '../lib/clear-of-selection.ts';
import { useCoarsePointer } from './pointer.ts';

const isAndroidChrome = (): boolean => {
  const agent = `${navigator.userAgent} ${navigator.platform}`;
  return (agent.includes('Android') || agent.includes('armv81')) && agent.includes('Chrome');
};

/** The frame being typed in, if focus is in one. */
function typingFrame(): HTMLIFrameElement | null {
  const active = document.activeElement;
  return active instanceof HTMLIFrameElement && active.contentDocument ? active : null;
}

/** The screen span of the words selected in an element being typed in. */
function selectedSpan(): Band | null {
  const frame = typingFrame();
  const doc = frame ? frame.contentDocument! : document;
  const selection = doc.getSelection();
  const active = doc.activeElement as HTMLElement | null;
  if (!selection || selection.isCollapsed || !selection.rangeCount || !active?.isContentEditable) return null;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  if (!frame) return rect;
  const box = frame.getBoundingClientRect();
  const scale = frame.offsetHeight ? box.height / frame.offsetHeight : 1;
  return { top: box.top + rect.top * scale, bottom: box.top + rect.bottom * scale };
}

/** The part of the canvas the on-screen keyboard leaves showing. */
function canvasRoom(bar: Element): Band {
  const shown = keyboardRoom() ?? { top: 0, bottom: window.innerHeight };
  const main = bar.closest('main')?.getBoundingClientRect() ?? shown;
  return { top: Math.max(main.top, shown.top), bottom: Math.min(main.bottom, shown.bottom) };
}

/** Collapses the selection for two frames, unheard by the frame, then puts it back. */
function blinkSelection(frame: HTMLIFrameElement): void {
  const view = frame.contentWindow!;
  const selection = view.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return;
  const range = selection.getRangeAt(0).cloneRange();
  const swallow = (event: Event) => event.stopImmediatePropagation();
  view.addEventListener('selectionchange', swallow, true);
  selection.collapseToEnd();
  view.requestAnimationFrame(() =>
    view.requestAnimationFrame(() => {
      selection.removeAllRanges();
      selection.addRange(range);
      view.requestAnimationFrame(() => view.removeEventListener('selectionchange', swallow, true));
    }),
  );
}

/** How far down to move the bar; 0 anywhere but a touch Android. */
export function useClearOfSystemToolbar(bar: HTMLElement | null): number {
  const coarse = useCoarsePointer();
  const [shift, setShift] = useState(0);
  const shifted = useRef(0);
  const on = coarse && isAndroidChrome();
  useEffect(() => {
    if (!bar || !on) return;
    let frameRequest = 0;
    const place = () => {
      const current = shifted.current;
      const rect = bar.getBoundingClientRect();
      const room = canvasRoom(bar);
      // A bar in use stays put as long as it still shows.
      const inUse = bar.contains(document.activeElement) || bar.querySelector('[aria-expanded="true"]') !== null;
      if (inUse && rect.top >= room.top && rect.bottom <= room.bottom) return;
      const selection = selectedSpan();
      const next = selection ? clearOfSelection({ top: rect.top - current, bottom: rect.bottom - current }, selection, room, current) : 0;
      shifted.current = next;
      setShift(next);
    };
    const later = () => {
      cancelAnimationFrame(frameRequest);
      frameRequest = requestAnimationFrame(place);
    };
    let heard: Document | null = null;
    const listen = () => {
      const doc = typingFrame()?.contentDocument ?? null;
      if (doc !== heard) {
        heard?.removeEventListener('selectionchange', later);
        doc?.addEventListener('selectionchange', later);
        heard = doc;
      }
      later();
    };
    const tap = (event: MouseEvent) => {
      const frame = typingFrame();
      if (frame && (event as PointerEvent).pointerType === 'touch' && (event.target as Element).closest('[aria-haspopup]')) blinkSelection(frame);
    };
    listen();
    // Focus moving into a frame blurs this window.
    window.addEventListener('blur', listen);
    const watching = new AbortController();
    watchVisibleRoom(later, watching.signal);
    bar.addEventListener('click', tap, true);
    return () => {
      cancelAnimationFrame(frameRequest);
      heard?.removeEventListener('selectionchange', later);
      window.removeEventListener('blur', listen);
      watching.abort();
      bar.removeEventListener('click', tap, true);
    };
  }, [bar, on]);
  return on ? shift : 0;
}
