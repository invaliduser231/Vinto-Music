import { getAuthSession } from './auth-server';

export type AdminIdentity = { userId: string; username: string; preview: boolean };

export function readAdminUserIds(): Set<string> {
  return new Set(
    String(process.env.ADMIN_USER_IDS?.trim() || process.env.BOT_OWNER_USER_ID || '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => /^\d+$/.test(entry)),
  );
}

export function adminPreviewEnabled(): boolean {
  return process.env.ADMIN_PREVIEW === '1' && process.env.NODE_ENV !== 'production';
}

export async function resolveAdmin(): Promise<AdminIdentity | null> {
  if (adminPreviewEnabled()) return { userId: '0', username: 'preview', preview: true };
  const session = await getAuthSession();
  if (!session) return null;
  if (!readAdminUserIds().has(session.userId)) return null;
  return { userId: session.userId, username: session.username, preview: false };
}
