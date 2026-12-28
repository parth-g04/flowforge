import { parseDuration, resolveTemplate } from '@flowforge/dsl';
import { PermanentError, RetryableError } from '../types.ts';
import type { HandlerContext, HandlerResult } from './types.ts';

export interface HttpHandlerOptions {
  /** Env vars definitions may read via ${env.NAME}. */
  env: Record<string, string | undefined>;
  /** SSRF guard: hostnames http steps may call. Empty = allow all (not recommended). */
  allowedHosts: string[];
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429]);

/**
 * http step: resolves url/body templates, always sends the Idempotency-Key header, and classifies
 * failures: network errors, timeouts, 5xx and 408/409/425/429 are retried; other 4xx fail the step.
 */
export function createHttpHandler(opts: HttpHandlerOptions) {
  return async (ctx: HandlerContext): Promise<HandlerResult> => {
    const step = ctx.step;
    if (step.type !== 'http') throw new PermanentError(`http handler got ${step.type}`);
    const url = String(resolveTemplate(step.url, ctx.data, { env: opts.env }));
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new PermanentError(`invalid url ${url}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      throw new PermanentError(`protocol ${parsed.protocol} not allowed`);
    if (opts.allowedHosts.length && !opts.allowedHosts.includes(parsed.hostname)) {
      throw new PermanentError(`host ${parsed.hostname} is not in FF_HTTP_ALLOWED_HOSTS`);
    }
    const body = step.body === undefined ? undefined : resolveTemplate(step.body, ctx.data, { env: opts.env });
    const headers: Record<string, string> = {
      ...(resolveTemplate(step.headers ?? {}, ctx.data, { env: opts.env }) as Record<string, string>),
      'Idempotency-Key': ctx.idempotencyKey,
      'X-FlowForge-Instance': ctx.instanceId,
      'X-FlowForge-Step': ctx.stepId,
      'X-FlowForge-Attempt': String(ctx.attempt),
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const timeoutMs = step.timeout ? parseDuration(step.timeout) : 15_000;
    let res: Response;
    try {
      res = await fetch(url, {
        method: step.method,
        headers,
        body: body === undefined || step.method === 'GET' ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (err) {
      throw new RetryableError(`request to ${parsed.host} failed: ${(err as Error).message}`);
    }
    const text = await res.text();
    let responseBody: unknown = text;
    try {
      responseBody = text ? JSON.parse(text) : null;
    } catch {
      responseBody = text.slice(0, 2000);
    }
    const input = { method: step.method, url, body: body ?? null };
    if (res.ok) return { input, output: { status: res.status, body: responseBody } };
    const msg = `${step.method} ${parsed.pathname} -> HTTP ${res.status}`;
    if (res.status >= 500 || RETRYABLE_STATUS.has(res.status)) throw new RetryableError(msg);
    throw new PermanentError(
      `${msg}: ${typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody)}`,
    );
  };
}
