/**
 * A template's pictures, one at a time and large, with the previous and next over it and a strip of them under it: in
 * its details (GalleryDetail.tsx) and in the quick look (QuickLook.tsx). The others load behind the one shown, so going
 * through them shows each at once; until one has loaded, the one before it stays.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import type { Translate } from '../i18n.ts';
import { Icon, ICON } from '../look.tsx';
import { GalleryImage, useLoadedPictures } from './GalleryImage.tsx';

const EMPTY = <span className="oa-gshow-empty" aria-hidden="true" />;

/** `at`, or the page `way` from it, round the ends. */
export const stepped = (at: number, way: -1 | 1, count: number): number => (count < 1 ? 0 : (at + way + count) % count);

export function Pictures({ images, at, onAt, t, foot }: {
  images: readonly string[];
  /** Which one is shown. */
  at: number;
  onAt(at: number): void;
  t: Translate;
  /** What goes with the strip, after it. */
  foot?: ReactNode;
}) {
  const n = images.length;
  const shown = Math.min(at, n - 1);
  const route = images[shown]!;
  const loaded = useLoadedPictures(images, n > 1);
  const last = useRef<string | null>(null);
  const src = loaded.get(route) ?? null;
  if (src) last.current = src;
  const label = (i: number) => t('gallery.picture', { n: String(i + 1), count: String(n) });

  // The strip keeps the picture shown in sight; it alone scrolls, never what it is in.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = strip.current;
    const thumb = box?.children[shown] as HTMLElement | undefined;
    if (!box || !thumb) return;
    const left = thumb.offsetLeft - box.offsetLeft;
    const room = thumb.offsetWidth + 16;
    if (left - room < box.scrollLeft) box.scrollLeft = left - room;
    else if (left + thumb.offsetWidth + room > box.scrollLeft + box.clientWidth) box.scrollLeft = left + thumb.offsetWidth + room - box.clientWidth;
  }, [shown]);

  return (
    <div className="oa-gshow" data-testid="gallery-pictures" data-at={shown} data-count={n}>
      <div className="oa-gshow-frame">
        {last.current ? (
          <img className="oa-gshow-img" src={src ?? last.current} alt={label(shown)} draggable={false} referrerPolicy="no-referrer" aria-busy={src ? undefined : true} />
        ) : (
          <GalleryImage key={route} route={route} alt={label(shown)} className="oa-gshow-img" fallback={EMPTY} />
        )}
        {n > 1 && (
          <>
            <button type="button" className="oa-gshow-step" data-side="prev" aria-label={t('gallery.prev')} data-testid="gallery-picture-prev" onClick={() => onAt(stepped(shown, -1, n))}>
              <Icon d={ICON.chevronBack} size={16} />
            </button>
            <button type="button" className="oa-gshow-step" data-side="next" aria-label={t('gallery.next')} data-testid="gallery-picture-next" onClick={() => onAt(stepped(shown, 1, n))}>
              <Icon d={ICON.chevron} size={16} />
            </button>
          </>
        )}
      </div>
      {n > 1 && (
        <div className="oa-gshow-strip" ref={strip}>
          {images.map((one, i) => (
            <button key={one} type="button" className="oa-gshow-thumb" aria-label={label(i)} aria-current={i === shown ? 'true' : undefined} onClick={() => onAt(i)}>
              <GalleryImage route={one} alt="" className="oa-gshow-thumb-img" fallback={EMPTY} />
            </button>
          ))}
        </div>
      )}
      {foot}
    </div>
  );
}
