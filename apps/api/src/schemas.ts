import { z } from 'zod';

/** Request schemas (validated with Zod in handlers; also rendered into OpenAPI). Unknown fields are rejected. */
export const LoginBody = z
  .object({ tenant: z.string().min(1), email: z.string().email(), password: z.string().min(1).max(200) })
  .strict();
export const RefreshBody = z.object({ refresh_token: z.string().min(10) }).strict();
export const IdParams = z.object({ id: z.string().uuid() });
export const DefinitionBody = z.object({ definition: z.record(z.unknown()) }).strict();
export const StartInstanceBody = z
  .object({
    definition_key: z.string().min(1),
    version: z.number().int().positive().optional(),
    input: z.record(z.unknown()).default({}),
  })
  .strict();
export const ListInstancesQuery = z.object({
  status: z.enum(['RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'COMPENSATING', 'CANCELLED']).optional(),
  definition_key: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().datetime().optional(),
});
export const CancelBody = z.object({ reason: z.string().max(500).optional() }).strict();
export const DecideBody = z
  .object({
    outcome: z.string().min(1),
    data: z.record(z.unknown()).default({}),
    comment: z.string().max(2000).optional(),
  })
  .strict();
export const UploadBody = z
  .object({ filename: z.string().min(1).max(200), content_type: z.string().min(3), content_base64: z.string().min(1) })
  .strict();
export const AuditQuery = z.object({
  entity: z.string().optional(),
  action: z.string().optional(),
  from: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const ROLE = z.string().regex(/^[a-z][a-z0-9_]{1,30}$/);
export const CreateUserBody = z
  .object({
    email: z.string().email(),
    name: z.string().min(1).max(120),
    password: z.string().min(10).max(200),
    roles: z.array(ROLE).min(1).default(['employee']),
    manager_id: z.string().uuid().nullable().optional(),
  })
  .strict();
export const UpdateUserBody = z
  .object({
    roles: z.array(ROLE).min(1).optional(),
    manager_id: z.string().uuid().nullable().optional(),
    active: z.boolean().optional(),
    name: z.string().min(1).max(120).optional(),
  })
  .strict();
export const CreateTenantBody = z
  .object({
    slug: z.string().regex(/^[a-z0-9-]{2,40}$/),
    name: z.string().min(1).max(120),
    admin_email: z.string().email(),
    admin_password: z.string().min(10).max(200),
  })
  .strict();
export const ClockAdvanceBody = z.object({ duration: z.string().regex(/^P/), reset: z.boolean().optional() }).strict();
