/**
 * The questions the command line asks at a terminal (`Share it? [y/N]`): what is typed there is the answer.
 *
 * Every other test answers through `runCli`'s own `ask`, so this is the one that reads a typed line.
 */

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { askAtTerminal } from '../src/bin/cli-main.ts';

/** The answer to a question when `typed` arrives at the terminal, which then closes if `closes`. */
function answerTo(typed: string, closes = false): Promise<string> {
  const input = new PassThrough();
  const answer = askAtTerminal('Share it? [y/N] ', input, new PassThrough());
  input.write(typed);
  if (closes) input.end();
  return answer;
}

test('the line typed at a [y/N] question is the answer', async () => {
  assert.equal(await answerTo('y\n'), 'y');
  assert.equal(await answerTo('yes\r\n'), 'yes');
  assert.equal(await answerTo('n\n'), 'n');
  assert.equal(await answerTo('\n'), '');
});

test('a terminal that closes without a line gives an empty answer, which is no yes', async () => {
  assert.equal(await answerTo('', true), '');
});
