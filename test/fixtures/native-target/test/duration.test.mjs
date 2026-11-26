import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration } from '../src/index.mjs';

test('formats zero elapsed seconds', () => {
  assert.equal(formatDuration(0), '00:00');
});

test('pads single-digit seconds', () => {
  assert.equal(formatDuration(9), '00:09');
});

test('preserves two-digit seconds', () => {
  assert.equal(formatDuration(42), '00:42');
});

test('formats elapsed time spanning multiple minutes', () => {
  assert.equal(formatDuration(125), '02:05');
});

test('rejects invalid durations', () => {
  for (const value of [-1, 1.5, NaN, Infinity, '9', null, undefined]) {
    assert.throws(() => formatDuration(value), TypeError);
  }
});
