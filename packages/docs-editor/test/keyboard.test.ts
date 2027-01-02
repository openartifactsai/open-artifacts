/** Cards at a word, and the foot of the page, over an on-screen keyboard. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { cardTop, footLift } from '../src/app/keyboard.ts';

it('a card at a word ends above the keyboard, with its head in sight where it is taller than what shows', () => {
  const whole = { top: 0, bottom: 844 };
  assert.equal(cardTop(300, 180, whole), 300);
  assert.equal(cardTop(800, 180, whole), 664);
  // A phone; an iPad on its side, whose page the browser has moved up; the same with a row of tabs.
  assert.equal(cardTop(390, 180, { top: 0, bottom: 420 }), 240);
  assert.equal(cardTop(380, 180, { top: 171, bottom: 413 }), 233);
  assert.equal(cardTop(120, 180, { top: 0, bottom: 156 }), 8);
});

it('the foot of the page stands on a keyboard, and stays where it is without one or where hardly anything shows', () => {
  assert.equal(footLift({ cover: 382, room: 202, tight: false, up: true }), 382);
  assert.equal(footLift({ cover: 428, room: 156, tight: true, up: true }), 0);
  assert.equal(footLift({ cover: 0, room: 844, tight: false, up: false }), 0);
  // A doc shown in another page, its lower half scrolled out of sight.
  assert.equal(footLift({ cover: 300, room: 300, tight: false, up: false }), 0);
});
