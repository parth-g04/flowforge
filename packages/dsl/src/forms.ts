import { z } from 'zod';
import { STEP_SCHEMAS, type StepType } from './schema.ts';

/**
 * Field descriptors derived from the step Zod schemas, so the designer's side panel is generated
 * from the same schema the API validates with (AGENTS.md rule 5: never duplicate schemas in the FE).
 */
export interface FieldSpec {
  name: string;
  kind: 'string' | 'number' | 'boolean' | 'enum' | 'json';
  optional: boolean;
  options?: string[];
  defaultValue?: unknown;
}

function unwrap(schema: z.ZodTypeAny): { inner: z.ZodTypeAny; optional: boolean; defaultValue?: unknown } {
  let cur = schema;
  let optional = false;
  let defaultValue: unknown;
  for (;;) {
    if (cur instanceof z.ZodOptional || cur instanceof z.ZodNullable) {
      optional = true;
      cur = cur.unwrap();
    } else if (cur instanceof z.ZodDefault) {
      optional = true;
      defaultValue = cur._def.defaultValue();
      cur = cur.removeDefault();
    } else if (cur instanceof z.ZodEffects) {
      cur = cur.innerType();
    } else {
      return { inner: cur, optional, defaultValue };
    }
  }
}

export function describeStepFields(type: StepType): FieldSpec[] {
  const schema = STEP_SCHEMAS[type];
  return Object.entries(schema.shape as Record<string, z.ZodTypeAny>)
    .filter(([name]) => name !== 'type')
    .map(([name, field]) => {
      const { inner, optional, defaultValue } = unwrap(field);
      let kind: FieldSpec['kind'] = 'json';
      let options: string[] | undefined;
      if (inner instanceof z.ZodString) kind = 'string';
      else if (inner instanceof z.ZodNumber) kind = 'number';
      else if (inner instanceof z.ZodBoolean) kind = 'boolean';
      else if (inner instanceof z.ZodEnum) {
        kind = 'enum';
        options = [...(inner.options as string[])];
      } else if (inner instanceof z.ZodLiteral) {
        kind = 'enum';
        options = [String(inner.value)];
      }
      const spec: FieldSpec = { name, kind, optional };
      if (options) spec.options = options;
      if (defaultValue !== undefined) spec.defaultValue = defaultValue;
      return spec;
    });
}

/** Minimal valid skeleton for a new step dropped from the designer palette. */
export function newStepTemplate(type: StepType): Record<string, unknown> {
  switch (type) {
    case 'human_task':
      return { type, title: 'Approve', assignee: { role: 'approver' }, outcomes: ['approved', 'rejected'], next: {} };
    case 'condition':
      return { type, expr: { '>': [{ var: 'input.amount' }, 0] }, next: {} };
    case 'http':
      return { type, method: 'POST', url: '${env.HRMS_URL}/endpoint', body: {} };
    case 'email':
      return { type, to: '$.input.email', subject: 'Notification' };
    case 'set_vars':
      return { type, vars: { flag: true } };
    case 'timer':
      return { type, wait: 'PT1H' };
    case 'parallel':
      return { type, branches: [], join: 'all' };
    case 'ai_extract':
      return { type, file: '$.input.receipt_file_id', min_confidence: 0.8 };
    case 'subworkflow':
      return { type, definition_key: 'other_workflow' };
    case 'end':
      return { type };
  }
}
