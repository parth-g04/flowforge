import pg from 'pg';

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Create a connection pool. Each service connects with its own least-privilege login role. */
export function createPool(connectionString: string, max = 10, applicationName = 'flowforge'): Pool {
  const pool = new pg.Pool({ connectionString, max, application_name: applicationName, idleTimeoutMillis: 30_000 });
  // An idle client erroring (e.g. DB restart) must not crash the process; the next checkout reconnects.
  pool.on('error', () => undefined);
  return pool;
}

/**
 * A transaction handle. Wraps a pooled client so callers can only run parameterised SQL
 * inside the transaction that withTenantTx opened.
 */
export class Tx {
  private readonly client: PoolClient;
  /** Callbacks run only if the transaction commits (metrics, notifications). */
  readonly committed: (() => void)[] = [];
  constructor(client: PoolClient) {
    this.client = client;
  }

  /** Defer a side effect (e.g. a metric increment) until COMMIT succeeds; dropped on rollback/retry. */
  afterCommit(fn: () => void): void {
    this.committed.push(fn);
  }

  /** Run a parameterised statement and return its rows. */
  async query<R>(sql: string, params: readonly unknown[] = []): Promise<R[]> {
    const res = await this.client.query(sql, [...params]);
    return res.rows as R[];
  }

  /** Exactly one row expected; throws otherwise. */
  async one<R>(sql: string, params: readonly unknown[] = []): Promise<R> {
    const rows = await this.query<R>(sql, params);
    if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}`);
    return rows[0] as R;
  }

  async maybeOne<R>(sql: string, params: readonly unknown[] = []): Promise<R | undefined> {
    const rows = await this.query<R>(sql, params);
    return rows[0];
  }

  /** Run a statement and return the affected row count. */
  async exec(sql: string, params: readonly unknown[] = []): Promise<number> {
    const res = await this.client.query(sql, [...params]);
    return res.rowCount ?? 0;
  }
}

export class TenantContextError extends Error {}

/**
 * The ONLY way api/worker code touches tenant data (AGENTS.md rule 1).
 * `set_config('app.tenant_id', $1, true)` is the parameterisable form of `SET LOCAL`: the setting
 * dies with the transaction, so a pooled connection can never leak one tenant's context to the
 * next request. RLS policies compare every row's tenant_id with this setting.
 */
export async function withTenantTx<T>(pool: Pool, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!isUuid(tenantId)) throw new TenantContextError(`invalid tenant id: ${String(tenantId)}`);
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const tx = new Tx(client);
    const result = await fn(tx);
    await client.query('COMMIT');
    for (const cb of tx.committed) cb();
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/**
 * Transaction WITHOUT tenant context, for the few SECURITY DEFINER queue functions
 * (claim, reaper, due timers, stats). RLS makes every tenant table look empty here.
 */
export async function withSystemTx<T>(pool: Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const tx = new Tx(client);
    const result = await fn(tx);
    await client.query('COMMIT');
    for (const cb of tx.committed) cb();
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/** Postgres error helper: SQLSTATE code of a driver error, if any. */
export function pgErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}
