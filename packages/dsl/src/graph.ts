import type { Step, WorkflowDefinition } from './schema.ts';

/** A directed edge of the workflow graph (also what the designer draws). */
export interface Edge {
  from: string;
  to: string;
  /** Edge label shown in the UI: outcome name, "true"/"false", "branch", "next"... */
  label: string;
  kind: 'next' | 'outcome' | 'true' | 'false' | 'branch' | 'fallback' | 'compensate';
  /** Location of the reference inside the definition, for precise validator messages. */
  path: string;
}

/** All outgoing edges of one step. */
export function stepEdges(id: string, step: Step): Edge[] {
  const base = `steps.${id}`;
  const edges: Edge[] = [];
  switch (step.type) {
    case 'human_task':
      for (const [outcome, to] of Object.entries(step.next)) {
        edges.push({ from: id, to, label: outcome, kind: 'outcome', path: `${base}.next.${outcome}` });
      }
      break;
    case 'condition':
      edges.push({ from: id, to: step.next.true, label: 'true', kind: 'true', path: `${base}.next.true` });
      edges.push({ from: id, to: step.next.false, label: 'false', kind: 'false', path: `${base}.next.false` });
      break;
    case 'parallel':
      step.branches.forEach((to, i) =>
        edges.push({ from: id, to, label: `branch ${i + 1}`, kind: 'branch', path: `${base}.branches[${i}]` }),
      );
      edges.push({ from: id, to: step.next, label: `join ${step.join}`, kind: 'next', path: `${base}.next` });
      break;
    case 'ai_extract':
      edges.push({ from: id, to: step.fallback, label: 'low confidence', kind: 'fallback', path: `${base}.fallback` });
      if (step.next) edges.push({ from: id, to: step.next, label: 'next', kind: 'next', path: `${base}.next` });
      break;
    case 'end':
      break;
    default:
      if (step.next) edges.push({ from: id, to: step.next, label: 'next', kind: 'next', path: `${base}.next` });
  }
  if ('compensate' in step && step.compensate) {
    edges.push({ from: id, to: step.compensate, label: 'compensate', kind: 'compensate', path: `${base}.compensate` });
  }
  return edges;
}

export function edgesOf(def: Pick<WorkflowDefinition, 'steps'>): Edge[] {
  return Object.entries(def.steps).flatMap(([id, step]) => stepEdges(id, step));
}

/** Successors along the normal control flow (compensation edges excluded). */
export function flowSuccessors(id: string, step: Step): string[] {
  return stepEdges(id, step)
    .filter((e) => e.kind !== 'compensate')
    .map((e) => e.to);
}

export interface BranchRef {
  parallel: string;
  branch: string;
}

/**
 * Which parallel branch each step belongs to. A branch is everything reachable from the branch's
 * first step; a nested parallel inside a branch contributes only its `next` (its own branches
 * belong to it). The engine uses this to know which JOIN a branch-terminal step reports to.
 */
export function branchMembership(def: Pick<WorkflowDefinition, 'steps'>): {
  branchOf: Record<string, BranchRef>;
  conflicts: { step: string; first: BranchRef; second: BranchRef }[];
} {
  const branchOf: Record<string, BranchRef> = {};
  const conflicts: { step: string; first: BranchRef; second: BranchRef }[] = [];
  for (const [pid, p] of Object.entries(def.steps)) {
    if (p.type !== 'parallel') continue;
    for (const b of p.branches) {
      const ref: BranchRef = { parallel: pid, branch: b };
      const stack = [b];
      const seen = new Set<string>();
      while (stack.length) {
        const cur = stack.pop() as string;
        if (seen.has(cur)) continue;
        seen.add(cur);
        const step = def.steps[cur];
        if (!step || cur === pid) continue;
        const existing = branchOf[cur];
        if (existing && (existing.parallel !== pid || existing.branch !== b)) {
          conflicts.push({ step: cur, first: existing, second: ref });
        } else {
          branchOf[cur] = ref;
        }
        if (step.type === 'parallel') stack.push(step.next);
        else stack.push(...flowSuccessors(cur, step));
      }
    }
  }
  return { branchOf, conflicts };
}

/** Steps used as compensation handlers (targets of `compensate`). */
export function compensationSteps(def: Pick<WorkflowDefinition, 'steps'>): Set<string> {
  const out = new Set<string>();
  for (const step of Object.values(def.steps)) {
    if ('compensate' in step && step.compensate) out.add(step.compensate);
  }
  return out;
}

/** Steps reachable from `start` along normal flow edges. */
export function reachableFrom(def: Pick<WorkflowDefinition, 'steps'>, start: string): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop() as string;
    const step = def.steps[cur];
    if (!step || seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...flowSuccessors(cur, step));
  }
  return seen;
}
