import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { NotFoundError, storeFile, withTenantTx } from '@flowforge/engine';
import { audit } from '../audit.ts';
import { doc } from '../openapi.ts';
import { HttpError, guard, requireAuth } from '../rbac.ts';
import { IdParams, UploadBody } from '../schemas.ts';
import type { AppDeps } from '../types.ts';

export function registerFileRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.post(
    '/files',
    {
      schema: doc('files', 'Upload a receipt (base64 JSON body, max 5 MB)', { body: UploadBody }),
      preHandler: guard('files:upload'),
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const body = UploadBody.parse(req.body);
      const content = Buffer.from(body.content_base64, 'base64');
      const stored = await withTenantTx(deps.pool, auth.tenantId, async (tx) => {
        let file;
        try {
          file = await storeFile(tx, deps.config.FILES_DIR, {
            filename: body.filename,
            contentType: body.content_type,
            content,
            uploadedBy: auth.userId,
          });
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        await audit(tx, auth.userId, 'file.upload', 'file', file.id, {
          filename: file.filename,
          size: file.size_bytes,
        });
        return file;
      });
      return reply.code(201).send(stored);
    },
  );

  app.get(
    '/files/:id',
    { schema: doc('files', 'Download a file', { params: IdParams }), preHandler: guard('files:upload') },
    async (req, reply) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      const row = await withTenantTx(deps.pool, auth.tenantId, (tx) =>
        tx.maybeOne<{ filename: string; content_type: string; storage_path: string }>(
          'SELECT filename, content_type, storage_path FROM files WHERE id = $1',
          [id],
        ),
      );
      if (!row) throw new NotFoundError('file not found');
      const content = await readFile(join(deps.config.FILES_DIR, row.storage_path));
      reply.header('content-type', row.content_type);
      reply.header('content-disposition', `attachment; filename="${row.filename.replace(/"/g, '')}"`);
      return reply.send(content);
    },
  );
}
