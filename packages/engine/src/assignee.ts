import { isPathRef, resolvePath, type Assignee, type EvalContext } from '@flowforge/dsl';
import type { Tx } from './db.ts';

export interface ResolvedAssignee {
  userId: string | null;
  role: string | null;
  /** Set when the requested assignee could not be found and we fell back to admins. */
  fallback?: string;
}

interface UserRef {
  id: string;
  manager_id: string | null;
}

async function findUser(tx: Tx, ref: unknown): Promise<UserRef | undefined> {
  if (typeof ref !== 'string' || ref === '') return undefined;
  return tx.maybeOne<UserRef>(
    'SELECT id, manager_id FROM users WHERE active AND (lower(email) = lower($1) OR id::text = $1) LIMIT 1',
    [ref],
  );
}

async function managerOf(tx: Tx, userId: string): Promise<UserRef | undefined> {
  return tx.maybeOne<UserRef>(
    'SELECT m.id, m.manager_id FROM users u JOIN users m ON m.id = u.manager_id WHERE u.id = $1 AND m.active',
    [userId],
  );
}

/**
 * Resolve a human_task assignee (Phase 4): a concrete user, a role, or a relation in the manager
 * hierarchy (manager_of / skip_level_of). Unresolvable relations fall back to the tenant admins so
 * that work is never silently lost; the fallback reason is recorded on the instance timeline.
 */
export async function resolveAssignee(tx: Tx, assignee: Assignee, ctx: EvalContext): Promise<ResolvedAssignee> {
  const value = (v: string | undefined): unknown => (v && isPathRef(v) ? resolvePath(ctx, v) : v);
  if (assignee.user !== undefined) {
    const user = await findUser(tx, value(assignee.user));
    return user
      ? { userId: user.id, role: null }
      : { userId: null, role: 'admin', fallback: `user ${String(value(assignee.user))} not found` };
  }
  const role = assignee.role ?? 'admin';
  if (role === 'manager_of' || role === 'skip_level_of') {
    const subject = await findUser(tx, value(assignee.of));
    if (!subject) return { userId: null, role: 'admin', fallback: `employee ${String(value(assignee.of))} not found` };
    const manager = await managerOf(tx, subject.id);
    if (!manager) return { userId: null, role: 'admin', fallback: 'employee has no manager' };
    if (role === 'manager_of') return { userId: manager.id, role: null };
    const skip = await managerOf(tx, manager.id);
    return skip ? { userId: skip.id, role: null } : { userId: null, role: 'admin', fallback: 'manager has no manager' };
  }
  return { userId: null, role };
}
