import type { Tx } from '@flowforge/engine';

/**
 * Append one audit row inside the caller's transaction, so the audit trail can never disagree with
 * the change it describes (either both commit or neither does).
 */
export async function audit(
  tx: Tx,
  actorId: string | null,
  action: string,
  entity: string,
  entityId: string | null,
  details: Record<string, unknown> = {},
): Promise<void> {
  await tx.exec(
    'INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, details) VALUES (ff_current_tenant(), $1, $2, $3, $4, $5)',
    [actorId, action, entity, entityId, JSON.stringify(details)],
  );
}
