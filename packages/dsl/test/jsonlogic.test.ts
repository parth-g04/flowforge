import { describe, expect, it } from 'vitest';
import { applyLogic, JsonLogicError, lintLogic, truthy } from '../src/jsonlogic.ts';

const data = {
  input: { days: 7, amount: '6000', tags: ['urgent'], name: 'Asha' },
  vars: { approved: true },
  steps: {},
};

describe('JSONLogic evaluator', () => {
  it('compares numbers from vars', () => {
    expect(applyLogic({ '>': [{ var: 'input.days' }, 5] }, data)).toBe(true);
    expect(applyLogic({ '<=': [{ var: 'input.days' }, 5] }, data)).toBe(false);
  });

  it('coerces numeric strings like json-logic-js', () => {
    expect(applyLogic({ '>': [{ var: 'input.amount' }, 5000] }, data)).toBe(true);
    expect(applyLogic({ '==': [1, '1'] }, data)).toBe(true);
    expect(applyLogic({ '===': [1, '1'] }, data)).toBe(false);
  });

  it('supports between with three-argument <', () => {
    expect(applyLogic({ '<': [1, { var: 'input.days' }, 10] }, data)).toBe(true);
    expect(applyLogic({ '<': [1, { var: 'input.days' }, 7] }, data)).toBe(false);
  });

  it('short-circuits and/or and returns the deciding value', () => {
    expect(applyLogic({ and: [true, 0, { var: 'missing.deep.path' }] }, data)).toBe(0);
    expect(applyLogic({ or: [false, '', 'x'] }, data)).toBe('x');
  });

  it('evaluates if/else chains', () => {
    const rule = {
      if: [{ '>': [{ var: 'input.days' }, 10] }, 'long', { '>': [{ var: 'input.days' }, 5] }, 'medium', 'short'],
    };
    expect(applyLogic(rule, data)).toBe('medium');
  });

  it('handles var defaults, arithmetic, cat, in and missing', () => {
    expect(applyLogic({ var: ['input.nope', 42] }, data)).toBe(42);
    expect(applyLogic({ '+': [1, { '*': [2, 3] }] }, data)).toBe(7);
    expect(applyLogic({ cat: ['Hi ', { var: 'input.name' }] }, data)).toBe('Hi Asha');
    expect(applyLogic({ in: ['urgent', { var: 'input.tags' }] }, data)).toBe(true);
    expect(applyLogic({ missing: ['input.days', 'input.reason'] }, data)).toEqual(['input.reason']);
  });

  it('supports array operators with scoped data', () => {
    const d = { input: { items: [1, 2, 3, 4] } };
    expect(applyLogic({ filter: [{ var: 'input.items' }, { '>': [{ var: '' }, 2] }] }, d)).toEqual([3, 4]);
    expect(
      applyLogic({ reduce: [{ var: 'input.items' }, { '+': [{ var: 'current' }, { var: 'accumulator' }] }, 0] }, d),
    ).toBe(10);
    expect(applyLogic({ all: [{ var: 'input.items' }, { '>': [{ var: '' }, 0] }] }, d)).toBe(true);
  });

  it('treats empty arrays as falsy', () => {
    expect(truthy([])).toBe(false);
    expect(truthy([0])).toBe(true);
    expect(applyLogic({ '!': [[]] }, {})).toBe(true);
  });

  it('never walks the prototype chain', () => {
    expect(applyLogic({ var: 'input.constructor' }, data)).toBe(null);
    expect(applyLogic({ var: '__proto__' }, data)).toBe(null);
  });

  it('rejects unknown operators at runtime and lint time', () => {
    expect(() => applyLogic({ eval: ['1+1'] }, data)).toThrow(JsonLogicError);
    expect(lintLogic({ and: [{ eval: 'x' }, true] })).toEqual(['unknown operator "eval"']);
  });

  it('lints var roots', () => {
    expect(lintLogic({ '>': [{ var: 'process.env' }, 1] })).toEqual([
      'var "process.env" must start with one of input, vars, steps',
    ]);
    expect(lintLogic({ map: [{ var: 'input.items' }, { var: 'x' }] })).toEqual([]);
  });

  it('bounds expression depth', () => {
    let rule: unknown = true;
    for (let i = 0; i < 100; i++) rule = { '!': [rule] };
    expect(() => applyLogic(rule, {})).toThrow('nested too deeply');
  });
});
