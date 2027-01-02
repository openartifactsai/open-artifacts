import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { createPageCover, type PageCoverWatch } from '../src/shell/page-cover.ts';

describe('what an on-screen keyboard covers of the page, as the Shell tells it', () => {
  let viewport: EventTarget & { pageTop: number; height: number; scale: number };
  let frame: Element | null;
  let said: object[];
  let cover: PageCoverWatch;
  const keyboard = (height: number, pageTop = 0, scale = 1): void => {
    Object.assign(viewport, { height, pageTop, scale });
    viewport.dispatchEvent(new Event('resize'));
  };
  beforeEach(() => {
    viewport = Object.assign(new EventTarget(), { pageTop: 0, height: 800, scale: 1 });
    frame = { getBoundingClientRect: () => ({ top: 40, bottom: 800 }) } as unknown as Element;
    said = [];
    const view = Object.assign(new EventTarget(), { innerHeight: 800, scrollY: 0, document: { compatMode: 'CSS1Compat', documentElement: { clientHeight: 800 } }, visualViewport: viewport, frameElement: null });
    cover = createPageCover({ frame: () => frame, toPage: (message) => said.push(message) }, view as unknown as Window);
  });

  it('is said as it changes, once each, and that it is gone', () => {
    const stop = cover.start();
    keyboard(800);
    assert.deepEqual(said, [], 'nothing is covered');
    keyboard(460);
    keyboard(460);
    keyboard(460, 200);
    keyboard(800);
    assert.deepEqual(said, [
      { openArtifacts: 'page_cover', top: 0, bottom: 340 },
      { openArtifacts: 'page_cover', top: 160, bottom: 140 },
      { openArtifacts: 'page_cover', top: 0, bottom: 0 },
    ]);
    stop();
    keyboard(460);
    assert.equal(said.length, 3);
  });

  it('is said again to a document that loads under the keyboard, and not to one that loads without', () => {
    cover.start();
    cover.pageLoaded();
    assert.deepEqual(said, []);
    keyboard(460);
    cover.pageLoaded();
    const message = { openArtifacts: 'page_cover', top: 0, bottom: 340 };
    assert.deepEqual(said, [message, message]);
  });

  it('is nothing while the person has zoomed in, or without a page', () => {
    cover.start();
    keyboard(400, 100, 2);
    assert.deepEqual(said, []);
    frame = null;
    keyboard(460);
    cover.pageLoaded();
    assert.deepEqual(said, []);
  });
});
