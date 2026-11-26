import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDuration } from '../src/index.mjs';

test('parses the README example', () => {
  assert.equal(parseDuration('1h30m'), 5400);
});
