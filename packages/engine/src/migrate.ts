import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

/**
 * Minimal forward-only migrator. Files in db/migrations use node-pg-migrate's SQL format
 * ("-- Up Migration" / "-- Down Migration") and the same bookkeeping table (`pgmigrations`),
 * so `node-pg-migrate up --migration-file-language sql` works on the same database too.
 * See docs/DECISIONS.md ADR-004.
 */
export interface MigrationFile {
  name: string;
  up: string;
}

export function loadMigrations(dir: string): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => {
      const text = readFileSync(join(dir, file), 'utf8');
      const upStart = text.indexOf('-- Up Migration');
      const downStart = text.indexOf('-- Down Migration');
      const up = text.slice(upStart >= 0 ? upStart : 0, downStart >= 0 ? downStart : undefined);
      return { name: file.replace(/\.sql$/, ''), up };
    });
}

/** Stable fingerprint of the migration set (tests use it to name a template database). */
export function migrationsFingerprint(dir: string): string {
  const hash = createHash('sha256');
  for (const m of loadMigrations(dir)) hash.update(m.name).update(m.up);
  return hash.digest('hex').slice(0, 10);
}

export async function migrate(
  connectionString: string,
  dir: string,
  log: (msg: string) => void = () => undefined,
): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(7262016)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS pgmigrations (id serial PRIMARY KEY, name varchar(255) NOT NULL, run_on timestamp NOT NULL)',
    );
    const done = new Set(
      (await client.query<{ name: string }>('SELECT name FROM pgmigrations', [])).rows.map((r) => r.name),
    );
    for (const m of loadMigrations(dir)) {
      if (done.has(m.name)) continue;
      log(`applying ${m.name}`);
      await client.query('BEGIN');
      try {
        await client.query(m.up);
        await client.query('INSERT INTO pgmigrations (name, run_on) VALUES ($1, now())', [m.name]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${m.name} failed: ${(err as Error).message}`);
      }
      applied.push(m.name);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(7262016)').catch(() => undefined);
    await client.end();
  }
  return applied;
}

const ROLE_NAME_RE = /^[a-z_][a-z0-9_]{0,40}$/;

/**
 * Create (or update the password of) a LOGIN role that inherits a group role. Run by the
 * migrate script with passwords from the environment, so no secret lives in SQL files.
 */
export async function ensureLoginRole(
  connectionString: string,
  role: string,
  password: string,
  groups: string[],
): Promise<void> {
  for (const name of [role, ...groups]) if (!ROLE_NAME_RE.test(name)) throw new Error(`bad role name ${name}`);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const exists = (await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount;
    // Identifiers cannot be bound as parameters; names are validated above and the password is
    // escaped with quote_literal on the server side.
    const lit = (await client.query<{ q: string }>('SELECT quote_literal($1) AS q', [password])).rows[0]?.q ?? "''";
    if (exists) await client.query(`ALTER ROLE ${role} LOGIN NOBYPASSRLS PASSWORD ${lit}`);
    else await client.query(`CREATE ROLE ${role} LOGIN NOBYPASSRLS PASSWORD ${lit}`);
    for (const g of groups) await client.query(`GRANT ${g} TO ${role}`);
  } finally {
    await client.end();
  }
}
