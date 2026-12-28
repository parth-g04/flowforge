import { validateDefinition, type WorkflowDefinition } from '@flowforge/dsl';
import type { Tx } from './db.ts';
import { NotFoundError, type DefinitionRecord } from './types.ts';

/**
 * Published definitions are immutable, so parsed copies are cached by id. Instances are pinned to
 * a definition id (version pinning): publishing v4 never changes how a v3 instance continues.
 */
const cache = new Map<string, DefinitionRecord>();
const MAX_CACHE = 500;

interface DefinitionDbRow {
  id: string;
  key: string;
  version: number;
  name: string;
  status: DefinitionRecord['status'];
  definition: unknown;
}

function toRecord(row: DefinitionDbRow): DefinitionRecord {
  const res = validateDefinition(row.definition);
  // Published definitions were validated at publish time; drafts may be invalid but are never run.
  const definition = (res.ok ? res.definition : (res.definition ?? row.definition)) as WorkflowDefinition;
  return { id: row.id, key: row.key, version: row.version, name: row.name, status: row.status, definition };
}

export async function getDefinitionById(tx: Tx, id: string): Promise<DefinitionRecord> {
  const hit = cache.get(id);
  if (hit) return hit;
  const row = await tx.maybeOne<DefinitionDbRow>(
    'SELECT id, key, version, name, status, definition FROM workflow_definitions WHERE id = $1',
    [id],
  );
  if (!row) throw new NotFoundError(`definition ${id} not found`);
  const rec = toRecord(row);
  if (rec.status !== 'DRAFT') {
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
    cache.set(id, rec);
  }
  return rec;
}

/** Latest PUBLISHED version of a key (or a specific version) in the current tenant. */
export async function getPublishedDefinition(tx: Tx, key: string, version?: number): Promise<DefinitionRecord> {
  const row = await tx.maybeOne<DefinitionDbRow>(
    `SELECT id, key, version, name, status, definition FROM workflow_definitions
      WHERE key = $1 AND status = 'PUBLISHED' AND ($2::int IS NULL OR version = $2)
      ORDER BY version DESC LIMIT 1`,
    [key, version ?? null],
  );
  if (!row) throw new NotFoundError(`no published definition "${key}"${version ? ` v${version}` : ''}`);
  return toRecord(row);
}
