import { z } from 'zod';

/**
 * Minimal Zod -> JSON Schema conversion for the request schemas in schemas.ts, so the OpenAPI
 * document (served at /docs) shows the exact bodies the handlers validate.
 */
export function toJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return toJsonSchema(schema.unwrap());
  if (schema instanceof z.ZodDefault)
    return { ...toJsonSchema(schema.removeDefault()), default: schema._def.defaultValue() };
  if (schema instanceof z.ZodEffects) return toJsonSchema(schema.innerType());
  if (schema instanceof z.ZodString) {
    const out: Record<string, unknown> = { type: 'string' };
    for (const check of schema._def.checks) {
      if (check.kind === 'email') out.format = 'email';
      if (check.kind === 'uuid') out.format = 'uuid';
      if (check.kind === 'datetime') out.format = 'date-time';
      if (check.kind === 'min') out.minLength = check.value;
      if (check.kind === 'max') out.maxLength = check.value;
      if (check.kind === 'regex') out.pattern = check.regex.source;
    }
    return out;
  }
  if (schema instanceof z.ZodNumber) return { type: schema.isInt ? 'integer' : 'number' };
  if (schema instanceof z.ZodBoolean) return { type: 'boolean' };
  if (schema instanceof z.ZodEnum) return { type: 'string', enum: [...(schema.options as string[])] };
  if (schema instanceof z.ZodArray) return { type: 'array', items: toJsonSchema(schema.element) };
  if (schema instanceof z.ZodRecord) return { type: 'object', additionalProperties: true };
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodTypeAny>;
    const required = Object.entries(shape)
      .filter(([, v]) => !v.isOptional())
      .map(([k]) => k);
    return {
      type: 'object',
      properties: Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, toJsonSchema(v)])),
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    };
  }
  return {};
}

/** Route `schema` block for docs: tags, summary, body/params/query from Zod. */
export function doc(
  tag: string,
  summary: string,
  parts: { body?: z.ZodTypeAny; params?: z.ZodTypeAny; querystring?: z.ZodTypeAny; public?: boolean } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = { tags: [tag], summary };
  if (parts.body) out.body = toJsonSchema(parts.body);
  if (parts.params) out.params = toJsonSchema(parts.params);
  if (parts.querystring) out.querystring = toJsonSchema(parts.querystring);
  if (parts.public) out.security = [];
  return out;
}
