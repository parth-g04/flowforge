import type { ReactNode } from 'react';

const STATUS_COLORS: Record<string, string> = {
  RUNNING: 'bg-sky-100 text-sky-800',
  WAITING: 'bg-amber-100 text-amber-800',
  COMPLETED: 'bg-emerald-100 text-emerald-800',
  SUCCEEDED: 'bg-emerald-100 text-emerald-800',
  PUBLISHED: 'bg-emerald-100 text-emerald-800',
  FAILED: 'bg-rose-100 text-rose-800',
  COMPENSATING: 'bg-fuchsia-100 text-fuchsia-800',
  CANCELLED: 'bg-slate-200 text-slate-700',
  DRAFT: 'bg-slate-100 text-slate-700',
  ARCHIVED: 'bg-slate-100 text-slate-500',
  RETRYING: 'bg-orange-100 text-orange-800',
  SKIPPED: 'bg-slate-100 text-slate-500',
  OPEN: 'bg-sky-100 text-sky-800',
  ESCALATED: 'bg-rose-100 text-rose-800',
  DONE: 'bg-emerald-100 text-emerald-800',
};

export function StatusBadge({ status }: { status: string }): JSX.Element {
  return (
    <span
      data-testid="status-badge"
      className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_COLORS[status] ?? 'bg-slate-100 text-slate-700'}`}
    >
      {status}
    </span>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}): JSX.Element {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p>}
      </div>
      {actions && <div className="flex gap-2">{actions}</div>}
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }): JSX.Element | null {
  if (!error) return null;
  const e = error as { message?: string; details?: unknown };
  const details = Array.isArray(e.details) ? (e.details as { path?: string; message?: string }[]) : [];
  return (
    <div role="alert" className="rounded-md border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
      <p className="font-medium">{e.message ?? String(error)}</p>
      {details.length > 0 && (
        <ul className="mt-1 list-disc pl-5">
          {details.map((d, i) => (
            <li key={i}>{typeof d === 'string' ? d : `${d.path ?? ''}: ${d.message ?? ''}`}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }): JSX.Element {
  return <div className="card p-8 text-center text-sm text-slate-500">{children}</div>;
}

export function Json({ value }: { value: unknown }): JSX.Element {
  return (
    <pre className="max-h-64 overflow-auto rounded-md bg-slate-900 p-3 text-xs text-slate-100">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function timeAgo(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
