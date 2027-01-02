/** The toolbar at the foot of the page, or on an on-screen keyboard, for someone who may edit: fonts, inserts, More, and asking the agent. Not on a phone; inside another artifact, only when its page asks for the writing tools. */
import { getToolbarKeyTarget, isTextField } from '@openartifactsai/editor-kit';
import { Card } from '@openartifactsai/editor-kit/react';
import { isComposingKey } from '@openartifactsai/ui';
import { type KeyboardEvent, type ReactNode, useEffect } from 'react';
import { footLift, useKeyboard } from '../app/keyboard.ts';
import { PHONE_QUERY, useMedia } from '../app/media.ts';
import { slotViews } from '../app/slots.ts';
import { inCard } from '../app/embedded.ts';
import { useHost } from '../app/host.ts';
import { useDocs } from '../app/store.ts';
import { docComments } from '../comments/store.ts';
import { keepCaretClear } from '../editor/caret-room.ts';
import { currentView } from '../editor/format.ts';
import { useSelbarSignals } from '../selbar/watch.ts';
import { Slot } from './Slot.tsx';
import { uiText } from '@openartifactsai/ui/language';

/** Room the toolbar takes at the foot of the page, px, which what else sits there keeps clear of. */
export const FOOT_ROOM = 56;
/** Its place over the foot of the page, px. */
const FOOT_GAP = 16;

export function useFootShown(): boolean {
  const writable = useDocs(state => state.writable);
  const ready = useDocs(state => state.phase.kind === 'ready');
  const phone = useMedia(PHONE_QUERY);
  // Inside another artifact's page, only when that page asks for the writing tools.
  const asked = useHost(state => state.writing);
  return writable && ready && !phone && (!inCard || asked) && slotViews('foot').length > 0;
}

/** The arrow keys, Home and End move between the toolbar's buttons. */
function moveAlong(event: KeyboardEvent<HTMLDivElement>): void {
  if (isComposingKey(event.nativeEvent) || event.metaKey || event.ctrlKey || event.altKey) return;
  if (isTextField(event.target)) return;
  if (document.querySelector('[role="menu"], [role="listbox"]')) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
  const active = document.activeElement;
  const index = active instanceof HTMLButtonElement ? buttons.indexOf(active) : -1;
  const next = getToolbarKeyTarget(event.key, index, buttons.length);
  if (next === null) return;
  event.preventDefault();
  buttons[next]?.focus();
}

export function FootBar(): ReactNode {
  const shown = useFootShown();
  // In comment mode the annotation tools' toolbar takes its place.
  const marking = docComments.store(state => state.on);
  // As the toolbar for selected words does where it is docked.
  const docked = useSelbarSignals(state => state.docked > 0);
  const lift = footLift(useKeyboard());
  const there = shown && !marking && !docked;
  // It comes up over the line being written, which typing alone would only bring up with the next key.
  useEffect(() => {
    const view = there && lift ? currentView() : null;
    if (view?.hasFocus()) keepCaretClear(view);
  }, [there, lift]);
  if (!there) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 z-30 flex justify-center px-4" style={{ bottom: FOOT_GAP + lift }}>
      <Card role="toolbar" aria-label={uiText('Page')} className="max-w-full gap-0.5 overflow-x-auto p-1" data-doc-foot="" onKeyDown={moveAlong}>
        <Slot name="foot" />
      </Card>
    </div>
  );
}
