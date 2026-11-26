import { durationParts } from './duration.mjs';
import { padTwo } from './padding.mjs';

export function formatDuration(totalSeconds) {
  if (!Number.isInteger(totalSeconds) || totalSeconds < 0) {
    throw new TypeError('Expected a non-negative whole number of seconds.');
  }
  const { minutes, seconds } = durationParts(totalSeconds);
  return `${padTwo(minutes)}:${padTwo(seconds)}`;
}
