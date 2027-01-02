/** What an on-screen keyboard leaves of the editor's window. */
import { visibleRoom, watchVisibleRoom } from '@openartifactsai/runtime';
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
}

let last: Keyboard = { cover: 0, room: 0, tight: false };

function readKeyboard(): Keyboard {
  const { top, bottom } = visibleRoom();
  const cover = Math.max(0, window.innerHeight - bottom);
  const room = Math.max(0, bottom - top);
  if (cover !== last.cover || room !== last.room) last = { cover, room, tight: cover > 0 && room < LEAST_ROOM };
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
