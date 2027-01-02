import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { editingLabel } from '../src/lib/editing-label.ts';

describe('the chip over the artboard a peer edits', () => {
  it('names a person who has a name', () => {
    assert.equal(editingLabel('Ana'), 'Ana is editing');
  });
  it('says nothing for a peer named You', () => {
    assert.equal(editingLabel('You'), undefined);
  });
});
