/**
 * A small, dependency-free JSONLogic evaluator (https://jsonlogic.com) — the ONLY expression
 * language in FlowForge (AGENTS.md rule 2: no eval / new Function / vm).
 *
 * Why not json-logic-js directly? See docs/DECISIONS.md ADR-005: its operator table is a mutable
 * global (`add_operation`) and `var` walks prototype chains. This evaluator implements the same
 * semantics for an explicit allow-list of operators, only reads *own* properties, and bounds work.
 */

export type JsonLogicRule = unknown;
export type JsonLogicData = unknown;

export class JsonLogicError extends Error {}

type Operator = (args: unknown[], data: JsonLogicData, depth: number) => unknown;

const MAX_DEPTH = 64;

/** JSONLogic truthiness: empty arrays are false, everything else follows JavaScript. */
export function truthy(value: unknown): boolean {
  if (Array.isArray(value) && value.length === 0) return false;
  return Boolean(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read a dotted path using own properties only (no __proto__ / constructor walking). */
export function getPath(data: unknown, path: string | number): unknown {
  if (path === '' || path === null) return data;
  const parts = String(path).split('.');
  let cur: unknown = data;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return parseFloat(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === null) return 0;
  return NaN;
}

function looseEquals(a: unknown, b: unknown): boolean {
  // JSONLogic "==" is JavaScript loose equality, restricted to JSON values.
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === 'boolean') return looseEquals(a ? 1 : 0, b);
  if (typeof b === 'boolean') return looseEquals(a, b ? 1 : 0);
  if (typeof a === 'number' && typeof b === 'string') return b.trim() === '' ? a === 0 : a === Number(b);
  if (typeof a === 'string' && typeof b === 'number') return looseEquals(b, a);
  if (Array.isArray(a) && typeof b !== 'object') return looseEquals(String(a), b);
  if (Array.isArray(b) && typeof a !== 'object') return looseEquals(a, String(b));
  return false;
}

function compare(a: unknown, b: unknown): number {
  // Strings that both look like ISO dates / plain strings compare lexicographically; otherwise numerically.
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  const x = toNumber(a);
  const y = toNumber(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  return x - y;
}

const lazyOps = new Set(['if', '?:', 'and', 'or', 'map', 'filter', 'reduce', 'all', 'none', 'some']);

function evalArgs(args: unknown[], data: JsonLogicData, depth: number): unknown[] {
  return args.map((a) => applyInner(a, data, depth + 1));
}

const operators: Record<string, Operator> = {
  var: (args, data) => {
    const [path, fallback] = args;
    if (path === undefined) return data;
    const value = getPath(data, path as string | number);
    return value === undefined || value === null ? (fallback ?? null) : value;
  },
  missing: (args, data) => {
    const keys = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    return keys.filter((k) => {
      const v = getPath(data, k as string);
      return v === undefined || v === null || v === '';
    });
  },
  missing_some: (args, data) => {
    const need = toNumber(args[0]);
    const keys = (args[1] as unknown[]) ?? [];
    const missing = keys.filter((k) => {
      const v = getPath(data, k as string);
      return v === undefined || v === null || v === '';
    });
    return keys.length - missing.length >= need ? [] : missing;
  },
  '==': (a) => looseEquals(a[0], a[1]),
  '===': (a) => a[0] === a[1],
  '!=': (a) => !looseEquals(a[0], a[1]),
  '!==': (a) => a[0] !== a[1],
  '!': (a) => !truthy(a[0]),
  '!!': (a) => truthy(a[0]),
  '>': (a) => compare(a[0], a[1]) > 0,
  '>=': (a) => compare(a[0], a[1]) >= 0,
  '<': (a) => (a.length === 3 ? compare(a[0], a[1]) < 0 && compare(a[1], a[2]) < 0 : compare(a[0], a[1]) < 0),
  '<=': (a) => (a.length === 3 ? compare(a[0], a[1]) <= 0 && compare(a[1], a[2]) <= 0 : compare(a[0], a[1]) <= 0),
  max: (a) => (a.length ? Math.max(...a.map(toNumber)) : null),
  min: (a) => (a.length ? Math.min(...a.map(toNumber)) : null),
  '+': (a) => a.reduce<number>((sum, x) => sum + toNumber(x), 0),
  '*': (a) => a.reduce<number>((p, x) => p * toNumber(x), 1),
  '-': (a) => (a.length === 1 ? -toNumber(a[0]) : toNumber(a[0]) - toNumber(a[1])),
  '/': (a) => toNumber(a[0]) / toNumber(a[1]),
  '%': (a) => toNumber(a[0]) % toNumber(a[1]),
  in: (a) => {
    const [needle, haystack] = a;
    if (typeof haystack === 'string') return haystack.includes(String(needle));
    if (Array.isArray(haystack)) return haystack.some((x) => x === needle);
    return false;
  },
  cat: (a) => a.map((x) => (x === null || x === undefined ? '' : String(x))).join(''),
  substr: (a) => {
    const s = String(a[0] ?? '');
    const start = toNumber(a[1]);
    const from = start < 0 ? Math.max(s.length + start, 0) : start;
    if (a.length < 3) return s.slice(from);
    const len = toNumber(a[2]);
    return len < 0 ? s.slice(from, s.length + len) : s.slice(from, from + len);
  },
  merge: (a) => a.flatMap((x) => (Array.isArray(x) ? x : [x])),
};

const lazyOperators: Record<string, Operator> = {
  if: (args, data, depth) => {
    let i = 0;
    for (; i < args.length - 1; i += 2) {
      if (truthy(applyInner(args[i], data, depth + 1))) return applyInner(args[i + 1], data, depth + 1);
    }
    return i === args.length - 1 ? applyInner(args[i], data, depth + 1) : null;
  },
  and: (args, data, depth) => {
    let last: unknown = true;
    for (const arg of args) {
      last = applyInner(arg, data, depth + 1);
      if (!truthy(last)) return last;
    }
    return last;
  },
  or: (args, data, depth) => {
    let last: unknown = false;
    for (const arg of args) {
      last = applyInner(arg, data, depth + 1);
      if (truthy(last)) return last;
    }
    return last;
  },
  map: (args, data, depth) => {
    const list = applyInner(args[0], data, depth + 1);
    return Array.isArray(list) ? list.map((item) => applyInner(args[1], item, depth + 1)) : [];
  },
  filter: (args, data, depth) => {
    const list = applyInner(args[0], data, depth + 1);
    return Array.isArray(list) ? list.filter((item) => truthy(applyInner(args[1], item, depth + 1))) : [];
  },
  reduce: (args, data, depth) => {
    const list = applyInner(args[0], data, depth + 1);
    let acc = applyInner(args[2], data, depth + 1);
    if (!Array.isArray(list)) return acc;
    for (const current of list) acc = applyInner(args[1], { current, accumulator: acc }, depth + 1);
    return acc;
  },
  all: (args, data, depth) => {
    const list = applyInner(args[0], data, depth + 1);
    if (!Array.isArray(list) || list.length === 0) return false;
    return list.every((item) => truthy(applyInner(args[1], item, depth + 1)));
  },
  none: (args, data, depth) => {
    const list = applyInner(args[0], data, depth + 1);
    return !Array.isArray(list) || !list.some((item) => truthy(applyInner(args[1], item, depth + 1)));
  },
  some: (args, data, depth) => {
    const list = applyInner(args[0], data, depth + 1);
    return Array.isArray(list) && list.some((item) => truthy(applyInner(args[1], item, depth + 1)));
  },
};
lazyOperators['?:'] = lazyOperators.if as Operator;

/** Names of every supported operator (the validator rejects anything else). */
export const SUPPORTED_OPERATORS: ReadonlySet<string> = new Set([...Object.keys(operators), ...lazyOps]);

/** A rule is an object with exactly one key that names an operator. */
export function isLogic(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && Object.keys(value).length === 1;
}

function applyInner(rule: unknown, data: JsonLogicData, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new JsonLogicError('expression nested too deeply');
  if (Array.isArray(rule)) return rule.map((r) => applyInner(r, data, depth + 1));
  if (!isLogic(rule)) return rule;
  const op = Object.keys(rule)[0] as string;
  let args = rule[op];
  if (!Array.isArray(args)) args = [args];
  const lazy = lazyOperators[op];
  if (lazy) return lazy(args as unknown[], data, depth);
  const fn = operators[op];
  if (!fn) throw new JsonLogicError(`Unrecognized operation ${op}`);
  return fn(evalArgs(args as unknown[], data, depth), data, depth);
}

/** Evaluate a JSONLogic rule against data. */
export function applyLogic(rule: JsonLogicRule, data: JsonLogicData): unknown {
  return applyInner(rule, data, 0);
}

/**
 * Static check used by the definition validator: returns human-readable problems
 * (unknown operators, var paths outside input/vars/steps).
 */
export function lintLogic(rule: unknown, allowedRoots: readonly string[] = ['input', 'vars', 'steps']): string[] {
  const problems: string[] = [];
  const walk = (node: unknown, inIterator: boolean): void => {
    if (Array.isArray(node)) {
      node.forEach((n) => walk(n, inIterator));
      return;
    }
    if (!isLogic(node)) return;
    const op = Object.keys(node)[0] as string;
    if (!SUPPORTED_OPERATORS.has(op)) {
      problems.push(`unknown operator "${op}"`);
      return;
    }
    const raw = node[op];
    const args = Array.isArray(raw) ? raw : [raw];
    if (op === 'var' && !inIterator) {
      const path = args[0];
      if (typeof path === 'string' && path !== '') {
        const root = path.split('.')[0] as string;
        if (!allowedRoots.includes(root))
          problems.push(`var "${path}" must start with one of ${allowedRoots.join(', ')}`);
      }
    }
    if (['map', 'filter', 'reduce', 'all', 'none', 'some'].includes(op)) {
      walk(args[0], inIterator);
      args.slice(1).forEach((a) => walk(a, true));
      return;
    }
    args.forEach((a) => walk(a, inIterator));
  };
  walk(rule, false);
  return problems;
}
