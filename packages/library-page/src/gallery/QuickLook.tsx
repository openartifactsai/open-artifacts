/**
 * The quick look: a template's pages as large as the window takes them (its example page by page, else its previews),
 * and the other templates the page lists beside it, so a person goes through many of them without opening and closing
 * each. ← and → turn the page, ↑ and ↓ go to the template before or after (as the buttons at the top do); Escape
 * closes it.
 *
 * At the top: the template's name and its line, which of the templates listed it is, About this template (its details)
 * and Use, as its card has them. Nothing is installed or read from its package here: its pictures only.
 */
import { useEffect, useRef, useState } from 'react';
import { composing, Dialog } from '../components/Dialog.tsx';
import type { Translate } from '../i18n.ts';
import { Icon, ICON } from '../look.tsx';
import { useLoadedPictures } from './GalleryImage.tsx';
import type { GalleryCard } from './logic.ts';
import { Pictures, stepped } from './Pictures.tsx';
import { OfficialMark } from './TemplateCard.tsx';

export function QuickLook({ cards, at, narrow, starts, t, onLook, onClose, onUse, onDetails }: {
  /** The templates gone through, as the page lists them: those with a picture. */
  cards: readonly GalleryCard[];
  /** The key of the one shown. */
  at: string;
  narrow: boolean;
  /** Whether Use starts it here. */
  starts(card: GalleryCard): boolean;
  t: Translate;
  /** Another one is looked at. */
  onLook(key: string): void;
  onClose(): void;
  onUse(card: GalleryCard): void;
  onDetails(card: GalleryCard): void;
}) {
  const index = cards.findIndex((card) => card.key === at);
  const card = cards[index];
  const [page, setPage] = useState({ key: at, at: 0 });
  // Another template starts at its first page.
  const shown = page.key === at ? page.at : 0;
  const count = cards.length;

  const turn = (way: -1 | 1) => card && setPage({ key: at, at: stepped(shown, way, card.pages.length) });
  const go = (way: -1 | 1) => {
    if (count < 2) return;
    const next = cards[stepped(index, way, count)]!.key;
    setPage({ key: next, at: 0 });
    onLook(next);
  };
  const keys = useRef({ turn, go });
  keys.current = { turn, go };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || composing(event) || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.key === 'ArrowLeft') keys.current.turn(-1);
      else if (event.key === 'ArrowRight') keys.current.turn(1);
      else if (event.key === 'ArrowUp') keys.current.go(-1);
      else if (event.key === 'ArrowDown') keys.current.go(1);
      else return;
      event.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // The first page of the ones beside it, so going to them shows it at once.
  const beside = count > 1 && index >= 0 ? [cards[stepped(index, 1, count)]!.pages[0]!, cards[stepped(index, -1, count)]!.pages[0]!] : [];
  useLoadedPictures(beside, true);

  if (!card) return null;
  return (
    <Dialog wide label={t('gallery.lookNamed', { name: card.name })} testId="template-look-dialog" className="oa-glook-dialog" initialFocus="panel" panel={narrow} onClose={onClose}>
      <div className="oa-glook" data-look={card.key}>
        <div className="oa-glook-top">
          <div className="oa-glook-text">
            <div className="oa-glook-title">
              <h2 dir="auto">{card.name}</h2>
              {card.source.kind === 'marketplace' && card.source.official && <OfficialMark t={t} />}
            </div>
            <p dir="auto">{card.summary}</p>
          </div>
          <div className="oa-glook-do">
            {count > 1 && (
              <span className="oa-glook-nav">
                <button type="button" className="oa-shelf-arrow" data-testid="look-prev" aria-label={t('gallery.prevTemplate')} title={`${t('gallery.prevTemplate')} ↑`} onClick={() => go(-1)}>
                  <Icon d="m3.5 10 4.5-4.5 4.5 4.5" size={16} />
                </button>
                <span className="oa-glook-count" aria-live="polite">
                  {index + 1} / {count}
                </span>
                <button type="button" className="oa-shelf-arrow" data-testid="look-next" aria-label={t('gallery.nextTemplate')} title={`${t('gallery.nextTemplate')} ↓`} onClick={() => go(1)}>
                  <Icon d="m3.5 6 4.5 4.5 4.5-4.5" size={16} />
                </button>
              </span>
            )}
            <button type="button" className="oa-btn" data-testid="look-details" onClick={() => onDetails(card)}>
              {t('start.details')}
            </button>
            {starts(card) && (
              <button type="button" className="oa-btn" data-primary="true" data-testid="look-use" aria-label={t('template.useNamed', { name: card.name })} onClick={() => onUse(card)}>
                {t('template.use')}
              </button>
            )}
            <button type="button" className="oa-glook-close" aria-label={t('gallery.close')} data-testid="look-close" onClick={onClose}>
              <Icon d={ICON.clear} size={16} />
            </button>
          </div>
        </div>
        <Pictures key={card.key} images={card.pages} at={shown} onAt={(next) => setPage({ key: card.key, at: next })} t={t} />
      </div>
    </Dialog>
  );
}
