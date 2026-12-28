import { describe, expect, it } from 'vitest';
import {
  evaluateValue,
  isPathRef,
  referencedSteps,
  resolvePath,
  resolveTemplate,
  type EvalContext,
} from '../src/paths.ts';

const ctx: EvalContext = {
  input: { employee_id: 'e-1', days: 3, nested: { a: [10, 20] } },
  vars: { approver: 'mgr@acme.test' },
  steps: { create_account: { output: { account_id: 'acc-9' } } },
};

describe('path resolution', () => {
  it('resolves $.input, $.vars and $.steps.<id>.output', () => {
    expect(resolvePath(ctx, '$.input.days')).toBe(3);
    expect(resolvePath(ctx, '$.vars.approver')).toBe('mgr@acme.test');
    expect(resolvePath(ctx, '$.steps.create_account.output.account_id')).toBe('acc-9');
    expect(resolvePath(ctx, '$.input.nested.a.1')).toBe(20);
    expect(resolvePath(ctx, '$.input.unknown')).toBeUndefined();
  });

  it('rejects paths outside the three roots', () => {
    expect(isPathRef('$.env.SECRET')).toBe(false);
    expect(() => resolvePath(ctx, '$.env.SECRET')).toThrow('invalid path');
  });

  it('templates keep JSON types for whole-string paths and interpolate ${...}', () => {
    const body = {
      id: '$.input.employee_id',
      days: '$.input.days',
      note: 'for ${$.input.employee_id}',
      list: ['$.vars.approver'],
    };
    expect(resolveTemplate(body, ctx)).toEqual({ id: 'e-1', days: 3, note: 'for e-1', list: ['mgr@acme.test'] });
  });

  it('interpolates only allow-listed env vars', () => {
    expect(resolveTemplate('${env.HRMS_URL}/x', ctx, { env: { HRMS_URL: 'http://hrms' } })).toBe('http://hrms/x');
    expect(() => resolveTemplate('${env.DATABASE_URL}', ctx, { env: {} })).toThrow('not available to workflows');
  });

  it('evaluates set_vars values as JSONLogic, paths or literals', () => {
    expect(evaluateValue({ '*': [{ var: 'input.days' }, 8] }, ctx)).toBe(24);
    expect(evaluateValue('$.steps.create_account.output.account_id', ctx)).toBe('acc-9');
    expect(evaluateValue({ fixed: 1, from: '$.input.days' }, ctx)).toEqual({ fixed: 1, from: 3 });
    expect(evaluateValue('plain', ctx)).toBe('plain');
  });

  it('finds referenced step ids for the validator', () => {
    const refs = referencedSteps({
      a: '$.steps.x.output.y',
      b: { var: 'steps.z.output' },
      c: 'see ${$.steps.w.output}',
    });
    expect([...refs].sort()).toEqual(['w', 'x', 'z']);
  });
});
