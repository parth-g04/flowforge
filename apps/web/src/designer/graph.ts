import { edgesOf, type Step, type StepType } from '@flowforge/dsl';

export type Steps = Record<string, Record<string, unknown> & { type: StepType }>;

export interface DraftDefinition {
  key: string;
  name: string;
  description?: string;
  version?: number;
  start: string;
  input_schema?: unknown;
  steps: Steps;
  layout?: Record<string, { x: number; y: number }>;
}

/** Breadth-first layered layout for steps without a saved position. */
export function autoLayout(def: DraftDefinition): Record<string, { x: number; y: number }> {
  const out: Record<string, { x: number; y: number }> = { ...(def.layout ?? {}) };
  const level = new Map<string, number>();
  const queue = def.steps[def.start] ? [def.start] : [];
  if (queue[0]) level.set(queue[0], 0);
  const edges = safeEdges(def);
  while (queue.length) {
    const cur = queue.shift() as string;
    for (const e of edges.filter((x) => x.from === cur)) {
      if (!level.has(e.to) && def.steps[e.to]) {
        level.set(e.to, (level.get(cur) ?? 0) + 1);
        queue.push(e.to);
      }
    }
  }
  const rows = new Map<number, number>();
  for (const id of Object.keys(def.steps)) {
    if (out[id]) continue;
    const l = level.get(id) ?? Math.max(0, ...level.values()) + 1;
    const r = rows.get(l) ?? 0;
    rows.set(l, r + 1);
    out[id] = { x: 40 + l * 280, y: 40 + r * 140 };
  }
  return out;
}

/** Edges for drawing even while the definition is still invalid. */
export function safeEdges(def: DraftDefinition): ReturnType<typeof edgesOf> {
  try {
    return edgesOf({ steps: def.steps as unknown as Record<string, Step> }).filter(
      (e) => typeof e.to === 'string' && e.to !== '',
    );
  } catch {
    return [];
  }
}

/** Group validation issues by step id ("steps.<id>.…"). */
export function issuesByStep(errors: { path: string; message: string }[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const e of errors) {
    const m = /^steps\.([^.[\]]+)/.exec(e.path);
    const key = m?.[1] ?? '__definition__';
    map.set(key, [...(map.get(key) ?? []), `${e.path}: ${e.message}`]);
  }
  return map;
}

/** Connect `from` -> `to` using the handle that was dragged (outcome / true / false / branch / next). */
export function connect(def: DraftDefinition, from: string, handle: string | null, to: string): DraftDefinition {
  const step = { ...def.steps[from] } as Steps[string];
  if (!step || from === to) return def;
  switch (step.type) {
    case 'human_task':
    case 'condition': {
      const next = { ...((step.next as Record<string, string> | undefined) ?? {}) };
      const key =
        handle ??
        (step.type === 'condition'
          ? next.true
            ? 'false'
            : 'true'
          : (((step.outcomes as string[] | undefined) ?? []).find((o) => !next[o]) ?? 'next'));
      next[key] = to;
      step.next = next;
      break;
    }
    case 'parallel':
      if (handle === 'branch') step.branches = [...new Set([...((step.branches as string[]) ?? []), to])];
      else step.next = to;
      break;
    case 'ai_extract':
      if (handle === 'fallback') step.fallback = to;
      else step.next = to;
      break;
    case 'end':
      return def;
    default:
      if (handle === 'compensate') step.compensate = to;
      else step.next = to;
  }
  return { ...def, steps: { ...def.steps, [from]: step } };
}

/** Remove a step and every reference to it. */
export function removeStep(def: DraftDefinition, id: string): DraftDefinition {
  const steps: Steps = {};
  for (const [sid, s] of Object.entries(def.steps)) {
    if (sid === id) continue;
    const copy = { ...s } as Steps[string];
    if (copy.next === id) delete copy.next;
    if (copy.compensate === id) delete copy.compensate;
    if (copy.fallback === id) delete copy.fallback;
    if (Array.isArray(copy.branches)) copy.branches = (copy.branches as string[]).filter((b) => b !== id);
    if (copy.next && typeof copy.next === 'object')
      copy.next = Object.fromEntries(Object.entries(copy.next as Record<string, string>).filter(([, v]) => v !== id));
    steps[sid] = copy;
  }
  const layout = { ...(def.layout ?? {}) };
  delete layout[id];
  return { ...def, steps, layout, start: def.start === id ? (Object.keys(steps)[0] ?? '') : def.start };
}

/** Rename a step id everywhere it is referenced. */
export function renameStep(def: DraftDefinition, from: string, to: string): DraftDefinition {
  if (!to || def.steps[to]) return def;
  const swap = (v: unknown): unknown => (v === from ? to : v);
  const steps: Steps = {};
  for (const [sid, s] of Object.entries(def.steps)) {
    const copy = { ...s } as Steps[string];
    if (typeof copy.next === 'string') copy.next = swap(copy.next);
    else if (copy.next && typeof copy.next === 'object')
      copy.next = Object.fromEntries(Object.entries(copy.next as Record<string, string>).map(([k, v]) => [k, swap(v)]));
    if (copy.compensate) copy.compensate = swap(copy.compensate);
    if (copy.fallback) copy.fallback = swap(copy.fallback);
    if (Array.isArray(copy.branches)) copy.branches = (copy.branches as string[]).map((b) => swap(b) as string);
    steps[sid === from ? to : sid] = copy;
  }
  const layout = { ...(def.layout ?? {}) };
  if (layout[from]) {
    layout[to] = layout[from] as { x: number; y: number };
    delete layout[from];
  }
  return { ...def, steps, layout, start: def.start === from ? to : def.start };
}
