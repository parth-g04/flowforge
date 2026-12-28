import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { isUuid, withSystemTx, withTenantTx, type Tx } from '@flowforge/engine';
import { audit } from '../audit.ts';
import { DUMMY_HASH, verifyPassword } from '../auth/passwords.ts';
import { newRefreshToken, parseRefreshToken, type AuthContext } from '../auth/tokens.ts';
import { doc } from '../openapi.ts';
import { HttpError, requireAuth } from '../rbac.ts';
import { LoginBody, RefreshBody } from '../schemas.ts';
import type { AppDeps } from '../types.ts';

interface UserRow {
  id: string;
  email: string;
  name: string;
  roles: string[];
  password_hash: string;
  active: boolean;
}

/**
 * Login + refresh-token rotation with reuse detection: every refresh revokes the presented token
 * and issues a new one in the same "family". Presenting an already-revoked token means it was
 * stolen (or replayed), so the whole family is revoked and the user must log in again.
 */
export function registerAuthRoutes(app: FastifyInstance, deps: AppDeps): void {
  const issue = async (ctx: AuthContext, familyId: string, tx: Tx) => {
    const refresh = newRefreshToken(ctx.tenantId);
    const expires = new Date(Date.now() + deps.config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
    const row = await tx.one<{ id: string }>(
      `INSERT INTO refresh_tokens (tenant_id, user_id, token_hash, family_id, expires_at) VALUES (ff_current_tenant(), $1, $2, $3, $4) RETURNING id`,
      [ctx.userId, refresh.hash, familyId, expires],
    );
    const access = await deps.tokens.signAccess(ctx);
    return {
      id: row.id,
      body: {
        access_token: access,
        refresh_token: refresh.token,
        token_type: 'Bearer',
        expires_in: 900,
        user: publicUser(ctx),
      },
    };
  };

  app.post(
    '/auth/login',
    { schema: doc('auth', 'Log in with tenant slug, email and password', { body: LoginBody, public: true }) },
    async (req) => {
      const body = LoginBody.parse(req.body);
      const tenantId = await withSystemTx(
        deps.pool,
        async (tx) =>
          (await tx.maybeOne<{ id: string | null }>('SELECT ff_tenant_by_slug($1) AS id', [body.tenant]))?.id ?? null,
      );
      if (!tenantId) {
        await verifyPassword(DUMMY_HASH, body.password);
        throw new HttpError(401, 'invalid credentials');
      }
      return withTenantTx(deps.pool, tenantId, async (tx) => {
        const user = await tx.maybeOne<UserRow>(
          'SELECT id, email, name, roles, password_hash, active FROM users WHERE lower(email) = lower($1)',
          [body.email],
        );
        const ok = await verifyPassword(user?.password_hash ?? DUMMY_HASH, body.password);
        if (!user || !ok || !user.active) {
          if (user) await audit(tx, user.id, 'auth.login_failed', 'user', user.id);
          throw new HttpError(401, 'invalid credentials');
        }
        const ctx: AuthContext = { userId: user.id, tenantId, email: user.email, name: user.name, roles: user.roles };
        const issued = await issue(ctx, randomUUID(), tx);
        await audit(tx, user.id, 'auth.login', 'user', user.id);
        return issued.body;
      });
    },
  );

  app.post(
    '/auth/refresh',
    { schema: doc('auth', 'Rotate a refresh token', { body: RefreshBody, public: true }) },
    async (req) => {
      const body = RefreshBody.parse(req.body);
      const parsed = parseRefreshToken(body.refresh_token);
      if (!parsed || !isUuid(parsed.tenantId)) throw new HttpError(401, 'invalid refresh token');
      const outcome = await withTenantTx(deps.pool, parsed.tenantId, async (tx) => {
        const tok = await tx.maybeOne<{
          id: string;
          user_id: string;
          family_id: string;
          expires_at: Date;
          revoked_at: Date | null;
        }>(
          'SELECT id, user_id, family_id, expires_at, revoked_at FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE',
          [parsed.hash],
        );
        if (!tok) return { error: 'invalid refresh token' } as const;
        if (tok.revoked_at) {
          await tx.exec('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE family_id = $1', [
            tok.family_id,
          ]);
          await audit(tx, tok.user_id, 'auth.refresh_reuse_detected', 'user', tok.user_id, {
            family_id: tok.family_id,
          });
          return { error: 'refresh token reuse detected; please log in again' } as const;
        }
        if (tok.expires_at.getTime() < Date.now()) return { error: 'refresh token expired' } as const;
        const user = await tx.maybeOne<UserRow>(
          'SELECT id, email, name, roles, password_hash, active FROM users WHERE id = $1',
          [tok.user_id],
        );
        if (!user?.active) return { error: 'user disabled' } as const;
        const issued = await issue(
          { userId: user.id, tenantId: parsed.tenantId, email: user.email, name: user.name, roles: user.roles },
          tok.family_id,
          tx,
        );
        await tx.exec('UPDATE refresh_tokens SET revoked_at = now(), replaced_by = $2 WHERE id = $1', [
          tok.id,
          issued.id,
        ]);
        return { ok: issued.body } as const;
      });
      // Revocations above must COMMIT, so the error is raised after the transaction.
      if (outcome.error !== undefined) throw new HttpError(401, outcome.error);
      return outcome.ok;
    },
  );

  app.post(
    '/auth/logout',
    { schema: doc('auth', 'Revoke the refresh-token family', { body: RefreshBody, public: true }) },
    async (req, reply) => {
      const body = RefreshBody.parse(req.body);
      const parsed = parseRefreshToken(body.refresh_token);
      if (parsed && isUuid(parsed.tenantId)) {
        await withTenantTx(deps.pool, parsed.tenantId, async (tx) => {
          const tok = await tx.maybeOne<{ family_id: string; user_id: string }>(
            'SELECT family_id, user_id FROM refresh_tokens WHERE token_hash = $1',
            [parsed.hash],
          );
          if (!tok) return;
          await tx.exec('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE family_id = $1', [
            tok.family_id,
          ]);
          await audit(tx, tok.user_id, 'auth.logout', 'user', tok.user_id);
        });
      }
      return reply.code(204).send();
    },
  );

  app.get('/me', { schema: doc('auth', 'Current user') }, async (req) => publicUser(requireAuth(req)));
}

function publicUser(ctx: AuthContext): Record<string, unknown> {
  return { id: ctx.userId, tenant_id: ctx.tenantId, email: ctx.email, name: ctx.name, roles: ctx.roles };
}
