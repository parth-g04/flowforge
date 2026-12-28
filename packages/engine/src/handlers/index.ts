import { applyLogic, evaluateValue, truthy } from '@flowforge/dsl';
import { withTenantTx } from '../db.ts';
import { PermanentError } from '../types.ts';
import { createAiExtractHandler, type AiClient } from './ai.ts';
import { createEmailHandler, type EmailTransport } from './email.ts';
import { createHttpHandler } from './http.ts';
import type { HandlerContext, HandlerResult, StepHandler } from './types.ts';

export * from './ai.ts';
export * from './email.ts';
export * from './http.ts';
export * from './types.ts';
export { EMAIL_TEMPLATES } from './templates.ts';

export interface HandlerDeps {
  env: Record<string, string | undefined>;
  allowedHosts: string[];
  email: EmailTransport;
  ai: AiClient;
  filesDir: string;
}

async function conditionHandler(ctx: HandlerContext): Promise<HandlerResult> {
  if (ctx.step.type !== 'condition') throw new PermanentError('not a condition');
  const value = applyLogic(ctx.step.expr, ctx.data);
  return { output: { result: truthy(value), value: value ?? null } };
}

async function setVarsHandler(ctx: HandlerContext): Promise<HandlerResult> {
  if (ctx.step.type !== 'set_vars') throw new PermanentError('not set_vars');
  const vars: Record<string, unknown> = {};
  for (const [name, expr] of Object.entries(ctx.step.vars)) vars[name] = evaluateValue(expr, ctx.data) ?? null;
  return { output: { vars } };
}

async function lookupEmail(ctx: HandlerContext, ref: string): Promise<string | undefined> {
  if (!ref) return undefined;
  const row = await withTenantTx(ctx.pool, ctx.tenantId, (tx) =>
    tx.maybeOne<{ email: string }>('SELECT email FROM users WHERE id::text = $1 OR lower(email) = lower($1) LIMIT 1', [
      ref,
    ]),
  );
  return row?.email;
}

/** Handler registry: step type -> handler (the worker looks handlers up here). */
export function createHandlers(deps: HandlerDeps): Record<string, StepHandler> {
  return {
    condition: conditionHandler,
    set_vars: setVarsHandler,
    http: createHttpHandler({ env: deps.env, allowedHosts: deps.allowedHosts }),
    email: createEmailHandler(deps.email, lookupEmail),
    ai_extract: createAiExtractHandler(deps.ai, deps.filesDir),
  };
}
