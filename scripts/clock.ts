/**
 * Dev clock CLI (Phase 4 demo): `pnpm clock advance PT49H` | `pnpm clock reset` | `pnpm clock show`.
 * Requires FF_DEV_CLOCK=true on api + worker so they read the shared offset.
 */
import { parseDuration } from '@flowforge/dsl';
import { advanceDevClock, createPool, resetDevClock } from '@flowforge/engine';
import { loadEnvFile } from './env.ts';

loadEnvFile();
const pool = createPool(process.env.API_DATABASE_URL ?? process.env.DATABASE_URL ?? '', 1, 'flowforge-clock');
const [cmd = 'show', arg] = process.argv.slice(2);
if (cmd === 'advance') {
  if (!arg) throw new Error('usage: pnpm clock advance PT49H');
  const offset = await advanceDevClock(pool, parseDuration(arg));
  console.log(
    `dev clock offset is now ${offset} ms (${(offset / 3_600_000).toFixed(1)} h); business time = ${new Date(Date.now() + offset).toISOString()}`,
  );
} else if (cmd === 'reset') {
  await resetDevClock(pool);
  console.log('dev clock reset');
} else {
  const res = await pool.query<{ offset_ms: string }>('SELECT offset_ms FROM ff_dev_clock WHERE id = 1');
  const offset = Number(res.rows[0]?.offset_ms ?? 0);
  console.log(`offset ${offset} ms; business time = ${new Date(Date.now() + offset).toISOString()}`);
}
await pool.end();
