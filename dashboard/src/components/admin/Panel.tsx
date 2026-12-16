'use client';

import type { ReactNode } from 'react';

export function Panel({ title, sub, children, wide, actions }: { title: string; sub?: ReactNode; children: ReactNode; wide?: boolean; actions?: ReactNode }) {
  return (
    <section className={`admin-panel${wide ? ' wide' : ''}`}>
      <div className="admin-panel-head">
        <div>
          <h2>{title}</h2>
          {sub ? <p className="admin-muted">{sub}</p> : null}
        </div>
        {actions ? <div className="admin-panel-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Loading({ error, loading }: { error: string | null; loading: boolean }) {
  if (error) return <div className="admin-error">{error}</div>;
  if (loading) return <div className="admin-loading">Loading</div>;
  return null;
}

export function Tiles({ children }: { children: ReactNode }) {
  return <div className="admin-tiles">{children}</div>;
}

export function Grid({ children }: { children: ReactNode }) {
  return <div className="admin-grid">{children}</div>;
}

export function GuildLink({ id, name, onOpen }: { id: string; name: string | null | undefined; onOpen?: (id: string) => void }) {
  if (!onOpen) return <span>{name || id}</span>;
  return (
    <button type="button" className="admin-link" onClick={(event) => { event.stopPropagation(); onOpen(id); }}>
      {name || id}
    </button>
  );
}
