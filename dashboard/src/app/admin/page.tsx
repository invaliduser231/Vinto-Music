import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { resolveAdmin } from '@/lib/admin-access';
import { AdminApp } from '@/components/admin/AdminApp';
import '@/styles/admin.css';

export const metadata: Metadata = {
  title: 'Vinto Admin',
  robots: { index: false, follow: false },
};

export default async function AdminPage() {
  const admin = await resolveAdmin();
  if (!admin) notFound();
  return <AdminApp username={admin.username} preview={admin.preview} />;
}
