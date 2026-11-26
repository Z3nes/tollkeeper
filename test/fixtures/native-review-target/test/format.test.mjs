import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration } from '../src/index.mjs';

test('formats zero as 0s', () => {
  assert.equal(formatDuration(0), '0s');
});

test('leaves out zero components', () => {
  assert.equal(formatDuration(59), '59s');
  assert.equal(formatDuration(3605), '1h5s');
  assert.equal(formatDuration(5400), '1h30m');
  assert.equal(formatDuration(3661), '1h1m1s');
});

test('rejects values that are not non-negative safe integers', () => {
  for (const value of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '9', null]) {
    assert.throws(() => formatDuration(value), TypeError);
  }
});
