import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { connectShell } from '../src/shell.ts';
import { frameCover, keyboardRoom, takePageCover, visibleRoom, watchVisibleRoom } from '../src/visible-room.ts';

interface Fake {
  innerHeight: number;
  /** The height of the page's own window, when it is not `innerHeight`. */
  clientHeight?: number;
  scrollY?: number;
  viewport?: { pageTop?: number; height: number; scale?: number };
  /** Where the frame it is in starts in the window around it. */
  frameTop?: number;
}

/** Windows framed in one another, the outermost first; returns the innermost. */
function windows(...fakes: Fake[]): { view: Window; viewports: EventTarget[] } {
  const viewports: EventTarget[] = [];
  let outer: Window | null = null;
  for (const { innerHeight, clientHeight = innerHeight, scrollY = 0, viewport, frameTop } of fakes) {
    const visualViewport = Object.assign(new EventTarget(), { pageTop: scrollY, height: innerHeight, scale: 1, ...viewport });
    viewports.push(visualViewport);
    const frameElement = outer && { getBoundingClientRect: () => ({ top: frameTop ?? 0 }) };
    const document = { compatMode: 'CSS1Compat', documentElement: { clientHeight } };
    const view = Object.assign(new EventTarget(), { innerHeight, scrollY, visualViewport, frameElement, document, parent: outer as unknown });
    view.parent ??= view;
    outer = view as unknown as Window;
  }
  return { view: outer!, viewports };
}

describe('what shows of a window over an on-screen keyboard', () => {
  it('is the whole window without one', () => {
    assert.deepEqual(visibleRoom(windows({ innerHeight: 800 }).view), { top: 0, bottom: 800 });
  });

  it('ends at the keyboard in a frame, whose own viewport is still full height', () => {
    const { view } = windows({ innerHeight: 800, viewport: { height: 460 } }, { innerHeight: 760, frameTop: 40 });
    assert.deepEqual(visibleRoom(view), { top: 0, bottom: 420 });
  });

  it('moves down with a page the browser has moved up for the field being typed in', () => {
    const moved = windows({ innerHeight: 800, viewport: { pageTop: 300, height: 460 } }, { innerHeight: 760, frameTop: 40 });
    assert.deepEqual(visibleRoom(moved.view), { top: 260, bottom: 720 });
    // Safari scrolls the page for it: numbers read on an iPhone on its side.
    const scrolled = windows({ innerHeight: 137, scrollY: 193, viewport: { pageTop: 193, height: 42 } }, { innerHeight: 290, frameTop: -153 });
    assert.deepEqual(visibleRoom(scrolled.view), { top: 153, bottom: 195 });
  });

  it('is not changed by a pinch zoom', () => {
    assert.deepEqual(visibleRoom(windows({ innerHeight: 800, viewport: { pageTop: 100, height: 400, scale: 2 } }).view), { top: 0, bottom: 800 });
  });

  it('is asked for with a keyboard alone by what makes room for one', () => {
    assert.equal(keyboardRoom(windows({ innerHeight: 800 }).view), null);
    // An editor shown as an embed, its lower half below the window of the page around it.
    assert.equal(keyboardRoom(windows({ innerHeight: 800 }, { innerHeight: 600, frameTop: 500 }).view), null);
    assert.deepEqual(keyboardRoom(windows({ innerHeight: 800, viewport: { height: 460 } }, { innerHeight: 760, frameTop: 40 }).view), { top: 0, bottom: 420 });
  });

  it('tells of a change in any window around, until it is stopped', () => {
    const { view, viewports } = windows({ innerHeight: 800 }, { innerHeight: 760 });
    const controller = new AbortController();
    let calls = 0;
    watchVisibleRoom(() => calls++, controller.signal, view);
    viewports[0]!.dispatchEvent(new Event('resize'));
    viewports[0]!.dispatchEvent(new Event('scroll'));
    view.dispatchEvent(new Event('resize'));
    assert.equal(calls, 3);
    controller.abort();
    viewports[0]!.dispatchEvent(new Event('resize'));
    assert.equal(calls, 3);
  });
});

describe('what shows of a window in a frame of another origin', () => {
  const SHELL = 'https://artifacts.example';
  const realWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const realLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');

  /** A page in a phone's Shell, whose window it cannot read: full height, and the frame 40 px from its top. */
  function onSite(): { view: Window; says(data: object, from?: { origin?: string; source?: unknown }): void } {
    const { view } = windows({ innerHeight: 800, viewport: { height: 460 } }, { innerHeight: 760, frameTop: 40 });
    const parent = { postMessage: () => {} };
    Object.defineProperty(view, 'frameElement', { get: () => { throw new Error('cross-origin'); } });
    Object.defineProperty(view, 'parent', { value: parent });
    Object.defineProperty(globalThis, 'window', { value: view, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: { href: `https://art-1.example/docs/?open_artifacts_shell=${encodeURIComponent(SHELL)}` }, configurable: true });
    return {
      view,
      says: (data, from = {}) => void view.dispatchEvent(Object.assign(new Event('message'), { origin: SHELL, source: parent, ...from, data })),
    };
  }

  afterEach(() => {
    takePageCover({});
    for (const [name, real] of [['window', realWindow], ['location', realLocation]] as const) {
      if (real) Object.defineProperty(globalThis, name, real);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  it('is what its Shell says is not covered, and all of it until the Shell says so', () => {
    const { view, says } = onSite();
    const shell = connectShell();
    assert.deepEqual(visibleRoom(view), { top: 0, bottom: 760 });
    says({ openArtifacts: 'page_cover', top: 0, bottom: 340 });
    assert.deepEqual(visibleRoom(view), { top: 0, bottom: 420 });
    says({ openArtifacts: 'page_cover', top: 260, bottom: 40 });
    assert.deepEqual(visibleRoom(view), { top: 260, bottom: 720 });
    assert.deepEqual(keyboardRoom(view), { top: 260, bottom: 720 });
    says({ openArtifacts: 'page_cover', top: 0, bottom: 0 });
    assert.deepEqual(visibleRoom(view), { top: 0, bottom: 760 });
    assert.equal(keyboardRoom(view), null);
    shell?.dispose();
  });

  it('tells of what the Shell says, until it is stopped', () => {
    const { view, says } = onSite();
    const shell = connectShell();
    const controller = new AbortController();
    const seen: number[] = [];
    watchVisibleRoom(() => seen.push(visibleRoom(view).bottom), controller.signal, view);
    says({ openArtifacts: 'page_cover', top: 0, bottom: 340 });
    assert.deepEqual(seen, [420]);
    controller.abort();
    says({ openArtifacts: 'page_cover', top: 0, bottom: 0 });
    assert.deepEqual(seen, [420]);
    shell?.dispose();
  });

  it('takes the word of its Shell alone, and only lengths from it', () => {
    const { view, says } = onSite();
    const shell = connectShell();
    const covered = { openArtifacts: 'page_cover', top: 0, bottom: 340 };
    for (const [data, from] of [
      [covered, { origin: 'https://elsewhere.example' }],
      [covered, { source: {} }],
      [{ openArtifacts: 'page_cover', top: -50, bottom: '340' }, {}],
      [{ openArtifacts: 'page_cover', top: Number.NaN, bottom: Number.POSITIVE_INFINITY }, {}],
    ] as const) {
      says(data, from);
      assert.deepEqual(visibleRoom(view), { top: 0, bottom: 760 }, JSON.stringify({ data, from }));
    }
    shell?.dispose();
  });
});

describe('what is covered of a frame', () => {
  const frame = (top: number, bottom: number): Element => ({ getBoundingClientRect: () => ({ top, bottom }) }) as unknown as Element;

  it('is nothing without a keyboard, and its foot with one', () => {
    assert.deepEqual(frameCover(frame(40, 800), windows({ innerHeight: 800 }).view), { top: 0, bottom: 0 });
    assert.deepEqual(frameCover(frame(40, 800), windows({ innerHeight: 800, viewport: { height: 460 } }).view), { top: 0, bottom: 340 });
  });

  it('is nothing of a frame that is partly out of sight without a keyboard', () => {
    // A Shell shown as an embed, its lower half below the window of the page around it.
    const { view } = windows({ innerHeight: 800 }, { innerHeight: 600, frameTop: 500 });
    assert.deepEqual(frameCover(frame(0, 600), view), { top: 0, bottom: 0 });
    // A scroll bar at the foot of the page around it takes some of its viewport too.
    const scrolls = windows({ innerHeight: 800, viewport: { height: 783 } }, { innerHeight: 600, frameTop: 500 });
    assert.deepEqual(frameCover(frame(0, 600), scrolls.view), { top: 0, bottom: 0 });
    const under = windows({ innerHeight: 800, viewport: { height: 460 } }, { innerHeight: 600, frameTop: 100 });
    assert.deepEqual(frameCover(frame(0, 600), under.view), { top: 0, bottom: 240 });
  });

  it('is its top too where the browser moved the page up for the field being typed in', () => {
    assert.deepEqual(frameCover(frame(40, 800), windows({ innerHeight: 800, viewport: { pageTop: 300, height: 460 } }).view), { top: 260, bottom: 40 });
    // Safari scrolls the page for it: numbers read on an iPhone on its side.
    assert.deepEqual(frameCover(frame(-153, 137), windows({ innerHeight: 137, scrollY: 193, viewport: { pageTop: 193, height: 42 } }).view), { top: 153, bottom: 95 });
  });

  it('is still told of when Safari has moved the page up so far that its window is hardly taller than what shows', () => {
    // It takes the way the page moved off `innerHeight`: numbers read on an iPhone, a comment written low on a board.
    const { view } = windows({ innerHeight: 469, clientHeight: 796, scrollY: 327, viewport: { pageTop: 327, height: 447 } });
    assert.deepEqual(frameCover(frame(-279, 469), view), { top: 279, bottom: 22 });
  });
});
