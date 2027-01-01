/** A tab's menu in the list: rename, duplicate, add a subtab, copy its link, move it, delete it. */
import { ChromeMenu, ChromeMenuItem, ChromeMenuSeparator, ChromeSubmenu } from '@openartifactsai/editor-kit/react';
import { Ellipsis } from 'lucide-react';
import { type ReactNode, useRef } from 'react';
import { copyTabLink, createTab, duplicateTab, LAST_TAB_WORDS, stepTab } from './actions.ts';
import { pickFilesToImport } from './import-file.ts';
import { setTabsUi, useTabsUi } from './state.ts';
import { type MoveStep, moveChoices, type TabNode } from './tree.ts';

const MOVE_STEPS: readonly MoveStep[] = ['up', 'down', 'into', 'out'];
const MOVE_WORDS: Record<MoveStep, string> = { up: 'Move up', down: 'Move down', into: 'Move into a tab', out: 'Move out one level' };

export interface TabRowMenuProps {
  tree: readonly TabNode[];
  id: string;
  name: string;
  writable: boolean;
  /** The doc has this one tab only. */
  onlyTab: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function TabRowMenu({ tree, id, name, writable, onlyTab, onOpenChange }: TabRowMenuProps): ReactNode {
  const busy = useTabsUi(state => state.busy);
  const moves = moveChoices(tree, id);
  // Rename opens the name field in this row, which takes this menu and its trigger away. The menu gives the focus back
  // as it unmounts; with the trigger gone it went to whatever had it before, a moment after the field had taken it, so
  // the field lost it and the rename ended before anything was typed. So Rename only marks it: the menu gives no focus
  // back, and the field opens once the menu has closed (which also lets `onOpenChange(false)` reach the list).
  const renameWhenClosed = useRef(false);
  const trigger = (
    <button
      type="button"
      aria-label={`More actions for ${name}`}
      data-tab-menu=""
      tabIndex={-1}
      className="flex size-6 shrink-0 items-center justify-center rounded-[6px] text-chrome-muted outline-none hover:bg-chrome-hover hover:text-chrome-fg focus-visible:outline-2 focus-visible:outline-chrome-focus"
      onClick={event => event.stopPropagation()}
    >
      <Ellipsis className="size-4" strokeWidth={1.75} />
    </button>
  );
  return (
    <ChromeMenu
      onOpenChange={open => {
        if (open) renameWhenClosed.current = false;
        onOpenChange?.(open);
      }}
      onClosed={() => {
        if (!renameWhenClosed.current) return;
        renameWhenClosed.current = false;
        setTabsUi({ renaming: { id, draft: name } });
      }}
      finalFocus={() => !renameWhenClosed.current}
      trigger={trigger}
      side="bottom"
      align="start"
    >
      {writable ? (
        <>
          <ChromeMenuItem disabled={busy} onSelect={() => {
            renameWhenClosed.current = true;
          }}>
            Rename
          </ChromeMenuItem>
          <ChromeMenuItem disabled={busy} onSelect={() => void duplicateTab(id)}>
            Duplicate tab
          </ChromeMenuItem>
        </>
      ) : null}
      <ChromeMenuItem onSelect={() => void copyTabLink(id)}>Copy link</ChromeMenuItem>
      {writable ? (
        <>
          <ChromeMenuItem disabled={busy} onSelect={() => void createTab(id)}>
            Add subtab
          </ChromeMenuItem>
          <ChromeSubmenu label="Move" disabled={busy || !MOVE_STEPS.some(step => moves[step])}>
            {MOVE_STEPS.map(step => (
              <ChromeMenuItem key={step} disabled={busy || !moves[step]} onSelect={() => void stepTab(id, step)}>
                {step === 'into' && moves.intoName ? `Move into “${moves.intoName}”` : MOVE_WORDS[step]}
              </ChromeMenuItem>
            ))}
          </ChromeSubmenu>
          <ChromeMenuSeparator />
          <ChromeMenuItem disabled={busy} onSelect={() => {
            setTabsUi({ pickerOpen: false });
            pickFilesToImport();
          }}>Import file…</ChromeMenuItem>
          <ChromeMenuItem onSelect={() => setTabsUi({ pickerOpen: false, renaming: null, deletedOpen: true })}>
            <span data-testid="tabs-deleted-row">Deleted tabs</span>
          </ChromeMenuItem>
          <ChromeMenuSeparator />
          <ChromeMenuItem danger disabled={busy || onlyTab} description={onlyTab ? LAST_TAB_WORDS : undefined} onSelect={() => setTabsUi({ deleting: id })}>
            Delete tab
          </ChromeMenuItem>
        </>
      ) : null}
    </ChromeMenu>
  );
}
