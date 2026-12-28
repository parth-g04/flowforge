import { describe, expect, it } from 'vitest';
import { branchMembership, compensationSteps, edgesOf } from '../src/graph.ts';
import { EXAMPLE_DEFINITIONS } from '../src/examples.ts';
import { formatIssues, validateDefinition } from '../src/validator.ts';

describe('example definitions', () => {
  it.each(EXAMPLE_DEFINITIONS.map((def) => ({ key: (def as { key: string }).key, def })))(
    '$key is valid',
    ({ def }) => {
      const res = validateDefinition(def);
      if (!res.ok) throw new Error(formatIssues(res.errors));
      expect(res.ok).toBe(true);
    },
  );

  it('onboarding provisions IT, laptop and payroll in parallel with compensations', () => {
    const res = validateDefinition(EXAMPLE_DEFINITIONS[1]);
    if (!res.ok) throw new Error('invalid');
    const { branchOf } = branchMembership(res.definition);
    expect(Object.keys(branchOf).sort()).toEqual(['create_it_account', 'order_laptop', 'setup_payroll']);
    expect([...compensationSteps(res.definition)].sort()).toEqual([
      'cancel_laptop_order',
      'delete_employee_record',
      'disable_it_account',
    ]);
  });

  it('expense routes amounts above 5000 to finance', () => {
    const res = validateDefinition(EXAMPLE_DEFINITIONS[2]);
    if (!res.ok) throw new Error('invalid');
    const edges = edgesOf(res.definition).filter((e) => e.from === 'route_by_amount');
    expect(edges.map((e) => `${e.label}->${e.to}`)).toEqual(['true->finance_approval', 'false->manager_approval']);
  });
});
