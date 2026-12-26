/**
 * One of the gallery's pictures. Only ever a `marketplaces.image` route of the daemon's (`imageQuery` checks it): on
 * the daemon's own page the `<img>` loads the route itself (`SettingsApi.imageUrl`); on another host's page the route
 * is asked with `as=json` through the host and the `data:` URL it answers is shown. The page never asks a
 * marketplace's host for anything.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { SettingsApi } from '../api.ts';
import { useSettings } from '../settings/shared.tsx';
import { imageQuery, imageRoute } from './logic.ts';

/** The `data:` URLs read through a host, by route: a picture is asked once while the page is open. */
const read = new Map<string, Promise<string | null>>();
/** The most pictures kept: a screen of cards, and a few templates' pages gone through. */
const READ_MAX = 240;

/** The address to show a route's picture at: the host's own, or a `data:` URL read through it; null for none. */
export function imageSource(api: SettingsApi, route: string): string | Promise<string | null> | null {
  const q = imageQuery(route);
  if (!q) return null;
  const clean = imageRoute(q);
  if (api.imageUrl) return api.imageUrl(clean);
  let pending = read.get(clean);
  if (!pending) {
    if (read.size >= READ_MAX) read.delete(read.keys().next().value!);
    pending = api.call<{ type?: unknown; dataUrl?: unknown }>('marketplaces.image', { query: { ...q, as: 'json' } }).then(
      // Only a picture's data: URL: anything else is not shown.
      (answer) => (typeof answer?.dataUrl === 'string' && /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,/.test(answer.dataUrl) ? answer.dataUrl : null),
      () => null,
    );
    read.set(clean, pending);
    // A failure may be the network's: asked again the next time it is shown.
    void pending.then((url) => url === null && read.get(clean) === pending && read.delete(clean));
  }
  return pending;
}

/** The picture of `route`, or `fallback` while it loads and when it cannot be shown. */
export function GalleryImage({ route, alt, className, fallback = null }: { route: string; alt: string; className?: string; fallback?: ReactNode }) {
  const { api } = useSettings();
  const [src, setSrc] = useState<string | null>(() => {
    const now = imageSource(api, route);
    return typeof now === 'string' ? now : null;
  });
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    const now = imageSource(api, route);
    if (now === null || typeof now === 'string') {
      setSrc(now);
      return;
    }
    let live = true;
    setSrc(null);
    void now.then((url) => live && setSrc(url));
    return () => {
      live = false;
    };
  }, [api, route]);
  if (!src || failed) return <>{fallback}</>;
  return <img className={className} src={src} alt={alt} loading="lazy" decoding="async" draggable={false} referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

/**
 * The pictures of `routes` that have loaded, by route, each at the address to show it at: loaded while `on` (a card the
 * pointer is over, a template looked at), and kept from then on, so the page can go from one to the next at once.
 */
export function useLoadedPictures(routes: readonly string[], on: boolean): ReadonlyMap<string, string> {
  const { api } = useSettings();
  const [loaded, setLoaded] = useState<ReadonlyMap<string, string>>(() => new Map());
  // The images themselves, held so the browser keeps them ready; null while an address is asked for.
  const asked = useRef(new Map<string, HTMLImageElement | null>());
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const key = routes.join(' ');
  useEffect(() => {
    if (!on) return;
    for (const route of routes) {
      if (asked.current.has(route)) continue;
      asked.current.set(route, null);
      void Promise.resolve(imageSource(api, route)).then((src) => {
        if (!live.current) return;
        // One that could not be read is asked for again the next time these are wanted.
        if (!src) return void asked.current.delete(route);
        const image = new Image();
        image.referrerPolicy = 'no-referrer';
        image.onload = () => live.current && setLoaded((was) => new Map(was).set(route, src));
        image.onerror = () => asked.current.delete(route);
        image.src = src;
        asked.current.set(route, image);
      });
    }
  }, [api, key, on]);
  return loaded;
}
