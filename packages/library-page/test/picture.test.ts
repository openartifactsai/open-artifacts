/**
 * A card's picture: an `<img>` of the address the host gave, unless the host reads pictures itself (`PageApi.picture`, a
 * page in a frame with no network). React on the server; esbuild compiles .tsx as it is loaded.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import type { PageApi } from '../src/api.ts';

registerHooks({
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.tsx')) return next(url, context);
    const path = fileURLToPath(url);
    const { code } = transformSync(readFileSync(path, 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'esm', target: 'es2022', sourcefile: path });
    return { format: 'module', source: code, shortCircuit: true };
  },
});

describe('a thumbnail', () => {
  let drawn: (api: Partial<PageApi>, dark?: string | null) => string;

  before(async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { EnvProvider, EMPTY_SESSIONS } = await import('../src/env.tsx');
    const { translator } = await import('../src/i18n.ts');
    const { Thumbnail, usePictureAddress } = await import('../src/picture.tsx');
    const Icon = () => createElement('i', null, usePictureAddress('/icon?id=1') ?? 'none yet');
    drawn = (api, dark = null) =>
      renderToStaticMarkup(
        createElement(EnvProvider, {
          env: { t: translator(undefined), api: api as PageApi, sessions: EMPTY_SESSIONS },
          children: [createElement(Thumbnail, { key: 1, src: '/thumb?id=1&v=2', dark, onError() {} }), createElement(Icon, { key: 2 })] as never,
        }),
      );
  });

  it('is loaded by the browser from its address, late, with the dark one for the dark scheme', () => {
    assert.equal(drawn({}), '<picture><img src="/thumb?id=1&amp;v=2" alt="" draggable="false" loading="lazy"/></picture><i>/icon?id=1</i>');
    assert.match(drawn({}, '/thumb?id=1&v=2&scheme=dark'), /^<picture><source media="\(prefers-color-scheme: dark\)" srcSet="\/thumb\?id=1&amp;v=2&amp;scheme=dark"\/><img src="\/thumb\?id=1&amp;v=2"/);
  });

  it('where the host reads pictures, no address is given to the browser, and nothing is read before it is near the view', () => {
    const asked: string[] = [];
    const html = drawn({ picture: async (address) => (asked.push(address), 'blob:x') }, '/dark');
    assert.equal(html, '<img alt="" draggable="false"/><i>none yet</i>');
    assert.deepEqual(asked, []);
  });
});
