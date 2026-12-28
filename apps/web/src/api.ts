/**
 * Tiny typed fetch client. Access token lives in memory; the refresh token in sessionStorage so a
 * reload keeps the session but closing the tab ends it. A 401 triggers one refresh + retry.
 */
export const API_URL: string = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:3000';

export interface SessionUser {
  id: string;
  tenant_id: string;
  email: string;
  name: string;
  roles: string[];
}

interface TokenPair {
  access_token: string;
  refresh_token: string;
  user: SessionUser;
}

const REFRESH_KEY = 'flowforge.refresh';
let accessToken: string | null = null;
let refreshing: Promise<boolean> | null = null;
const listeners = new Set<(u: SessionUser | null) => void>();

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function onSessionChange(fn: (u: SessionUser | null) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function setSession(pair: TokenPair | null): void {
  accessToken = pair?.access_token ?? null;
  const s = storage();
  if (pair) s?.setItem(REFRESH_KEY, pair.refresh_token);
  else s?.removeItem(REFRESH_KEY);
  listeners.forEach((l) => l(pair?.user ?? null));
}

export function currentAccessToken(): string | null {
  return accessToken;
}

async function raw(method: string, path: string, body?: unknown, token?: string | null): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${API_URL}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function refresh(): Promise<boolean> {
  const stored = storage()?.getItem(REFRESH_KEY);
  if (!stored) return false;
  refreshing ??= (async () => {
    const res = await raw('POST', '/auth/refresh', { refresh_token: stored });
    if (!res.ok) {
      setSession(null);
      return false;
    }
    setSession((await res.json()) as TokenPair);
    return true;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res = await raw(method, path, body, accessToken);
  if (res.status === 401 && path !== '/auth/login' && (await refresh()))
    res = await raw(method, path, body, accessToken);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data: unknown = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    const err = data as { error?: string; details?: unknown } | undefined;
    throw new ApiError(res.status, err?.error ?? `HTTP ${res.status}`, err?.details);
  }
  return data as T;
}

export async function login(tenant: string, email: string, password: string): Promise<SessionUser> {
  const pair = await api<TokenPair>('POST', '/auth/login', { tenant, email, password });
  setSession(pair);
  return pair.user;
}

export async function logout(): Promise<void> {
  const stored = storage()?.getItem(REFRESH_KEY);
  if (stored) await raw('POST', '/auth/logout', { refresh_token: stored }).catch(() => undefined);
  setSession(null);
}

/** Restore a session after reload using the stored refresh token. */
export async function resume(): Promise<SessionUser | null> {
  if (!(await refresh())) return null;
  return api<SessionUser>('GET', '/me');
}

/** Read a File as base64 for POST /files. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
