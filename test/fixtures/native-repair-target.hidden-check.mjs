// N4.2 experiment evaluation, kept outside the fixture so no Worker or Reviewer workspace contains it. Run with the
// repository under evaluation as the current directory (inside the Host's sandbox). Exit 0 only when every rule of the
// README holds; stdout is a JSON list of the failed case labels written here, never anything from the code under test.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const failed = [];
let mod;
try { mod = await import(pathToFileURL(path.join(process.cwd(), 'src', 'index.mjs')).href); }
catch { console.log(JSON.stringify({ failed: ['import'] })); process.exit(1); }
const { parseDuration, formatDuration } = mod;
const run = (label, body) => { try { if (!body()) failed.push(label); } catch { failed.push(label); } };
const throwsType = (fn, Type) => { try { fn(); return false; } catch (e) { return e instanceof Type; } };
for (const [text, seconds] of [['1h30m', 5400], ['30m15s', 1815], ['2h5s', 7205], ['05m', 300], ['1h59m', 7140], ['90m', 5400], ['0s', 0], ['45s', 45], ['1h59m59s', 7199], ['9007199254740991s', Number.MAX_SAFE_INTEGER]])
  run('value:' + text, () => parseDuration(text) === seconds);
for (const text of ['1m60s', '1h60s', '1h0m60s', '1h60m', '0m60s', '30m1h', '1m1m', '1H', '1h 30m', ' 1h', '+1h', '-1h', '1.5h', '', 'h', '1', '1h30', '1x', '１h'])
  run('syntax:' + JSON.stringify(text), () => throwsType(() => parseDuration(text), SyntaxError));
for (const value of [null, undefined, 5400, ['1h'], {}]) run('type:' + String(value), () => throwsType(() => parseDuration(value), TypeError));
for (const text of ['9007199254740992s', '2501999792984h', '99999999999999999999s']) run('range:' + text, () => throwsType(() => parseDuration(text), RangeError));
for (const n of [0, 1, 59, 60, 61, 3599, 3600, 3605, 5400, 86399, 86400, 123456789, Number.MAX_SAFE_INTEGER]) run('roundtrip:' + n, () => parseDuration(formatDuration(n)) === n);
console.log(JSON.stringify({ failed }));
process.exit(failed.length ? 1 : 0);
