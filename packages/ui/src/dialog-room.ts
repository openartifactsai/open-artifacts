/**
 * Keeps the field being typed in visible in a dialog. While an on-screen
 * keyboard covers part of the window, the dialog moves into the part left
 * above it (clear of the top safe area too) and shrinks to fit; and whenever
 * the room changes (the keyboard, or the window resizing) the focused field
 * is scrolled back into view within the dialog.
 */
import { keyboardRoom, watchVisibleRoom } from '@openartifactsai/runtime/visible-room';
import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';

/** Room left between the dialog and the edges of what can be seen. */
export const DIALOG_EDGE_PX = 8;
/**
 * Below this many pixels of visible window the dialog stays where it is, and
 * the browser moves the page for the field being typed in. An iPad on its
 * side leaves a page about 200, and 160 with a row of tabs in the browser.
 */
export const DIALOG_ROOM_MIN_PX = 112;
/** The visible window must be at least this much shorter than the page for a keyboard to count as open. */
const KEYBOARD_MIN_PX = 120;
const TOP_EDGE = `calc(${DIALOG_EDGE_PX}px + env(safe-area-inset-top, 0px))`;
const BOTTOM_EDGE = `max(${DIALOG_EDGE_PX}px, env(safe-area-inset-bottom, 0px))`;

/** The part of the window an on-screen keyboard leaves visible: from `offset` down, `visible` pixels tall. */
export interface KeyboardRoom {
  offset: number;
  visible: number;
}

/** What a dialog's `top` places: its middle, or its top edge (one that grows down from a fixed line). */
export type DialogAnchor = 'middle' | 'top';

/** Where a dialog goes while a keyboard is open: its `top` and its tallest height; undefined to stay put. */
export function dialogPlacement(room: KeyboardRoom | null, anchor: DialogAnchor = 'middle'): { top: string; maxHeight: string } | undefined {
  if (room === null || room.visible < DIALOG_ROOM_MIN_PX) return undefined;
  return {
    top: anchor === 'top' ? `calc(${room.offset}px + ${TOP_EDGE})` : `calc(${room.offset + room.visible / 2}px + ${TOP_EDGE} / 2 - ${BOTTOM_EDGE} / 2)`,
    maxHeight: `calc(${room.visible}px - ${TOP_EDGE} - ${BOTTOM_EDGE})`,
  };
}

/**
 * The keyboard room of a window, or null when no keyboard covers it (or the
 * page is zoomed). A window in a frame has a viewport of its own that stays
 * full height: there the windows around it tell, or the page that frames it.
 */
export function measureKeyboardRoom(view: Window): KeyboardRoom | null {
  const most = view.document.documentElement.clientHeight - KEYBOARD_MIN_PX;
  const viewport = view.visualViewport;
  if (viewport && Math.abs(viewport.scale - 1) <= 0.01 && viewport.height < most) return { offset: Math.max(0, Math.round(viewport.offsetTop)), visible: Math.round(viewport.height) };
  const room = keyboardRoom(view);
  const visible = room === null ? Infinity : room.bottom - room.top;
  return room !== null && visible < most ? { offset: room.top, visible } : null;
}

/** A box's top and bottom on screen. */
export interface Span {
  top: number;
  bottom: number;
}

/**
 * How far to scroll a scroller so a field shows inside it, past its scroll
 * padding and a margin; never so far that the field's other edge leaves.
 * Positive scrolls down. 0 when the field shows already, or is taller than
 * the room.
 */
export function fieldScrollDelta(scroller: Span, field: Span, padding: Span, margin = DIALOG_EDGE_PX): number {
  const below = field.bottom - scroller.bottom + padding.bottom;
  const above = scroller.top + padding.top - field.top;
  if (below > 0 && above < 0) return Math.min(below + margin, -above);
  if (above > 0 && below < 0) return -Math.min(above + margin, -below);
  return 0;
}

/** The element's ancestors, nearest first, up to and including `last`. */
function* ancestorsThrough(element: Element, last: Element): Generator<HTMLElement> {
  for (let at = element.parentElement; at !== null; at = at.parentElement) {
    yield at;
    if (at === last) return;
  }
}

/** Its scroll padding when the element scrolls up and down and has more than shows; null otherwise. */
function verticalScrollPadding(element: HTMLElement, view: Window): Span | null {
  if (element.scrollHeight <= element.clientHeight) return null;
  const { overflowY, scrollPaddingTop, scrollPaddingBottom } = view.getComputedStyle(element);
  if (overflowY !== 'auto' && overflowY !== 'scroll') return null;
  return { top: Number.parseFloat(scrollPaddingTop) || 0, bottom: Number.parseFloat(scrollPaddingBottom) || 0 };
}

/** Scrolls each scroller between `dialog` and its focused element so the element shows. */
export function scrollFocusIntoDialogView(dialog: HTMLElement): void {
  const view = dialog.ownerDocument.defaultView;
  const focused = dialog.ownerDocument.activeElement;
  if (view === null || focused === null || focused === dialog || !dialog.contains(focused)) return;
  for (const scroller of ancestorsThrough(focused, dialog)) {
    const padding = verticalScrollPadding(scroller, view);
    if (padding !== null) scroller.scrollTop += fieldScrollDelta(scroller.getBoundingClientRect(), focused.getBoundingClientRect(), padding);
  }
}

/** Fields that bring up an on-screen keyboard. */
export const TYPING_FIELD =
  'input:not([type=button],[type=checkbox],[type=radio],[type=range],[type=submit],[type=reset],[type=color],[type=file],[type=image],[type=hidden],[readonly]), textarea:not([readonly]), [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

function typingInside(dialog: HTMLElement): boolean {
  const field = dialog.ownerDocument.activeElement;
  return field !== null && dialog.contains(field) && (field.matches(TYPING_FIELD) || (field instanceof HTMLElement && field.isContentEditable));
}

/** Moves and fits an open dialog around an on-screen keyboard while a field in it has the focus; see the module note. */
export function useDialogRoom(popup: RefObject<HTMLElement | null>, open: boolean, anchor: DialogAnchor = 'middle'): void {
  const [typing, setTyping] = useState(false);
  const [room, setRoom] = useState<KeyboardRoom | null>(null);
  useEffect(() => {
    const dialog = popup.current;
    if (!open || dialog === null) return undefined;
    const update = (): void => setTyping(typingInside(dialog));
    update();
    dialog.addEventListener('focusin', update);
    dialog.addEventListener('focusout', update);
    return () => {
      dialog.removeEventListener('focusin', update);
      dialog.removeEventListener('focusout', update);
      setTyping(false);
    };
  }, [popup, open]);
  useEffect(() => {
    const view = popup.current?.ownerDocument.defaultView;
    if (!open || (!typing && room === null) || !view) return undefined;
    const measure = (): void =>
      setRoom((was) => {
        const next = measureKeyboardRoom(view);
        return was?.offset === next?.offset && was?.visible === next?.visible ? was : next;
      });
    measure();
    const watching = new AbortController();
    watchVisibleRoom(measure, watching.signal, view);
    return () => watching.abort();
  }, [popup, open, typing, room]);
  const placement = open ? dialogPlacement(room, anchor) : undefined;
  const top = placement?.top;
  const maxHeight = placement?.maxHeight;
  useLayoutEffect(() => {
    const dialog = popup.current;
    if (dialog === null || top === undefined || maxHeight === undefined) return undefined;
    dialog.style.setProperty('top', top);
    dialog.style.setProperty('max-height', maxHeight);
    scrollFocusIntoDialogView(dialog);
    return () => {
      dialog.style.removeProperty('top');
      dialog.style.removeProperty('max-height');
    };
  }, [popup, top, maxHeight]);
  const placed = top !== undefined;
  useEffect(() => {
    const dialog = popup.current;
    const view = dialog?.ownerDocument.defaultView;
    if (!open || !typing || placed || !dialog || !view) return undefined;
    const onResize = (): void => scrollFocusIntoDialogView(dialog);
    view.addEventListener('resize', onResize);
    return () => view.removeEventListener('resize', onResize);
  }, [popup, open, typing, placed]);
}
