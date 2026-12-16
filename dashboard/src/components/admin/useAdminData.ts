'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type AdminState<T> = { data: T | null; error: string | null; loading: boolean; reload: () => void };

export function useAdminData<T>(route: string | null, params: Record<string, string | number | null | undefined> = {}, refreshMs = 0): AdminState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const query = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value != null && value !== '').map(([key, value]) => [key, String(value)]),
  ).toString();
  const requestId = useRef(0);

  useEffect(() => {
    if (!route) return;
    const id = requestId.current + 1;
    requestId.current = id;
    setLoading(true);
    fetch(`/api/admin/${route}${query ? `?${query}` : ''}`, { cache: 'no-store' })
      .then(async (response) => {
        const payload = await response.json().catch(() => null) as T & { error?: string } | null;
        if (requestId.current !== id) return;
        if (!response.ok) {
          setError(payload?.error ?? `Request failed (${response.status})`);
          return;
        }
        setError(null);
        setData(payload);
      })
      .catch(() => {
        if (requestId.current === id) setError('Bot API unreachable');
      })
      .finally(() => {
        if (requestId.current === id) setLoading(false);
      });
  }, [route, query, tick]);

  useEffect(() => {
    if (!refreshMs) return;
    const timer = setInterval(() => setTick((value) => value + 1), refreshMs);
    return () => clearInterval(timer);
  }, [refreshMs]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  return { data, error, loading, reload };
}

export async function adminAction(body: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  try {
    const response = await fetch('/api/admin/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => null) as { error?: string } | null;
    if (!response.ok && response.status !== 207) return { ok: false, message: payload?.error ?? `Failed (${response.status})` };
    return { ok: true, message: response.status === 207 ? 'Done, but not every shard answered' : 'Done' };
  } catch {
    return { ok: false, message: 'Bot API unreachable' };
  }
}

export function formatDate(value: unknown, withTime = true): string {
  if (!value) return '-';
  const date = new Date(String(value));
  if (!Number.isFinite(date.getTime())) return '-';
  return date.toLocaleString('en-GB', withTime
    ? { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { day: '2-digit', month: 'short', year: 'numeric' });
}

export function formatAgo(value: unknown): string {
  if (!value) return '-';
  const ms = Date.now() - new Date(String(value)).getTime();
  if (!Number.isFinite(ms)) return '-';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export function formatDuration(seconds: unknown): string {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return '-';
  if (value < 3_600) return `${Math.max(1, Math.round(value / 60))} min`;
  if (value < 172_800) return `${Math.round(value / 3_600)} h`;
  return `${Math.round(value / 86_400)} days`;
}
