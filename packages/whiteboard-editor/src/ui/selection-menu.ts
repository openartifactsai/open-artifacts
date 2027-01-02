/**
 * The typing bar beside the menu Android floats over selected words: the
 * bar moves out of its way (`lib/selection-menu-room.ts`), and the menu goes
 * while something the bar opened is up, the words staying selected.
 */

import { keyboardRoom, watchVisibleRoom } from '@openartifactsai/runtime';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { surfaceRef } from '../canvas/surface.ts';
import { clickHasNoPress } from '../lib/assistive-click.ts';
import { floatsSelectionMenu, shiftPastSelectionMenu, type ScreenSpan } from '../lib/selection-menu-room.ts';
import { pageTaken, popupOpen } from '../services/overlays.ts';
import { useCamera } from '../state/camera.ts';

const systemMenus = typeof navigator !== 'undefined' && floatsSelectionMenu(navigator);

const twoFrames = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

const somethingOpen = (): boolean => pageTaken() || popupOpen();

/** The selection in the text being typed in, when it holds any words. */
function wordsSelected(): Selection | null {
  const selection = window.getSelection();
  const typingIn = document.activeElement;
  return typingIn instanceof HTMLElement && typingIn.isContentEditable && selection?.isCollapsed === false ? selection : null;
}

/** Where the bar may stand: under the bars at the top of the board, above an on-screen keyboard. */
function barRoom(): ScreenSpan {
  const board = surfaceRef.current?.getBoundingClientRect();
  const { top, bottom } = keyboardRoom() ?? { top: 0, bottom: window.innerHeight };
  return {
    top: Math.max(top, (board?.top ?? 0) + useCamera.getState().insets.top),
    bottom: Math.min(bottom, board?.bottom ?? bottom),
  };
}

/**
 * Sends the system's menu away and keeps the words selected. The menu goes when nothing is selected, so the selection
 * is empty for two frames; the page does not hear of that, or the editor would take it for the person's doing.
 */
async function dismissSelectionMenu(): Promise<void> {
  const selection = wordsSelected();
  const typingIn = document.activeElement;
  if (selection === null) return;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (anchorNode === null || focusNode === null) return;
  const stillEmptied = (): boolean =>
    selection.isCollapsed && selection.anchorNode === anchorNode && selection.anchorOffset === anchorOffset && document.activeElement === typingIn;
  const quiet = new AbortController();
  window.addEventListener(
    'selectionchange',
    (event) => {
      if (stillEmptied()) event.stopPropagation();
    },
    { capture: true, signal: quiet.signal },
  );
  selection.collapse(anchorNode, anchorOffset);
  await twoFrames();
  quiet.abort();
  if (stillEmptied()) selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
}

/** How far the bar moves to clear the system's menu, px (negative: up). `typing`: it is up for text being typed by touch. */
export function useSelectionMenuShift(bar: RefObject<HTMLElement | null>, typing: boolean): number {
  const on = systemMenus && typing;
  const [shift, setShift] = useState(0);
  const recheck = useRef(() => {});

  useEffect(() => {
    if (!on) {
      setShift(0);
      return;
    }
    let frame = 0;
    const place = (): void => {
      const words = wordsSelected()?.getRangeAt(0).getBoundingClientRect();
      if (bar.current === null || (words === undefined && shift === 0)) return;
      const box = bar.current.getBoundingClientRect();
      const room = barRoom();
      const inUse = bar.current.contains(document.activeElement) || somethingOpen();
      if (inUse && box.top >= room.top && box.bottom <= room.bottom) return;
      setShift(words === undefined ? 0 : shiftPastSelectionMenu({ top: box.top - shift, bottom: box.bottom - shift }, words, room, shift));
    };
    recheck.current = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    recheck.current();
    return () => cancelAnimationFrame(frame);
  });

  useEffect(() => {
    const strip = bar.current;
    if (!on || strip === null) return;
    const stop = new AbortController();
    const { signal } = stop;
    const again = (): void => recheck.current();
    document.addEventListener('selectionchange', again, { signal });
    watchVisibleRoom(again, signal);
    strip.addEventListener(
      'click',
      (event) => {
        const opens = event.target instanceof Element && event.target.closest('[aria-haspopup]') !== null;
        if (!opens || clickHasNoPress(event)) return;
        void twoFrames().then(() => {
          if (somethingOpen()) void dismissSelectionMenu();
        });
      },
      { signal },
    );
    return () => stop.abort();
  }, [bar, on]);

  return on ? shift : 0;
}
