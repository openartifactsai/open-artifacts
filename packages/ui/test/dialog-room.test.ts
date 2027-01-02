/** A dialog's room around an on-screen keyboard, and keeping the focused field in view. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { takePageCover } from '@openartifactsai/runtime/visible-room';
import { DIALOG_EDGE_PX, DIALOG_ROOM_MIN_PX, dialogPlacement, fieldScrollDelta, measureKeyboardRoom } from '../src/dialog-room.ts';

/** A window `height` px tall, its own viewport `shows` px of it, in a frame `frameTop` px down `outer`. */
function windowOf({ height, shows = height, offsetTop = 0, outer, frameTop = 0 }: { height: number; shows?: number; offsetTop?: number; outer?: Window; frameTop?: number }): Window {
  const view = {
    innerHeight: height,
    scrollY: 0,
    visualViewport: { height: shows, offsetTop, pageTop: offsetTop, scale: 1 },
    document: { compatMode: 'CSS1Compat', documentElement: { clientHeight: height } },
    frameElement: outer ? { getBoundingClientRect: () => ({ top: frameTop }) } : null,
    parent: outer as unknown,
  };
  view.parent ??= view;
  return view as unknown as Window;
}

describe('measureKeyboardRoom', () => {
  it('is what a window of its own shows over a keyboard', () => {
    assert.equal(measureKeyboardRoom(windowOf({ height: 800 })), null);
    assert.deepEqual(measureKeyboardRoom(windowOf({ height: 800, shows: 460, offsetTop: 40 })), { offset: 40, visible: 460 });
  });

  it('is known in a frame, whose own viewport stays full height', () => {
    const outer = windowOf({ height: 800, shows: 460 });
    assert.deepEqual(measureKeyboardRoom(windowOf({ height: 760, outer, frameTop: 40 })), { offset: 0, visible: 420 });
  });

  it('is known in a frame of another origin, where the page around it says what is covered', () => {
    const view = windowOf({ height: 630 });
    try {
      // Read on an iPad on its side: the keyboard just up, then the page moved up for the field.
      takePageCover({ top: 0, bottom: 428 });
      assert.deepEqual(measureKeyboardRoom(view), { offset: 0, visible: 202 });
      assert.ok(dialogPlacement(measureKeyboardRoom(view)), 'a dialog has room there');
      // The same with two tabs in Safari, whose row of tabs takes its part.
      const tabs = measureKeyboardRoom(windowOf({ height: 584 }));
      assert.deepEqual(tabs, { offset: 0, visible: 156 });
      assert.ok(dialogPlacement(tabs), 'and there');
      takePageCover({ top: 171, bottom: 217 });
      assert.deepEqual(measureKeyboardRoom(view), { offset: 171, visible: 242 });
      // The bar of keys an iPad shows for a keyboard of its own takes little.
      takePageCover({ top: 0, bottom: 60 });
      assert.equal(measureKeyboardRoom(view), null);
    } finally {
      takePageCover({});
    }
    assert.equal(measureKeyboardRoom(view), null);
  });
});

describe('dialogPlacement', () => {
  it('centres the dialog in what the keyboard leaves, clear of both safe areas', () => {
    const placed = dialogPlacement({ offset: 20, visible: 400 });
    assert.ok(placed);
    assert.match(placed.top, /^calc\(220px \+ calc\(8px \+ env\(safe-area-inset-top, 0px\)\) \/ 2 - max\(8px, env\(safe-area-inset-bottom, 0px\)\) \/ 2\)$/);
    assert.match(placed.maxHeight, /^calc\(400px - calc\(8px \+ env\(safe-area-inset-top, 0px\)\) - max\(8px, env\(safe-area-inset-bottom, 0px\)\)\)$/);
  });

  it('puts the top edge of one that grows down where the room starts', () => {
    const placed = dialogPlacement({ offset: 20, visible: 400 }, 'top');
    assert.equal(placed?.top, 'calc(20px + calc(8px + env(safe-area-inset-top, 0px)))');
    assert.equal(placed?.maxHeight, dialogPlacement({ offset: 20, visible: 400 })?.maxHeight);
  });

  it('leaves the dialog alone without a keyboard, or with too little room', () => {
    assert.equal(dialogPlacement(null), undefined);
    assert.equal(dialogPlacement({ offset: 0, visible: DIALOG_ROOM_MIN_PX - 1 }), undefined);
  });
});

describe('fieldScrollDelta', () => {
  const scroller = { top: 100, bottom: 300 };
  const none = { top: 0, bottom: 0 };

  it('scrolls a field below the room up into view, with a margin', () => {
    assert.equal(fieldScrollDelta(scroller, { top: 290, bottom: 320 }, none), 20 + DIALOG_EDGE_PX);
  });

  it('scrolls a field above the room down into view', () => {
    assert.equal(fieldScrollDelta(scroller, { top: 80, bottom: 110 }, none), -(20 + DIALOG_EDGE_PX));
  });

  it('counts the scroller’s scroll padding as covered', () => {
    assert.equal(fieldScrollDelta(scroller, { top: 250, bottom: 280 }, { top: 0, bottom: 40 }), 20 + DIALOG_EDGE_PX);
    assert.equal(fieldScrollDelta(scroller, { top: 120, bottom: 150 }, { top: 30, bottom: 0 }), -(10 + DIALOG_EDGE_PX));
  });

  it('never pushes the field’s other edge out of view', () => {
    assert.equal(fieldScrollDelta(scroller, { top: 110, bottom: 302 }, none), 2 + DIALOG_EDGE_PX);
    assert.equal(fieldScrollDelta(scroller, { top: 104, bottom: 310 }, none), 4);
    assert.equal(fieldScrollDelta(scroller, { top: 96, bottom: 297 }, none), -3);
    assert.equal(fieldScrollDelta(scroller, { top: 90, bottom: 310 }, none), 0);
  });

  it('leaves a field that shows already', () => {
    assert.equal(fieldScrollDelta(scroller, { top: 150, bottom: 200 }, none), 0);
  });
});
