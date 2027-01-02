/** What an on-screen keyboard leaves of the editor's window. */
import { keyboardRoom, visibleRoom, watchVisibleRoom, type VisibleRoom } from '@openartifactsai/runtime';
import { useSyncExternalStore } from 'react';

/** The least of the page that has to show for something to be put on top of the keyboard. On a phone on its side less does. */
const LEAST_ROOM = 173;

export interface Keyboard {
  /** How much of the window's foot it covers, px: what sits there moves up by it. */
  cover: number;
  /** How much of the window shows. */
  room: number;
  /** Nothing fits over it without hiding the text. */
  tight: boolean;
  /** Whether there is one: a page scrolled partly out of sight in the page around it is covered without. */
  up: boolean;
}

let last: Keyboard = { cover: 0, room: 0, tight: false, up: false };

export function readKeyboard(): Keyboard {
  const { top, bottom } = visibleRoom();
  const cover = Math.max(0, window.innerHeight - bottom);
  const room = Math.max(0, bottom - top);
  const up = keyboardRoom() !== null;
  if (cover !== last.cover || room !== last.room || up !== last.up) last = { cover, room, tight: cover > 0 && room < LEAST_ROOM, up };
  return last;
}

function watchKeyboard(changed: () => void): () => void {
  const controller = new AbortController();
  watchVisibleRoom(changed, controller.signal);
  return () => controller.abort();
}

export function useKeyboard(): Keyboard {
  return useSyncExternalStore(watchKeyboard, readKeyboard, () => last);
}

/** How far what stands at the foot of the page moves up to stand on the keyboard, px; 0 without one, or where hardly anything of the page would be left. */
export const footLift = ({ cover, tight, up }: Keyboard): number => (up && !tight ? cover : 0);

const EDGE = 8;

/** Where a card up to `height` px tall goes that is to stand at `top`: whole in what shows, or with its head in sight at the least. */
export function cardTop(top: number, height: number, shown: VisibleRoom = keyboardRoom() ?? { top: 0, bottom: window.innerHeight }): number {
  return Math.max(shown.top + EDGE, Math.min(shown.bottom - height, top));
}
