/**
 * The library's pictures (an artifact's thumbnail, a type's own icon) as the page shows them: an `<img>` that loads the
 * address the host gave, or, in a host whose page cannot load one by its address (`PageApi.picture`: a frame with no
 * network, such as an Orca plugin's page), what the host reads for that address.
 */
import { useEffect, useRef, useState } from 'react';
import { usePageEnv } from './env.tsx';

/** How far outside the view a thumbnail is read: about two rows of cards ahead of the scroll. */
const NEAR = '480px';

/** What was read for an address: nothing yet, a picture's address, or that there is none (`null`). */
type Read = { of: string; url: string | null } | null;

/** The address to show the picture of `src` at; null while the host reads it, and for none (`missing` is called then). */
export function usePictureAddress(src: string | null, missing?: () => void): string | null {
  const { api } = usePageEnv();
  const [read, setRead] = useState<Read>(null);
  const said = useRef(missing);
  said.current = missing;
  useEffect(() => {
    if (!api.picture || src === null) return;
    let live = true;
    void api.picture(src).then(
      (url) => {
        if (!live) return;
        setRead({ of: src, url });
        if (url === null) said.current?.();
      },
      () => live && said.current?.(),
    );
    return () => {
      live = false;
    };
  }, [api, src]);
  if (!api.picture) return src;
  return read !== null && read.of === src ? read.url : null;
}

interface ThumbnailProps {
  src: string;
  /** The one for the dark scheme. */
  dark: string | null;
  /** It does not load, or there is none. */
  onError(): void;
}

/** An artifact's thumbnail, loaded once it is near the view. */
export function Thumbnail(props: ThumbnailProps) {
  const { api } = usePageEnv();
  if (api.picture) return <ReadThumbnail {...props} />;
  const { src, dark, onError } = props;
  return (
    <picture>
      {dark && <source media="(prefers-color-scheme: dark)" srcSet={dark} />}
      <img src={src} alt="" draggable={false} loading="lazy" onError={onError} />
    </picture>
  );
}

function ReadThumbnail({ src, dark, onError }: ThumbnailProps) {
  const box = useRef<HTMLImageElement>(null);
  const [near, setNear] = useState(false);
  const inDark = usePrefersDark();
  // While a newer one is read, the one on screen stays.
  const [shown, setShown] = useState<string | null>(null);
  const url = usePictureAddress(near ? (inDark && dark ? dark : src) : null, onError);
  useEffect(() => {
    if (url !== null) setShown(url);
  }, [url]);
  useEffect(() => {
    if (near || !box.current) return;
    if (typeof IntersectionObserver === 'undefined') return setNear(true);
    const seen = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setNear(true), { rootMargin: NEAR });
    seen.observe(box.current);
    return () => seen.disconnect();
  }, [near]);
  return <img ref={box} {...(shown === null ? {} : { src: shown })} alt="" draggable={false} onError={onError} />;
}

/** Whether the system (or the app around the page) is in its dark scheme, kept current. */
function usePrefersDark(): boolean {
  const query = () => (typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null);
  const [dark, setDark] = useState(() => query()?.matches ?? false);
  useEffect(() => {
    const list = query();
    if (!list) return;
    const changed = () => setDark(list.matches);
    list.addEventListener('change', changed);
    return () => list.removeEventListener('change', changed);
  }, []);
  return dark;
}
