import { describe, expect, it } from 'vitest';
import { describeStepFields, newStepTemplate } from '../src/forms.ts';
import { STEP_TYPES, StepSchema } from '../src/schema.ts';

describe('designer form descriptors from Zod schemas', () => {
  it('describes http step fields', () => {
    const fields = describeStepFields('http');
    expect(fields.find((f) => f.name === 'method')).toEqual({
      name: 'method',
      kind: 'enum',
      optional: true,
      options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      defaultValue: 'POST',
    });
    expect(fields.find((f) => f.name === 'url')).toMatchObject({ kind: 'string', optional: false });
    expect(fields.find((f) => f.name === 'body')).toMatchObject({ kind: 'json', optional: true });
  });

  it('describes parallel join as enum with default all', () => {
    expect(describeStepFields('parallel').find((f) => f.name === 'join')).toMatchObject({
      kind: 'enum',
      defaultValue: 'all',
    });
  });

  it('palette templates parse for step types without required links', () => {
    for (const type of STEP_TYPES) {
      const tpl = newStepTemplate(type);
      expect(tpl.type).toBe(type);
    }
    expect(StepSchema.safeParse(newStepTemplate('email')).success).toBe(true);
    expect(StepSchema.safeParse(newStepTemplate('set_vars')).success).toBe(true);
  });
});
