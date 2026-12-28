import { describe, expect, it } from 'vitest';
import { formatIssues, validateDefinition, type ValidationIssue } from '../src/validator.ts';

type Def = {
  key: string;
  name: string;
  start: string;
  steps: Record<string, Record<string, unknown>>;
  [k: string]: unknown;
};

/** A small valid definition that each test breaks in one specific way. */
function base(): Def {
  return {
    key: 'demo',
    name: 'Demo',
    start: 'approve',
    steps: {
      approve: {
        type: 'human_task',
        assignee: { role: 'approver' },
        outcomes: ['approved', 'rejected'],
        next: { approved: 'call', rejected: 'done' },
      },
      call: { type: 'http', url: 'http://hrms/x', compensate: 'undo', next: 'done' },
      undo: { type: 'http', url: 'http://hrms/undo' },
      done: { type: 'end' },
    },
  };
}

function errorsOf(def: unknown): ValidationIssue[] {
  const res = validateDefinition(def);
  return res.ok ? [] : res.errors;
}

function expectError(def: unknown, path: string, message: string | RegExp): void {
  const errors = errorsOf(def);
  const match = errors.find(
    (e) => e.path === path && (typeof message === 'string' ? e.message.includes(message) : message.test(e.message)),
  );
  if (!match) throw new Error(`expected error at ${path} ~ ${String(message)}; got:\n${formatIssues(errors)}`);
}

describe('validateDefinition — valid definitions', () => {
  it('accepts the base definition', () => {
    expect(errorsOf(base())).toEqual([]);
  });

  it('allows a cycle that passes through a human task', () => {
    const def = base();
    def.steps.approve = {
      ...def.steps.approve,
      outcomes: ['approved', 'rejected', 'rework'],
      next: { approved: 'call', rejected: 'done', rework: 'fix' },
    };
    def.steps.fix = { type: 'set_vars', vars: { reworked: true }, next: 'approve' };
    expect(errorsOf(def)).toEqual([]);
  });

  it('allows steps inside parallel branches to omit next', () => {
    const def = base();
    def.steps.call = { type: 'parallel', branches: ['a', 'b'], join: 'all', next: 'done' };
    def.steps.a = { type: 'email', to: 'x@y.z', subject: 'hi' };
    def.steps.b = { type: 'set_vars', vars: { v: 1 }, next: 'b2' };
    def.steps.b2 = { type: 'http', url: 'http://hrms/b2' };
    delete def.steps.undo;
    expect(errorsOf(def)).toEqual([]);
  });
});

describe('validateDefinition — schema errors carry path + reason', () => {
  it('rejects unknown step types', () => {
    const def = base();
    def.steps.call = { type: 'script', code: 'x' };
    expectError(def, 'steps.call.type', /Invalid discriminator/);
  });

  it('rejects unknown fields (typos)', () => {
    const def = base();
    def.steps.call = { ...def.steps.call, nxt: 'done' };
    expectError(def, 'steps.call', "Unrecognized key(s) in object: 'nxt'");
  });

  it('rejects bad step ids', () => {
    const def = base();
    def.steps['Bad-Id'] = { type: 'end' };
    expectError(def, 'steps.Bad-Id', /lower_snake_case/);
  });

  it('rejects invalid durations', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, sla: { after: '48 hours', to: { role: 'admin' } } };
    expectError(def, 'steps.approve.sla.after', 'ISO-8601');
  });

  it('requires at least two parallel branches', () => {
    const def = base();
    def.steps.call = { type: 'parallel', branches: ['undo'], next: 'done' };
    expectError(def, 'steps.call.branches', 'at least 2 branches');
  });
});

describe('validateDefinition — graph rules', () => {
  it('requires the start step to exist', () => {
    expectError({ ...base(), start: 'nope' }, 'start', 'start step "nope" does not exist');
  });

  it('reports unknown next targets with the exact path', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, next: { approved: 'call', rejected: 'nowhere' } };
    expectError(def, 'steps.approve.next.rejected', 'unknown step "nowhere"');
  });

  it('reports uncovered outcomes', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, next: { approved: 'call' } };
    expectError(def, 'steps.approve.next', 'outcome "rejected" has no next step');
  });

  it('reports next keys that are not outcomes', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, next: { approved: 'call', rejected: 'done', maybe: 'done' } };
    expectError(def, 'steps.approve.next.maybe', 'is not one of the outcomes');
  });

  it('reports unreachable steps', () => {
    const def = base();
    def.steps.orphan = { type: 'set_vars', vars: { x: 1 }, next: 'done' };
    expectError(def, 'steps.orphan', 'is unreachable from start');
  });

  it('requires next outside parallel branches', () => {
    const def = base();
    def.steps.call = { type: 'http', url: 'http://hrms/x', compensate: 'undo' };
    expectError(def, 'steps.call.next', 'only steps inside a parallel branch may omit next');
  });

  it('requires a reachable end step', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, next: { approved: 'loop', rejected: 'loop' } };
    def.steps.loop = { type: 'timer', wait: 'PT1H', next: 'approve' };
    delete def.steps.call;
    delete def.steps.undo;
    expectError(def, 'steps', 'no end step is reachable');
  });

  it('rejects busy cycles without a human task or timer', () => {
    const def = base();
    def.steps.call = { type: 'set_vars', vars: { n: 1 }, next: 'check' };
    def.steps.check = {
      type: 'condition',
      expr: { '>': [{ var: 'vars.n' }, 5] },
      next: { true: 'done', false: 'call' },
    };
    delete def.steps.undo;
    expectError(def, 'steps.call', 'busy-loop');
    expectError(def, 'steps.check', 'busy-loop');
  });

  it('accepts the same loop once a timer is inserted', () => {
    const def = base();
    def.steps.call = { type: 'set_vars', vars: { n: 1 }, next: 'check' };
    def.steps.check = {
      type: 'condition',
      expr: { '>': [{ var: 'vars.n' }, 5] },
      next: { true: 'done', false: 'pause' },
    };
    def.steps.pause = { type: 'timer', wait: 'PT5M', next: 'call' };
    delete def.steps.undo;
    expect(errorsOf(def)).toEqual([]);
  });

  it('rejects a step pointing to itself', () => {
    const def = base();
    def.steps.call = { type: 'http', url: 'http://hrms/x', next: 'call' };
    delete def.steps.undo;
    expectError(def, 'steps.call.next', 'cannot point to itself');
  });
});

describe('validateDefinition — parallel branches', () => {
  function parallelDef(): Def {
    const def = base();
    def.steps.call = { type: 'parallel', branches: ['a', 'b'], join: 'all', next: 'done' };
    def.steps.a = { type: 'email', to: 'x@y.z', subject: 'hi' };
    def.steps.b = { type: 'http', url: 'http://hrms/b' };
    delete def.steps.undo;
    return def;
  }

  it('rejects a branch that reaches an end step', () => {
    const def = parallelDef();
    def.steps.b = { type: 'http', url: 'http://hrms/b', next: 'done' };
    expectError(def, 'steps.call.branches[1]', 'reaches end step "done"');
  });

  it('rejects a branch that jumps to the join target', () => {
    const def = parallelDef();
    def.steps.call = { ...def.steps.call, next: 'after' };
    def.steps.after = { type: 'set_vars', vars: { x: 1 }, next: 'done' };
    def.steps.b = { type: 'http', url: 'http://hrms/b', next: 'after' };
    expectError(def, 'steps.call.branches[1]', 'jumps to the join target');
  });

  it('rejects steps shared by two branches', () => {
    const def = parallelDef();
    def.steps.a = { type: 'email', to: 'x@y.z', subject: 'hi', next: 'shared' };
    def.steps.b = { type: 'http', url: 'http://hrms/b', next: 'shared' };
    def.steps.shared = { type: 'set_vars', vars: { s: 1 } };
    expectError(def, 'steps.shared', 'belongs to two parallel branches');
  });

  it('rejects duplicate branches', () => {
    const def = parallelDef();
    def.steps.call = { ...def.steps.call, branches: ['a', 'a'] };
    delete def.steps.b;
    expectError(def, 'steps.call.branches', 'distinct');
  });

  it('supports nested parallel steps inside a branch', () => {
    const def = parallelDef();
    def.steps.b = { type: 'parallel', branches: ['b1', 'b2'], next: 'b3' };
    def.steps.b1 = { type: 'set_vars', vars: { b1: 1 } };
    def.steps.b2 = { type: 'set_vars', vars: { b2: 1 } };
    def.steps.b3 = { type: 'set_vars', vars: { b3: 1 } };
    expect(errorsOf(def)).toEqual([]);
  });
});

describe('validateDefinition — compensation', () => {
  it('reports a missing compensation step', () => {
    const def = base();
    def.steps.call = { ...def.steps.call, compensate: 'ghost' };
    expectError(def, 'steps.call.compensate', 'unknown step "ghost"');
  });

  it('requires compensation steps to be http/email/set_vars', () => {
    const def = base();
    def.steps.undo = { type: 'timer', wait: 'PT1M' };
    expectError(def, 'steps.undo', 'compensation step must be http, email or set_vars');
  });

  it('forbids next on compensation steps', () => {
    const def = base();
    def.steps.undo = { type: 'http', url: 'http://hrms/undo', next: 'done' };
    expectError(def, 'steps.undo.next', 'must not have next');
  });

  it('forbids compensation steps in the normal flow', () => {
    const def = base();
    def.steps.call = { ...def.steps.call, next: 'undo2' };
    def.steps.undo2 = { type: 'set_vars', vars: { u: 1 }, next: 'done' };
    def.steps.extra = { type: 'http', url: 'http://hrms/e', compensate: 'undo2', next: 'done' };
    def.steps.approve = { ...def.steps.approve, next: { approved: 'call', rejected: 'extra' } };
    expectError(def, 'steps.undo2', 'must not also be part of the normal flow');
  });
});

describe('validateDefinition — step-specific rules', () => {
  it('requires `of` for manager_of', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, assignee: { role: 'manager_of' } };
    expectError(def, 'steps.approve.assignee.of', 'is required for role "manager_of"');
  });

  it('requires exactly one of user/role', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, assignee: { user: 'a@b.c', role: 'hr' } };
    expectError(def, 'steps.approve.assignee', 'exactly one of');
  });

  it('requires sla.to for escalation and a valid auto outcome', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, sla: { after: 'PT1H', action: 'escalate' } };
    expectError(def, 'steps.approve.sla.to', 'required when action is escalate');
    def.steps.approve = { ...def.steps.approve, sla: { after: 'PT1H', action: 'auto_outcome', outcome: 'ignored' } };
    expectError(def, 'steps.approve.sla.outcome', '"ignored" is not an outcome');
  });

  it('lints condition expressions', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, next: { approved: 'cond', rejected: 'done' } };
    def.steps.cond = { type: 'condition', expr: { exec: ['rm -rf'] }, next: { true: 'call', false: 'done' } };
    expectError(def, 'steps.cond.expr', 'unknown operator "exec"');
  });

  it('requires exactly one of timer wait/until', () => {
    const def = base();
    def.steps.call = { type: 'timer', next: 'done' };
    delete def.steps.undo;
    expectError(def, 'steps.call', 'exactly one of "wait" or "until"');
  });

  it('requires email template or subject and a valid recipient', () => {
    const def = base();
    def.steps.call = { type: 'email', to: 'not-an-email', next: 'done' };
    delete def.steps.undo;
    expectError(def, 'steps.call', 'set "template" or "subject"');
    expectError(def, 'steps.call.to', 'email address or a $.path');
  });

  it('requires http urls to be absolute or env-based', () => {
    const def = base();
    def.steps.call = { ...def.steps.call, url: 'file:///etc/passwd' };
    expectError(def, 'steps.call.url', 'must start with http(s)://');
  });

  it('requires ai_extract fallback to be a human task', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, next: { approved: 'ai', rejected: 'done' } };
    def.steps.ai = { type: 'ai_extract', file: '$.input.file_id', fallback: 'call', next: 'done' };
    expectError(def, 'steps.ai.fallback', 'must be a human_task');
  });

  it('flags references to unknown step outputs', () => {
    const def = base();
    def.steps.call = { ...def.steps.call, body: { id: '$.steps.ghost.output.id' } };
    expectError(def, 'steps.call', 'references unknown step "$.steps.ghost"');
  });

  it('requires select form fields to have options', () => {
    const def = base();
    def.steps.approve = { ...def.steps.approve, form: { fields: [{ name: 'kind', type: 'select' }] } };
    expectError(def, 'steps.approve.form.fields[0].options', 'need options');
  });

  it('forbids a workflow starting itself as a subworkflow', () => {
    const def = base();
    def.steps.call = { type: 'subworkflow', definition_key: 'demo', next: 'done' };
    delete def.steps.undo;
    expectError(def, 'steps.call.definition_key', 'cannot start itself');
  });
});
