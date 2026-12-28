import argon2 from 'argon2';

/** argon2id with library defaults (m=64MiB, t=3, p=4): memory-hard, the OWASP-recommended choice. */
export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/** Used when the user does not exist, so response time does not reveal which emails are registered. */
export const DUMMY_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$5vC2y8n6fG3J4lC7oKq2l3Zb7d6rXqYzXg2yVt9pA0M';
