/**
 * The home page's templates: one line over the artifacts, first the templates on this computer (installed ones and the
 * person's own types, the ones used last first), then the official marketplace's templates not installed yet
 * (`templateShelf`). Each is its picture and its name, with a dot while an update waits; how it stands and its line are
 * its tooltip. A click starts it (installing an official one first, in the same dialog); where it cannot (`cardStarts`,
 * logic.ts), it shows the details in Templates instead.
 *
 *   Templates  [▣ Podcast digest] [▣ Translate •] [▣ Book cards] │ [▣ Tech talk deck] [▣ …   [‹] [›]  Browse all templates →
 *
 * The line never wraps: what does not fit scrolls sideways (a trackpad, the keyboard's focus, or ‹ and ›, shown only
 * then, a row's width at a time), its edges fading where there is more. With nothing to show there is no line.
 *
 * It reads the marketplaces, then the official one's entries as last read (the daemon reads it from GitHub the first
 * time); a list that is old by then (`marketStale`) is fetched again while its cards are on screen, also on coming back
 * to a page left open. A read that listed nothing is not tried again until the page is shown again; one that worked is
 * read again (no fetch) when the library's types change or a template dialog installs something, so the cards say how
 * they stand. The installed templates show at once, before that read.
 *
 * On a narrow page (a side panel) the same templates are a list of rows instead (`HomeTemplateRows`): a picture, the
 * name with Official, its line, and Use.
 */
import type { GalleryEntry, MarketplaceView } from '@openartifactsai/protocol';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SettingsApi } from '../api.ts';
import { usePageEnv } from '../env.tsx';
import type { Translate } from '../i18n.ts';
import { Icon, ICON, isKnownType, tileLook, TypeIcon, typeStyle } from '../look.tsx';
import { installsText } from '../statistics-view.ts';
import { needsStartForm } from '../start-form.ts';
import { usePictureAddress } from '../picture.tsx';
import { usePage } from '../store.ts';
import { GalleryImage } from './GalleryImage.tsx';
import { cardStarts, entriesAnswerOf, marketplacesOf, marketStale, officialCards, type GalleryCard, type ShelfItem } from './logic.ts';
import { basedOnText, InstallCount, OfficialMark } from './TemplateCard.tsx';

/** The official marketplace's cards for the home page; null while unread, and when there are none to show. */
export function useOfficialTemplates(api: SettingsApi | undefined, enabled: boolean, lang: string): { cards: GalleryCard[] | null; title: string | null } {
  const types = usePage((s) => s.types);
  const templateChanges = usePage((s) => s.templateChanges);
  const typesKey = useMemo(() => types.map((tile) => tile.id).join(' '), [types]);
  const [read, setRead] = useState<{ markets: MarketplaceView[]; marketplace: MarketplaceView | null; entries: GalleryEntry[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const run = useRef(0);
  /** How often the page was come back to: a tab, or Desktop's window, left open looks at how old the list is again. */
  const [returns, setReturns] = useState(0);
  useEffect(() => {
    const again = () => document.visibilityState === 'visible' && setReturns((n) => n + 1);
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, []);

  // Away from the home page (Templates, Settings, a folder): a read that failed is tried again on coming back.
  useEffect(() => {
    if (!enabled) setFailed(false);
  }, [enabled]);

  useEffect(() => {
    if (!api || !enabled || failed) return;
    const now = ++run.current;
    const fail = () => now === run.current && (setFailed(true), setRead(null));
    void (async () => {
      try {
        const markets = marketplacesOf(await api.call<unknown>('marketplaces'));
        const official = markets.find((m) => m.official);
        if (!official) return now === run.current && setRead({ markets, marketplace: null, entries: [] });
        const ask = async (fetched: boolean) => entriesAnswerOf(await api.call<unknown>('marketplaces.entries', { query: { name: official.name, ...(fetched ? { refresh: '1' } : {}) } }));
        const show = (answer: Awaited<ReturnType<typeof ask>>) => setRead({ markets, marketplace: answer.marketplace, entries: answer.entries });
        const answer = await ask(false);
        if (now !== run.current) return;
        // With nothing read before, a read that failed is not tried again while the page stays: each try would ask
        // GitHub again. What was read before is shown, whatever the last read said.
        if (answer.marketplace?.error && !answer.entries.length) return fail();
        show(answer);
        if (!answer.marketplace || !marketStale(answer.marketplace)) return;
        // Old: these cards stay until the ones there are now have come, or for good when they cannot be read.
        const fresh = await ask(true).catch(() => null);
        if (now === run.current && fresh?.entries.length) show(fresh);
      } catch {
        fail();
      }
    })();
  }, [api, enabled, failed, typesKey, templateChanges, returns]);

  const cards = useMemo(() => (enabled && read ? officialCards(read.markets, read, lang) : null), [enabled, read, lang]);
  return { cards, title: read?.marketplace?.title ?? null };
}

/** What a template on the line, or its row on a narrow page, does at a click, and what the row's Use does. */
function useShelfActs(title: string | null, canCreate: boolean) {
  const openGallery = usePage((s) => s.openGallery);
  const startTemplate = usePage((s) => s.startTemplate);
  const begin = usePage((s) => s.begin);
  // An official one (installed or not) goes the way its card goes; a type of this computer's starts as New starts it.
  const use = (item: ShelfItem) => (item.card ? startTemplate(item.card, { marketTitle: title }) : item.tile && begin(item.tile.id));
  const starts = (item: ShelfItem) => (item.card ? cardStarts(item.card, item.tile ?? undefined, canCreate) : canCreate && !!item.tile && needsStartForm(item.tile));
  return { use, open: (item: ShelfItem) => (starts(item) ? use(item) : openGallery(item.key)) };
}

/** The built-in type a template is drawn as: the first it is built on, else its type's look. */
const lookOf = (item: ShelfItem): string | undefined => item.base?.find(isKnownType) ?? (item.tile ? tileLook(item.tile) : undefined);

/** A template's picture: the installed type's own icon, else its entry's icon, else the look of the type it is built on. */
export function ShelfPic({ item, size }: { item: ShelfItem; size: number }) {
  const { api } = usePageEnv();
  const [failed, setFailed] = useState(false);
  const look = lookOf(item);
  const known = look !== undefined && isKnownType(look);
  const art = (
    <span className="oa-shelf-art" style={known ? typeStyle(look) : undefined}>
      {known ? <TypeIcon type={look} size={size} /> : <Icon d={ICON.types} size={Math.round(size * 0.88)} />}
    </span>
  );
  const src = item.tile?.icon && api.typeIconUrl ? api.typeIconUrl(item.tile.id) : null;
  useEffect(() => setFailed(false), [src]);
  const shown = usePictureAddress(src);
  if (shown && !failed) return <img className="oa-shelf-img" src={shown} alt="" draggable={false} onError={() => setFailed(true)} />;
  const icon = item.card?.entry?.icon;
  if (icon) return <GalleryImage route={icon} alt="" className="oa-shelf-img" fallback={art} />;
  return art;
}

/** What an item's tooltip says: its name; Official, how it stands and how often it is installed; its line. */
function hint(item: ShelfItem, t: Translate): string {
  const standing = item.state === 'update' ? t('gallery.standing.update') : item.state === 'installed' ? t('gallery.standing.installed') : basedOnText(item.base, t);
  const facts = [item.official ? t('gallery.official') : '', standing, installsText(item.card?.installs, t)].filter(Boolean).join(' · ');
  return [item.name, facts, item.summary].filter(Boolean).join('\n');
}

/** One template on the line. */
function ShelfCard({ item, t, after, onOpen }: { item: ShelfItem; t: Translate; after: boolean; onOpen(): void }) {
  return (
    <li
      data-testid="template-card"
      data-gallery-card={item.key}
      data-shelf={item.installed ? 'installed' : 'official'}
      {...(item.card ? { 'data-standing': item.card.standing } : {})}
      {...(after ? { 'data-after': 'true' } : {})}
    >
      <button type="button" className="oa-shelf-open" title={hint(item, t)} onClick={onOpen}>
        <span className="oa-shelf-pic">
          <ShelfPic item={item} size={14} />
        </span>
        <span className="oa-shelf-name" dir="auto">
          {item.name}
        </span>
        {item.state === 'update' && <span className="oa-shelf-update" role="img" aria-label={t('gallery.standing.update')} />}
      </button>
    </li>
  );
}

/** Where the line is scrolled: more before it, more after it. */
interface Edges {
  start: boolean;
  end: boolean;
}

/** The line. */
export function HomeTemplates({ installed, official, title, t, canCreate }: { installed: ShelfItem[]; official: ShelfItem[]; title: string | null; t: Translate; canCreate: boolean }) {
  const openGallery = usePage((s) => s.openGallery);
  const acts = useShelfActs(title, canCreate);
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<Edges>({ start: false, end: false });

  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const measure = () => {
      const start = box.scrollLeft > 1;
      const end = box.scrollLeft + box.clientWidth < box.scrollWidth - 1;
      setEdges((was) => (was.start === start && was.end === end ? was : { start, end }));
    };
    measure();
    box.addEventListener('scroll', measure, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(box);
    if (box.firstElementChild) observer?.observe(box.firstElementChild);
    return () => {
      box.removeEventListener('scroll', measure);
      observer?.disconnect();
    };
  }, []);

  /** Back (-1) or on (1): nearly the line's width, so that a template the edge cut off is whole on the next one. */
  const page = (way: -1 | 1) => {
    const box = scroller.current;
    if (!box) return;
    const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    box.scrollBy({ left: way * Math.max(120, box.clientWidth - 160), behavior: still ? 'auto' : 'smooth' });
  };

  return (
    <section className="oa-shelf" data-testid="home-templates" aria-labelledby="oa-home-templates-title">
      <h2 id="oa-home-templates-title">{t('home.templates')}</h2>
      <div ref={scroller} className="oa-shelf-scroll" data-more-start={edges.start} data-more-end={edges.end}>
        <ul className="oa-shelf-row">
          {installed.map((item) => (
            <ShelfCard key={item.key} item={item} t={t} after={false} onOpen={() => acts.open(item)} />
          ))}
          {official.map((item, at) => (
            <ShelfCard key={item.key} item={item} t={t} after={at === 0 && installed.length > 0} onOpen={() => acts.open(item)} />
          ))}
        </ul>
      </div>
      {(edges.start || edges.end) && (
        <div className="oa-shelf-nav">
          <button type="button" className="oa-shelf-arrow" data-testid="home-templates-back" aria-label={t('home.templatesBack')} title={t('home.templatesBack')} disabled={!edges.start} onClick={() => page(-1)}>
            <Icon d={ICON.chevronBack} size={14} />
          </button>
          <button type="button" className="oa-shelf-arrow" data-testid="home-templates-on" aria-label={t('home.templatesOn')} title={t('home.templatesOn')} disabled={!edges.end} onClick={() => page(1)}>
            <Icon d={ICON.chevron} size={14} />
          </button>
        </div>
      )}
      <button type="button" className="oa-glink" data-testid="home-templates-all" onClick={() => openGallery()}>
        {t('home.templatesAll')}
      </button>
    </section>
  );
}

/** How many templates the narrow home lists. */
export const HOME_ROWS = 4;

/** The templates on a narrow page: "Templates", All templates ›, and a row for each of the first ones. */
export function HomeTemplateRows({ items, title, t, canCreate }: { items: ShelfItem[]; title: string | null; t: Translate; canCreate: boolean }) {
  const openGallery = usePage((s) => s.openGallery);
  const acts = useShelfActs(title, canCreate);
  return (
    <section className="oa-nsection" data-testid="narrow-templates" aria-labelledby="oa-narrow-templates-title">
      <div className="oa-nsection-head">
        <h2 id="oa-narrow-templates-title" className="oa-nsection-title">
          {t('home.templatesShort')}
        </h2>
        <button type="button" className="oa-nlink" data-testid="narrow-templates-all" onClick={() => openGallery()}>
          {t('home.templatesAllShort')}
        </button>
      </div>
      <ul className="oa-ntemplates">
        {items.slice(0, HOME_ROWS).map((item) => (
          <li key={item.key} className="oa-ntemplate" data-testid="narrow-template" data-gallery-card={item.key} data-shelf={item.installed ? 'installed' : 'official'} {...(item.card ? { 'data-standing': item.card.standing } : {})}>
            <button type="button" className="oa-ntemplate-open" onClick={() => acts.open(item)}>
              <span className="oa-ntemplate-pic">
                <ShelfPic item={item} size={20} />
              </span>
              <span className="oa-ntemplate-text">
                <span className="oa-ntemplate-name">
                  <span dir="auto">{item.name}</span>
                  {item.official && <OfficialMark t={t} />}
                </span>
                <span className="oa-ntemplate-sub">
                  <span className="oa-ntemplate-line" dir="auto">
                    {item.summary}
                  </span>
                  <InstallCount installs={item.card?.installs} t={t} />
                </span>
              </span>
            </button>
            {canCreate && (
              <button type="button" className="oa-ntemplate-use" data-testid="template-use" aria-label={t('template.useNamed', { name: item.name })} onClick={() => acts.use(item)}>
                {t('template.use')}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
