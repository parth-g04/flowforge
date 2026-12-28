import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Tx } from './db.ts';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_CONTENT_TYPES = new Set([
  'text/plain',
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/json',
]);

export interface StoredFile {
  id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
}

/**
 * Store an upload: bytes on disk under <filesDir>/<tenant>/<id> (swap for MinIO/S3 in production),
 * metadata in the RLS-protected `files` table. The sha256 is re-checked when the file is read.
 */
export async function storeFile(
  tx: Tx,
  filesDir: string,
  file: { filename: string; contentType: string; content: Buffer; uploadedBy: string | null },
): Promise<StoredFile> {
  if (file.content.length === 0) throw new Error('empty file');
  if (file.content.length > MAX_FILE_BYTES) throw new Error(`file exceeds ${MAX_FILE_BYTES} bytes`);
  if (!ALLOWED_CONTENT_TYPES.has(file.contentType)) throw new Error(`content type ${file.contentType} not allowed`);
  const tenant = await tx.one<{ t: string }>('SELECT ff_current_tenant()::text AS t');
  const id = randomUUID();
  const rel = join(tenant.t, id);
  await mkdir(join(filesDir, tenant.t), { recursive: true });
  await writeFile(join(filesDir, rel), file.content);
  const sha256 = createHash('sha256').update(file.content).digest('hex');
  const safeName = file.filename.replace(/[^\w.\- ]/g, '_').slice(0, 200) || 'upload';
  return tx.one<StoredFile>(
    `INSERT INTO files (id, tenant_id, filename, content_type, size_bytes, sha256, storage_path, uploaded_by)
     VALUES ($1, ff_current_tenant(), $2, $3, $4, $5, $6, $7) RETURNING id, filename, content_type, size_bytes, sha256`,
    [id, safeName, file.contentType, file.content.length, sha256, rel, file.uploadedBy],
  );
}
