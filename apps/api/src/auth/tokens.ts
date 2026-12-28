import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';

export interface AuthContext {
  userId: string;
  tenantId: string;
  email: string;
  name: string;
  roles: string[];
}

const ISSUER = 'flowforge';
const AUDIENCE = 'flowforge-api';

/** HS256 access tokens (short-lived; 15 minutes by default). */
export class TokenService {
  private readonly key: Uint8Array;
  private readonly accessTtl: string;
  constructor(secret: string, accessTtl: string) {
    this.key = new TextEncoder().encode(secret);
    this.accessTtl = accessTtl;
  }

  async signAccess(ctx: AuthContext): Promise<string> {
    return new SignJWT({ tid: ctx.tenantId, roles: ctx.roles, email: ctx.email, name: ctx.name })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(ctx.userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(this.accessTtl)
      .sign(this.key);
  }

  /** Verify signature, issuer, audience and expiry; returns null for any invalid token. */
  async verifyAccess(token: string): Promise<AuthContext | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ['HS256'],
      });
      const roles = Array.isArray(payload.roles) ? payload.roles.filter((r): r is string => typeof r === 'string') : [];
      if (typeof payload.sub !== 'string' || typeof payload.tid !== 'string') return null;
      return {
        userId: payload.sub,
        tenantId: payload.tid,
        roles,
        email: typeof payload.email === 'string' ? payload.email : '',
        name: typeof payload.name === 'string' ? payload.name : '',
      };
    } catch {
      return null;
    }
  }
}

/** Opaque refresh token: "<tenantId>.<random>"; only its SHA-256 is stored. */
export function newRefreshToken(tenantId: string): { token: string; hash: string } {
  const raw = randomBytes(32).toString('base64url');
  const token = `${tenantId}.${raw}`;
  return { token, hash: sha256(token) };
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function parseRefreshToken(token: string): { tenantId: string; hash: string } | null {
  const dot = token.indexOf('.');
  if (dot !== 36) return null;
  return { tenantId: token.slice(0, 36), hash: sha256(token) };
}

export function constantTimeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
