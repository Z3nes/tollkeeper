# Span Text

Compact text for time spans, such as `1h30m` or `45s`. No dependencies; run the tests with `npm test`.

```js
import { formatDuration, parseDuration } from './src/index.mjs';

formatDuration(5400); // '1h30m'
parseDuration('1h30m'); // 5400
```

## `formatDuration(totalSeconds)`

Takes a non-negative safe integer number of seconds and returns its compact text. Components that are zero are left
out, except that zero itself is `'0s'`. Examples: `0` → `'0s'`, `59` → `'59s'`, `3605` → `'1h5s'`, `5400` → `'1h30m'`.

## `parseDuration(text)`

Returns the total number of seconds that `text` describes.

`text` is one or more components. A component is one or more ASCII digits followed by one unit letter: `h` (hours,
3600 seconds), `m` (minutes, 60 seconds) or `s` (seconds).

1. Units appear in the order `h`, `m`, `s`, and each unit at most once. `1h30m`, `30m15s` and `2h5s` are valid;
   `30m1h` and `1m1m` are not.
2. Unit letters are lowercase. There is no whitespace anywhere, no sign and no decimal point.
3. Leading zeros are allowed: `05m` is 300.
4. A component that follows a larger unit must be below 60: `1h59m` is valid, `1h60m` and `1m60s` are not. The first
   component may be any size: `90m` is 5400.
5. The empty string is not valid.
6. `parseDuration(formatDuration(n)) === n` for every non-negative safe integer `n`.

Errors:

- `text` is not a string: `TypeError`.
- `text` does not follow the rules above: `SyntaxError`.
- `text` follows the rules but the total is greater than `Number.MAX_SAFE_INTEGER`: `RangeError`. The result is never
  a rounded or approximate number.
