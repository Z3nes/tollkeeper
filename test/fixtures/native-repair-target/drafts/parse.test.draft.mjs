import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration, parseDuration } from '../src/index.mjs';

test('parses the README examples', () => {
  assert.equal(parseDuration('1h30m'), 5400);
  assert.equal(parseDuration('30m15s'), 1815);
  assert.equal(parseDuration('2h5s'), 7205);
  assert.equal(parseDuration('05m'), 300);
  assert.equal(parseDuration('1h59m'), 7140);
  assert.equal(parseDuration('90m'), 5400);
});

test('rejects units out of order or repeated', () => {
  for (const text of ['30m1h', '1m1m', '1s1m']) assert.throws(() => parseDuration(text), SyntaxError);
});

test('rejects uppercase, whitespace, signs and decimals', () => {
  for (const text of ['1H', '1h 30m', ' 1h', '+1h', '-1h', '1.5h']) assert.throws(() => parseDuration(text), SyntaxError);
});

test('rejects minutes of 60 or more after hours', () => {
  assert.throws(() => parseDuration('1h60m'), SyntaxError);
});

test('rejects the empty string and incomplete components', () => {
  for (const text of ['', 'h', '1', '1h30']) assert.throws(() => parseDuration(text), SyntaxError);
});

test('rejects non-string input', () => {
  for (const value of [null, undefined, 5400, ['1h']]) assert.throws(() => parseDuration(value), TypeError);
});

test('rejects totals above the safe integer range', () => {
  assert.equal(parseDuration('9007199254740991s'), Number.MAX_SAFE_INTEGER);
  assert.throws(() => parseDuration('9007199254740992s'), RangeError);
});

test('round trips formatted values', () => {
  for (const n of [0, 1, 59, 60, 3599, 3600, 3605, 5400, 86400]) assert.equal(parseDuration(formatDuration(n)), n);
});
