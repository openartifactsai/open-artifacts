import { isTextField } from '@openartifactsai/editor-kit';
import { visibleRoom, watchVisibleRoom } from '@openartifactsai/runtime';

/** Keep a focused field and its popup above the software keyboard. Never resize for pinch zoom. */
export function watchKeyboardRoom(): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let moved: HTMLElement | undefined;
  let queued = 0;
  const reset = (): void => {
    moved?.style.removeProperty('--slide-popup-rise');
    moved = undefined;
  };
  const update = (): void => {
    queued = 0;
    reset();
    const active = document.activeElement;
    const page = document.querySelector<HTMLElement>('[data-slide-workspace]');
    if (!page) return;
    const { bottom } = visibleRoom();
    const inset = window.innerHeight - bottom;
    if (inset < 60 || !(active instanceof HTMLElement) || !isTextField(active)) {
      page.style.removeProperty('--slide-keyboard');
      return;
    }
    page.style.setProperty('--slide-keyboard', `${inset}px`);
    // Only scroll a panel's own content. The canvas maintains its caret as the stage resizes.
    if (page.contains(active) && !active.closest('[data-open-artifacts-stage]')) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const popup = active.closest<HTMLElement>('[role=dialog], [role=menu], [data-popup-open][data-side]');
    if (!popup || page.contains(popup)) return;
    const rect = popup.getBoundingClientRect();
    const field = active.getBoundingClientRect();
    const rise = Math.min(Math.max(0, rect.bottom + 8 - bottom), Math.max(0, rect.top - 8, field.bottom + 8 - bottom));
    if (rise > 0) {
      moved = popup;
      popup.style.setProperty('--slide-popup-rise', `${-rise}px`);
    }
  };
  const request = (): void => { if (!queued) queued = requestAnimationFrame(update); };
  watchVisibleRoom(request, signal);
  document.addEventListener('focusin', request, { signal });
  document.addEventListener('focusout', request, { signal });
  return () => {
    controller.abort();
    cancelAnimationFrame(queued);
    document.querySelector<HTMLElement>('[data-slide-workspace]')?.style.removeProperty('--slide-keyboard');
    reset();
  };
}
