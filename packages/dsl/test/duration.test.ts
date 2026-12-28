import { describe, expect, it } from 'vitest';
import { DurationError, formatDurationMs, isDuration, parseDuration } from '../src/duration.ts';

describe('ISO-8601 durations', () => {
  it.each([
    ['PT48H', 48 * 3_600_000],
    ['P2D', 2 * 86_400_000],
    ['PT1M30S', 90_000],
    ['P1W', 7 * 86_400_000],
    ['P1DT12H', 36 * 3_600_000],
    ['PT0.5S', 500],
  ])('parses %s', (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(['', 'P', 'PT', '48H', 'P1Y', 'P1M', 'PT-1H', 'P1DT'])('rejects "%s"', (text) => {
    expect(isDuration(text)).toBe(false);
    expect(() => parseDuration(text)).toThrow(DurationError);
  });

  it('formats milliseconds for humans', () => {
    expect(formatDurationMs(90_000)).toBe('1m 30s');
    expect(formatDurationMs(50 * 3_600_000)).toBe('2d 2h');
    expect(formatDurationMs(-3_600_000)).toBe('-1h');
    expect(formatDurationMs(0)).toBe('0s');
  });
});
