/**
 * ISO-8601 duration parsing (subset used by workflows: weeks, days, hours, minutes, seconds).
 * Years/months are rejected on purpose: their length depends on the calendar, and SLA math must be exact.
 */
const DURATION_RE = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

export class DurationError extends Error {}

export function isDuration(value: unknown): value is string {
  return (
    typeof value === 'string' && value !== 'P' && value !== 'PT' && !value.endsWith('T') && DURATION_RE.test(value)
  );
}

/** Parse e.g. "PT48H", "P2D", "PT1M30S", "P1W" into milliseconds. */
export function parseDuration(value: string): number {
  if (!isDuration(value)) {
    throw new DurationError(`invalid ISO-8601 duration "${value}" (expected e.g. PT48H, P2D, PT30S)`);
  }
  const m = DURATION_RE.exec(value);
  if (!m) throw new DurationError(`invalid ISO-8601 duration "${value}"`);
  const [, w, d, h, min, s] = m;
  const num = (x: string | undefined): number => (x ? Number(x) : 0);
  return Math.round(
    num(w) * 7 * 86_400_000 + num(d) * 86_400_000 + num(h) * 3_600_000 + num(min) * 60_000 + num(s) * 1000,
  );
}

/** Human-friendly rendering for the UI ("2d 4h"). */
export function formatDurationMs(ms: number): string {
  const sign = ms < 0 ? '-' : '';
  let rest = Math.abs(Math.round(ms / 1000));
  const parts: string[] = [];
  const units: [string, number][] = [
    ['d', 86_400],
    ['h', 3_600],
    ['m', 60],
    ['s', 1],
  ];
  for (const [label, size] of units) {
    const n = Math.floor(rest / size);
    if (n > 0) parts.push(`${n}${label}`);
    rest -= n * size;
    if (parts.length === 2) break;
  }
  return sign + (parts.length ? parts.join(' ') : '0s');
}
