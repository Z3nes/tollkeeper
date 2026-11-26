export function parseDuration(text) {
  if (typeof text !== 'string') {
    throw new TypeError('parseDuration expects a string.');
  }
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text);
  if (text === '' || match === null) {
    throw new SyntaxError(`Invalid duration: ${JSON.stringify(text)}`);
  }
  const [, hours, minutes, seconds] = match;
  // Rule 4: a component that follows a larger unit must be below 60.
  if (hours !== undefined && minutes !== undefined && BigInt(minutes) >= 60n) {
    throw new SyntaxError(`Minutes must be below 60 after hours: ${JSON.stringify(text)}`);
  }
  let total = 0n;
  if (hours !== undefined) total += BigInt(hours) * 3600n;
  if (minutes !== undefined) total += BigInt(minutes) * 60n;
  if (seconds !== undefined) total += BigInt(seconds);
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`Duration exceeds Number.MAX_SAFE_INTEGER seconds: ${JSON.stringify(text)}`);
  }
  return Number(total);
}
