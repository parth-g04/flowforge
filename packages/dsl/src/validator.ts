import type { ZodIssue } from 'zod';
import { branchMembership, compensationSteps, flowSuccessors, reachableFrom, stepEdges } from './graph.ts';
import { lintLogic } from './jsonlogic.ts';
import { isPathRef, isRule, referencedSteps } from './paths.ts';
import { WorkflowDefinitionSchema, type Step, type WorkflowDefinition } from './schema.ts';

/** One validation problem: where (dotted path into the definition) and why. */
export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; definition: WorkflowDefinition; errors: [] }
  | { ok: false; definition?: WorkflowDefinition; errors: ValidationIssue[] };

const RELATIONAL_ROLES = new Set(['manager_of', 'skip_level_of']);
const COMPENSATION_TYPES = new Set(['http', 'email', 'set_vars']);

function zodPath(issue: ZodIssue): string {
  return issue.path.reduce<string>((acc, part) => {
    if (typeof part === 'number') return `${acc}[${part}]`;
    return acc ? `${acc}.${part}` : String(part);
  }, '');
}

/** Format issues as one line each: "steps.approve.next.rejected: unknown step "nope"". */
export function formatIssues(issues: readonly ValidationIssue[]): string {
  return issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('\n');
}

/**
 * Static validation of a workflow definition (ARCHITECTURE.md §2):
 * schema, start exists, next targets exist, outcomes covered, no unreachable steps,
 * parallel branches end in a join, compensations exist and are valid, and cycles only through
 * human_task/timer steps (a cycle without a wait point would busy-loop the workers).
 */
export function validateDefinition(input: unknown): ValidationResult {
  const parsed = WorkflowDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((i) => ({ path: zodPath(i), message: i.message })) };
  }
  const def = parsed.data;
  const errors: ValidationIssue[] = [];
  const add = (path: string, message: string): void => {
    errors.push({ path, message });
  };
  const ids = Object.keys(def.steps);
  const exists = (id: string): boolean => Object.prototype.hasOwnProperty.call(def.steps, id);

  if (!exists(def.start)) add('start', `start step "${def.start}" does not exist`);

  // --- per-step checks ---
  for (const id of ids) {
    const step = def.steps[id] as Step;
    const base = `steps.${id}`;
    for (const edge of stepEdges(id, step)) {
      if (!exists(edge.to)) add(edge.path, `unknown step "${edge.to}"`);
      else if (edge.to === id && edge.kind !== 'outcome') add(edge.path, 'a step cannot point to itself');
    }
    for (const ref of referencedSteps(step)) {
      if (!exists(ref)) add(base, `references unknown step "$.steps.${ref}"`);
    }
    checkStep(id, step, def, add);
  }

  // --- compensation handlers ---
  const flowReachable = exists(def.start) ? reachableFrom(def, def.start) : new Set<string>();
  const compensators = compensationSteps(def);
  for (const id of compensators) {
    const step = def.steps[id];
    if (!step) continue; // already reported as unknown step
    if (!COMPENSATION_TYPES.has(step.type)) {
      add(`steps.${id}`, `compensation step must be http, email or set_vars (got ${step.type})`);
      continue;
    }
    if ('next' in step && step.next) add(`steps.${id}.next`, 'compensation steps must not have next');
    if ('compensate' in step && step.compensate)
      add(`steps.${id}.compensate`, 'compensation steps cannot be compensated');
    if (flowReachable.has(id)) add(`steps.${id}`, 'compensation step must not also be part of the normal flow');
  }

  // --- reachability ---
  if (exists(def.start)) {
    for (const id of ids) {
      if (!flowReachable.has(id) && !compensators.has(id)) add(`steps.${id}`, 'is unreachable from start');
    }
    const hasEnd = [...flowReachable].some((id) => def.steps[id]?.type === 'end');
    if (!hasEnd) add('steps', 'no end step is reachable from start');
  }

  // --- parallel branches must end in the join ---
  const { branchOf, conflicts } = branchMembership(def);
  for (const c of conflicts) {
    add(
      `steps.${c.step}`,
      `belongs to two parallel branches (${c.first.parallel}/${c.first.branch} and ${c.second.parallel}/${c.second.branch})`,
    );
  }
  for (const [pid, p] of Object.entries(def.steps)) {
    if (p.type !== 'parallel') continue;
    if (new Set(p.branches).size !== p.branches.length) add(`steps.${pid}.branches`, 'branches must be distinct');
    p.branches.forEach((b, i) => {
      if (b === p.next) add(`steps.${pid}.branches[${i}]`, 'a branch cannot start at the join target');
    });
    for (const [member, ref] of Object.entries(branchOf)) {
      if (ref.parallel !== pid) continue;
      const step = def.steps[member];
      if (!step) continue;
      const i = p.branches.indexOf(ref.branch);
      if (step.type === 'end') {
        add(
          `steps.${pid}.branches[${i}]`,
          `branch "${ref.branch}" reaches end step "${member}"; branches must finish without next so they can join`,
        );
      }
      if (member === p.next) {
        add(
          `steps.${pid}.branches[${i}]`,
          `branch "${ref.branch}" jumps to the join target "${p.next}"; omit next instead`,
        );
      }
      for (const succ of flowSuccessors(member, step)) {
        if (succ === pid) add(`steps.${member}`, `loops back into its own parallel step "${pid}"`);
      }
    }
  }

  // --- steps without next must be branch tails or compensation handlers ---
  for (const id of ids) {
    const step = def.steps[id] as Step;
    if (step.type === 'end' || compensators.has(id) || branchOf[id]) continue;
    if (flowSuccessors(id, step).length === 0 || (step.type === 'ai_extract' && !step.next)) {
      add(`steps.${id}.next`, 'is required (only steps inside a parallel branch may omit next)');
    }
  }

  // --- cycles only through human_task / timer ---
  for (const id of findBusyCycle(def)) {
    add(`steps.${id}`, 'is part of a cycle with no human_task or timer step (it would busy-loop)');
  }

  if (errors.length) return { ok: false, definition: def, errors };
  return { ok: true, definition: def, errors: [] };
}

function checkStep(
  id: string,
  step: Step,
  def: WorkflowDefinition,
  add: (path: string, message: string) => void,
): void {
  const base = `steps.${id}`;
  const lint = (path: string, rule: unknown): void => {
    for (const problem of lintLogic(rule)) add(path, problem);
  };
  switch (step.type) {
    case 'human_task': {
      const a = step.assignee;
      const kinds = [a.user, a.role].filter((x) => x !== undefined).length;
      if (kinds !== 1) add(`${base}.assignee`, 'set exactly one of "user" or "role"');
      if (a.role && RELATIONAL_ROLES.has(a.role) && !a.of)
        add(`${base}.assignee.of`, `is required for role "${a.role}"`);
      if (a.of && !(a.role && RELATIONAL_ROLES.has(a.role)))
        add(`${base}.assignee.of`, 'is only allowed with manager_of / skip_level_of');
      if (new Set(step.outcomes).size !== step.outcomes.length) add(`${base}.outcomes`, 'outcomes must be unique');
      for (const outcome of step.outcomes) {
        if (!(outcome in step.next)) add(`${base}.next`, `outcome "${outcome}" has no next step`);
      }
      for (const key of Object.keys(step.next)) {
        if (!step.outcomes.includes(key))
          add(`${base}.next.${key}`, `"${key}" is not one of the outcomes [${step.outcomes.join(', ')}]`);
      }
      if (step.sla) {
        if (step.sla.action === 'escalate' && !step.sla.to)
          add(`${base}.sla.to`, 'is required when action is escalate');
        if (step.sla.action === 'auto_outcome') {
          if (!step.sla.outcome) add(`${base}.sla.outcome`, 'is required when action is auto_outcome');
          else if (!step.outcomes.includes(step.sla.outcome))
            add(`${base}.sla.outcome`, `"${step.sla.outcome}" is not an outcome`);
        }
        if (step.sla.to) {
          const toKinds = [step.sla.to.user, step.sla.to.role].filter((x) => x !== undefined).length;
          if (toKinds !== 1) add(`${base}.sla.to`, 'set exactly one of "user" or "role"');
          if (step.sla.to.role && RELATIONAL_ROLES.has(step.sla.to.role) && !step.sla.to.of)
            add(`${base}.sla.to.of`, `is required for role "${step.sla.to.role}"`);
        }
      }
      const fields = step.form?.fields ?? [];
      const names = fields.map((f) => f.name);
      if (new Set(names).size !== names.length) add(`${base}.form.fields`, 'field names must be unique');
      fields.forEach((f, i) => {
        if (f.type === 'select' && !f.options?.length)
          add(`${base}.form.fields[${i}].options`, 'select fields need options');
      });
      break;
    }
    case 'condition':
      if (step.expr === undefined) add(`${base}.expr`, 'is required');
      lint(`${base}.expr`, step.expr);
      break;
    case 'set_vars':
      if (Object.keys(step.vars).length === 0) add(`${base}.vars`, 'must assign at least one variable');
      for (const [name, value] of Object.entries(step.vars)) {
        if (!/^[a-z][a-z0-9_]*$/.test(name)) add(`${base}.vars.${name}`, 'variable names are lower_snake_case');
        if (isRule(value) || (value && typeof value === 'object' && Object.keys(value).length === 1))
          lint(`${base}.vars.${name}`, value);
      }
      break;
    case 'timer':
      if ((step.wait === undefined) === (step.until === undefined)) add(base, 'set exactly one of "wait" or "until"');
      if (step.until !== undefined) lint(`${base}.until`, step.until);
      break;
    case 'http':
      if (!/^(https?:\/\/|\$\{env\.[A-Z0-9_]+\})/.test(step.url))
        add(`${base}.url`, 'must start with http(s):// or ${env.NAME}');
      break;
    case 'email':
      if (!step.template && !step.subject) add(base, 'set "template" or "subject"');
      if (!isPathRef(step.to) && !/^[^@\s]+@[^@\s]+$/.test(step.to))
        add(`${base}.to`, 'must be an email address or a $.path');
      break;
    case 'ai_extract': {
      if (!isPathRef(step.file)) add(`${base}.file`, 'must be a path like $.input.receipt_file_id');
      const fb = def.steps[step.fallback];
      if (fb && fb.type !== 'human_task') add(`${base}.fallback`, `must be a human_task (got ${fb.type})`);
      break;
    }
    case 'subworkflow':
      if (step.definition_key === def.key)
        add(`${base}.definition_key`, 'a workflow cannot start itself as a subworkflow');
      break;
    default:
      break;
  }
}

/**
 * Every cycle must pass through a human_task or timer (a durable wait point). Equivalent check:
 * remove those steps from the graph; what remains must be acyclic. Returns steps on a bad cycle.
 */
function findBusyCycle(def: WorkflowDefinition): string[] {
  const waitTypes = new Set(['human_task', 'timer']);
  const nodes = Object.keys(def.steps).filter((id) => !waitTypes.has((def.steps[id] as Step).type));
  const nodeSet = new Set(nodes);
  const color = new Map<string, 0 | 1 | 2>();
  const onCycle = new Set<string>();
  const stack: string[] = [];
  const visit = (id: string): void => {
    color.set(id, 1);
    stack.push(id);
    const step = def.steps[id] as Step;
    for (const succ of flowSuccessors(id, step)) {
      if (!nodeSet.has(succ)) continue;
      const c = color.get(succ) ?? 0;
      if (c === 0) visit(succ);
      else if (c === 1) {
        for (let i = stack.indexOf(succ); i < stack.length; i++) onCycle.add(stack[i] as string);
      }
    }
    stack.pop();
    color.set(id, 2);
  };
  for (const id of nodes) if ((color.get(id) ?? 0) === 0) visit(id);
  return [...onCycle];
}
