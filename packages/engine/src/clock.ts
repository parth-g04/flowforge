import type { Pool } from './db.ts';

/**
 * Injectable time source (AGENTS.md rule 6). Engine code never calls `new Date()` / `Date.now()`
 * directly for business time, so SLA/timer tests can move time deterministically.
 */
export interface Clock {
  now(): Date;
}

/** Real wall-clock time. */
export const systemClock: Clock = { now: () => new Date() };

/** Test clock: time only moves when the test says so. */
export class ManualClock implements Clock {
  private currentMs: number;

  constructor(start: Date = new Date('2026-01-05T09:00:00.000Z')) {
    this.currentMs = start.getTime();
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  advance(ms: number): void {
    this.currentMs += ms;
  }

  set(date: Date): void {
    this.currentMs = date.getTime();
  }
}

/**
 * Development clock shared by api + worker processes: system time plus an offset stored in
 * `ff_dev_clock`, refreshed periodically. Lets a demo "fast-forward 49 hours" to trigger an SLA
 * escalation without waiting (Phase 4). Only used when FF_DEV_CLOCK=true.
 */
export class DevOffsetClock implements Clock {
  private offsetMs = 0;
  private timer: NodeJS.Timeout | undefined;
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }

  get offset(): number {
    return this.offsetMs;
  }

  async refresh(): Promise<void> {
    const res = await this.pool.query<{ offset_ms: string }>('SELECT offset_ms FROM ff_dev_clock WHERE id = 1', []);
    const row = res.rows[0];
    this.offsetMs = row ? Number(row.offset_ms) : 0;
  }

  start(intervalMs = 1000): void {
    this.timer = setInterval(() => {
      this.refresh().catch(() => undefined);
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}

/** Persist a new offset (used by the dev endpoint and `pnpm clock advance PT49H`). */
export async function advanceDevClock(pool: Pool, deltaMs: number): Promise<number> {
  const res = await pool.query<{ offset_ms: string }>(
    'UPDATE ff_dev_clock SET offset_ms = offset_ms + $1, updated_at = now() WHERE id = 1 RETURNING offset_ms',
    [deltaMs],
  );
  return Number(res.rows[0]?.offset_ms ?? 0);
}

export async function resetDevClock(pool: Pool): Promise<void> {
  await pool.query('UPDATE ff_dev_clock SET offset_ms = 0, updated_at = now() WHERE id = 1', []);
}
