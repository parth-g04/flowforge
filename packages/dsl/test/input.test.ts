import { describe, expect, it } from 'vitest';
import { applyInputDefaults, validateInput } from '../src/input.ts';
import type { InputSchema } from '../src/schema.ts';

const schema: InputSchema = {
  type: 'object',
  properties: {
    employee_id: { type: 'string', format: 'email' },
    days: { type: 'number', minimum: 0.5, maximum: 60 },
    kind: { type: 'string', enum: ['casual', 'sick'], default: 'casual' },
  },
  required: ['employee_id', 'days'],
};

describe('instance input validation', () => {
  it('accepts valid input', () => {
    expect(validateInput(schema, { employee_id: 'a@b.co', days: 2 })).toEqual([]);
  });

  it('reports missing, mistyped, out-of-range and unknown fields', () => {
    const issues = validateInput(schema, { days: '2', extra: 1 });
    expect(issues).toContainEqual({ path: 'input.employee_id', message: 'is required' });
    expect(issues).toContainEqual({ path: 'input.days', message: 'must be of type number' });
    expect(issues).toContainEqual({ path: 'input.extra', message: 'is not allowed by input_schema' });
    expect(validateInput(schema, { employee_id: 'a@b.co', days: 99 })).toEqual([
      { path: 'input.days', message: 'must be <= 60' },
    ]);
    expect(validateInput(schema, { employee_id: 'nope', days: 1, kind: 'x' })).toHaveLength(2);
  });

  it('applies defaults', () => {
    expect(applyInputDefaults(schema, { days: 1 })).toEqual({ days: 1, kind: 'casual' });
  });
});
