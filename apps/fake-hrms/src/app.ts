import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

/** One externally visible side effect, keyed by the caller's Idempotency-Key. */
export interface Effect {
  seq: number;
  key: string;
  method: string;
  path: string;
  body: unknown;
  instanceId: string | null;
  stepId: string | null;
  at: string;
  response: { status: number; body: unknown };
}

export interface Fault {
  path: string;
  status: number;
  /** remaining injections; -1 = forever */
  times: number;
  /** true: perform the effect, then fail (simulates a lost acknowledgement). */
  afterEffect: boolean;
}

export interface FakeHrmsOptions {
  /** Probability of a transient 503 before doing anything (0..1). */
  failRate?: number;
  random?: () => number;
  /** Artificial latency per request in ms. */
  latencyMs?: number;
  /**
   * false = behave like a NAIVE external API that ignores Idempotency-Key (negative control for the
   * chaos test: shows the duplicates FlowForge's design prevents).
   */
  dedupe?: boolean;
}

export interface FakeHrms {
  server: Server;
  effects: Effect[];
  stats: { requests: number; replays: number; injectedFailures: number };
  faults: Fault[];
  listen(port?: number, host?: string): Promise<string>;
  close(): Promise<void>;
  reset(): void;
}

const KNOWN = new Set([
  '/employees',
  '/employees/delete',
  '/it/accounts',
  '/it/accounts/disable',
  '/laptops/order',
  '/laptops/cancel',
  '/payroll/enroll',
  '/payroll/events',
  '/leave-balance/deduct',
  '/leave-balance/restore',
  '/payments',
]);

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 1_000_000) reject(new Error('body too large'));
      else chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve(null);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

/**
 * The "external system" FlowForge calls. It behaves like a well-designed real API: every mutating
 * request MUST carry an Idempotency-Key; a repeated key replays the stored response instead of
 * repeating the effect. The effect ledger (/_admin/effects) is what the chaos test audits.
 */
export function createFakeHrms(opts: FakeHrmsOptions = {}): FakeHrms {
  const random = opts.random ?? Math.random;
  const effects: Effect[] = [];
  const byKey = new Map<string, Effect>();
  const balances = new Map<string, number>();
  const stats = { requests: 0, replays: 0, injectedFailures: 0 };
  let faults: Fault[] = [];
  let failRate = opts.failRate ?? 0;

  function business(path: string, body: Record<string, unknown>): { status: number; body: unknown } {
    const id = randomUUID();
    const employee = String(body.employee_id ?? body.email ?? '');
    switch (path) {
      case '/leave-balance/deduct': {
        const days = Number(body.days ?? 0);
        const current = balances.get(employee) ?? 20;
        if (days > current) return { status: 422, body: { error: 'insufficient leave balance', balance: current } };
        balances.set(employee, current - days);
        return { status: 200, body: { id, employee_id: employee, balance: current - days } };
      }
      case '/leave-balance/restore': {
        const current = balances.get(employee) ?? 20;
        balances.set(employee, current + Number(body.days ?? 0));
        return { status: 200, body: { id, employee_id: employee, balance: current + Number(body.days ?? 0) } };
      }
      default:
        return { status: path === '/employees' || path === '/payments' ? 201 : 200, body: { id, ok: true, path } };
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (req.method === 'GET' && (path === '/health' || path === '/ready')) return send(res, 200, { status: 'ok' });
    if (path.startsWith('/_admin/')) return admin(req, res, url);
    if (req.method === 'GET' && path.startsWith('/leave-balance/')) {
      const emp = decodeURIComponent(path.slice('/leave-balance/'.length));
      return send(res, 200, { employee_id: emp, balance: balances.get(emp) ?? 20 });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
    if (!KNOWN.has(path) && !path.startsWith('/chaos/')) return send(res, 404, { error: `unknown endpoint ${path}` });

    stats.requests += 1;
    // Half the latency before the effect, half after: a caller killed during the second half has
    // caused the effect but never sees the acknowledgement (the case idempotency keys exist for).
    const half = (opts.latencyMs ?? 0) / 2;
    if (half) await new Promise((r) => setTimeout(r, half));
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8)
      return send(res, 400, { error: 'Idempotency-Key header is required' });

    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      return send(res, 400, { error: (err as Error).message });
    }

    const existing = opts.dedupe === false ? undefined : byKey.get(key);
    if (existing) {
      if (existing.path !== path) return send(res, 422, { error: 'Idempotency-Key reused for a different operation' });
      stats.replays += 1;
      return send(res, existing.response.status, existing.response.body, { 'idempotent-replayed': 'true' });
    }

    const fault = faults.find((f) => f.path === path && f.times !== 0);
    if (fault && !fault.afterEffect) {
      if (fault.times > 0) fault.times -= 1;
      stats.injectedFailures += 1;
      return send(res, fault.status, { error: 'injected fault' });
    }
    if (failRate > 0 && random() < failRate) {
      stats.injectedFailures += 1;
      return send(res, 503, { error: 'transient failure (FAKE_HRMS_FAIL_RATE)' });
    }

    const response = business(path, (body && typeof body === 'object' ? body : {}) as Record<string, unknown>);
    // Only successful operations are effects; a 4xx business rejection is replayed but changes nothing.
    const effect: Effect = {
      seq: effects.length + 1,
      key,
      method: req.method,
      path,
      body,
      instanceId: typeof req.headers['x-flowforge-instance'] === 'string' ? req.headers['x-flowforge-instance'] : null,
      stepId: typeof req.headers['x-flowforge-step'] === 'string' ? req.headers['x-flowforge-step'] : null,
      at: new Date().toISOString(),
      response,
    };
    byKey.set(key, effect);
    if (response.status < 400) effects.push(effect);

    if (half) await new Promise((r) => setTimeout(r, half));
    if (fault && fault.afterEffect) {
      if (fault.times > 0) fault.times -= 1;
      stats.injectedFailures += 1;
      return send(res, fault.status, { error: 'injected fault after effect (lost ack)' });
    }
    return send(res, response.status, response.body);
  }

  async function admin(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname;
    if (req.method === 'GET' && path === '/_admin/effects') {
      const instance = url.searchParams.get('instance');
      return send(res, 200, instance ? effects.filter((e) => e.instanceId === instance) : effects);
    }
    if (req.method === 'GET' && path === '/_admin/stats') return send(res, 200, { ...stats, effects: effects.length });
    if (req.method === 'POST' && path === '/_admin/reset') {
      api.reset();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/_admin/faults') {
      const body = (await readBody(req)) as Partial<Fault> & { fail_rate?: number };
      if (typeof body.fail_rate === 'number') failRate = body.fail_rate;
      if (body.path)
        faults.push({
          path: body.path,
          status: body.status ?? 503,
          times: body.times ?? -1,
          afterEffect: body.afterEffect ?? false,
        });
      return send(res, 200, { faults, fail_rate: failRate });
    }
    if (req.method === 'DELETE' && path === '/_admin/faults') {
      faults = [];
      failRate = 0;
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not found' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => send(res, 500, { error: (err as Error).message }));
  });

  const api: FakeHrms = {
    server,
    effects,
    stats,
    get faults() {
      return faults;
    },
    set faults(f: Fault[]) {
      faults = f;
    },
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          const addr = server.address();
          resolve(`http://${host}:${typeof addr === 'object' && addr ? addr.port : port}`);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
    reset() {
      effects.length = 0;
      byKey.clear();
      balances.clear();
      stats.requests = 0;
      stats.replays = 0;
      stats.injectedFailures = 0;
      faults = [];
    },
  };
  return api;
}
