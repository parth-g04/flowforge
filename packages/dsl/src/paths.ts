import { applyLogic, getPath, isLogic, SUPPORTED_OPERATORS } from './jsonlogic.ts';

/**
 * Runtime data a step can read: `$.input.x`, `$.vars.y`, `$.steps.<id>.output.z`.
 * JSONLogic `var` uses the same object without the `$.` prefix (`{"var":"input.days"}`).
 */
export interface EvalContext {
  input: Record<string, unknown>;
  vars: Record<string, unknown>;
  steps: Record<string, { output: unknown }>;
}

export const PATH_RE = /^\$\.(input|vars|steps)(\.[A-Za-z0-9_-]+)*$/;

export function isPathRef(value: unknown): boolean {
  return typeof value === 'string' && PATH_RE.test(value);
}

/** Resolve "$.input.employee_id" against the context (undefined when absent). */
export function resolvePath(ctx: EvalContext, path: string): unknown {
  if (!isPathRef(path))
    throw new Error(`invalid path "${path}" (expected $.input.*, $.vars.* or $.steps.<id>.output.*)`);
  return getPath(ctx, path.slice(2));
}

/** Step ids referenced by `$.steps.<id>...` paths anywhere inside a value (for the validator). */
export function referencedSteps(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (typeof value === 'string') {
    const re = /\$\.steps\.([A-Za-z0-9_-]+)/g;
    for (let m = re.exec(value); m; m = re.exec(value)) out.add(m[1] as string);
  } else if (Array.isArray(value)) {
    value.forEach((v) => referencedSteps(v, out));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'var' && typeof v === 'string' && v.startsWith('steps.')) out.add(v.split('.')[1] as string);
      referencedSteps(v, out);
    }
  }
  return out;
}

const INTERP_RE = /\$\{\s*([^}]+?)\s*\}/g;

export interface TemplateOptions {
  /** Environment variables a definition may read via ${env.NAME} (allow-listed by the worker). */
  env?: Record<string, string | undefined>;
}

function interpolate(text: string, ctx: EvalContext, opts: TemplateOptions): string {
  return text.replace(INTERP_RE, (_match, expr: string) => {
    if (expr.startsWith('env.')) {
      const name = expr.slice(4);
      const value = opts.env?.[name];
      if (value === undefined) throw new Error(`environment variable ${name} is not available to workflows`);
      return value;
    }
    if (isPathRef(expr)) {
      const value = resolvePath(ctx, expr);
      if (value === undefined || value === null) return '';
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
    throw new Error(`unsupported template expression \${${expr}}`);
  });
}

/**
 * Resolve a step parameter: whole-string paths keep their JSON type ("$.input.days" -> 5),
 * strings with ${...} are interpolated, objects/arrays are resolved recursively.
 */
export function resolveTemplate(value: unknown, ctx: EvalContext, opts: TemplateOptions = {}): unknown {
  if (typeof value === 'string') {
    if (isPathRef(value)) return resolvePath(ctx, value);
    return value.includes('${') ? interpolate(value, ctx, opts) : value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveTemplate(v, ctx, opts));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveTemplate(v, ctx, opts);
    return out;
  }
  return value;
}

/** Is this value a JSONLogic rule with a supported operator? */
export function isRule(value: unknown): boolean {
  return isLogic(value) && SUPPORTED_OPERATORS.has(Object.keys(value)[0] as string);
}

/**
 * Evaluate a set_vars assignment: JSONLogic rule -> its result, "$.path" -> resolved value,
 * anything else -> literal (objects resolved recursively).
 */
export function evaluateValue(value: unknown, ctx: EvalContext): unknown {
  if (isRule(value)) return applyLogic(value, ctx);
  return resolveTemplate(value, ctx);
}
