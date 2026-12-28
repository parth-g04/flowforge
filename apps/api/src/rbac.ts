import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthContext } from './auth/tokens.ts';

/**
 * Role -> permission matrix (ARCHITECTURE.md §5). Kept as data so the test suite can assert the
 * whole matrix and the docs can render it.
 *   admin: everything · designer: definitions · approver: inbox · employee: start + own instances
 */
export const PERMISSIONS = {
  'definitions:read': ['admin', 'designer', 'approver', 'employee'],
  'definitions:write': ['admin', 'designer'],
  'instances:start': ['admin', 'designer', 'employee'],
  'instances:read_all': ['admin', 'designer'],
  'instances:cancel_any': ['admin'],
  'inbox:read': ['admin', 'designer', 'approver', 'employee'],
  'files:upload': ['admin', 'designer', 'approver', 'employee'],
  'audit:read': ['admin'],
  'users:manage': ['admin'],
  'tenants:create': ['admin'],
  'clock:advance': ['admin'],
} as const satisfies Record<string, readonly string[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(auth: AuthContext | null, permission: Permission): boolean {
  if (!auth) return false;
  const allowed: readonly string[] = PERMISSIONS[permission];
  return auth.roles.some((r) => allowed.includes(r));
}

export class HttpError extends Error {
  readonly statusCode: number;
  readonly details: unknown;
  constructor(statusCode: number, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

/** The authenticated caller (401 if missing). */
export function requireAuth(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new HttpError(401, 'authentication required');
  return req.auth;
}

/** preHandler factory: 401 without a token, 403 without the permission. */
export function guard(permission: Permission) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const auth = requireAuth(req);
    if (!can(auth, permission)) throw new HttpError(403, `missing permission ${permission}`);
  };
}
