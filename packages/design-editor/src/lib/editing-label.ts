import { uiFormat } from '../i18n/locale.ts';

/**
 * The chip over the artboard a peer edits; none for a peer named `You`. That is the name of an owner who was told
 * none (this person's own other tab, mostly): the outline shows it, and no sentence reads right with it.
 */
export function editingLabel(name: string): string | undefined {
  return name === 'You' ? undefined : uiFormat`${name} is editing`;
}
