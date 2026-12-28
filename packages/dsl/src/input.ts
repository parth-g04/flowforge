import type { InputSchema } from './schema.ts';
import type { ValidationIssue } from './validator.ts';

/**
 * Validate instance input against a definition's input_schema (JSON-Schema subset).
 * Unknown fields are rejected (security baseline: reject unknown fields at the edge).
 */
export function validateInput(schema: InputSchema | undefined, input: unknown): ValidationIssue[] {
  if (!schema)
    return input && typeof input === 'object' && !Array.isArray(input)
      ? []
      : [{ path: 'input', message: 'must be an object' }];
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return [{ path: 'input', message: 'must be an object' }];
  const data = input as Record<string, unknown>;
  const issues: ValidationIssue[] = [];
  for (const name of schema.required ?? []) {
    if (data[name] === undefined || data[name] === null || data[name] === '')
      issues.push({ path: `input.${name}`, message: 'is required' });
  }
  for (const [name, value] of Object.entries(data)) {
    const prop = schema.properties[name];
    const path = `input.${name}`;
    if (!prop) {
      issues.push({ path, message: 'is not allowed by input_schema' });
      continue;
    }
    if (value === undefined || value === null) continue;
    const typeOk =
      (prop.type === 'string' && typeof value === 'string') ||
      (prop.type === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
      (prop.type === 'integer' && Number.isInteger(value)) ||
      (prop.type === 'boolean' && typeof value === 'boolean') ||
      (prop.type === 'array' && Array.isArray(value)) ||
      (prop.type === 'object' && typeof value === 'object' && !Array.isArray(value));
    if (!typeOk) {
      issues.push({ path, message: `must be of type ${prop.type}` });
      continue;
    }
    if (prop.enum && !prop.enum.includes(value as string | number))
      issues.push({ path, message: `must be one of ${prop.enum.join(', ')}` });
    if (typeof value === 'number') {
      if (prop.minimum !== undefined && value < prop.minimum)
        issues.push({ path, message: `must be >= ${prop.minimum}` });
      if (prop.maximum !== undefined && value > prop.maximum)
        issues.push({ path, message: `must be <= ${prop.maximum}` });
    }
    if (typeof value === 'string' && prop.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value))
      issues.push({ path, message: 'must be a date (YYYY-MM-DD)' });
    if (typeof value === 'string' && prop.format === 'email' && !/^[^@\s]+@[^@\s]+$/.test(value))
      issues.push({ path, message: 'must be an email address' });
  }
  return issues;
}

/** Fill in declared defaults (used by the start form and the API). */
export function applyInputDefaults(
  schema: InputSchema | undefined,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (!schema) return input;
  const out = { ...input };
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (out[name] === undefined && prop.default !== undefined) out[name] = prop.default;
  }
  return out;
}
