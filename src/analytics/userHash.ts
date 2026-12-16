import { createHmac } from 'node:crypto';

export type UserHasher = (userId: unknown) => string | null;

const SNOWFLAKE = /^\d{5,25}$/;

export function createUserHasher(secret: string | null | undefined): UserHasher {
  const key = String(secret ?? '').trim();
  if (!key) return () => null;
  const cache = new Map<string, string>();
  return (userId: unknown) => {
    const id = String(userId ?? '').trim();
    if (!SNOWFLAKE.test(id)) return null;
    const cached = cache.get(id);
    if (cached) return cached;
    const hash = createHmac('sha256', key).update(id).digest('base64url').slice(0, 22);
    if (cache.size >= 50_000) cache.clear();
    cache.set(id, hash);
    return hash;
  };
}
