import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { api, type SessionUser } from '../api.ts';
import { ErrorBox, Json, PageHeader, StatusBadge } from '../components/ui.tsx';
import { useInstanceEvents } from '../hooks.ts';
import type { InstanceDetail } from '../types.ts';

const KIND_LABEL: Record<string, string> = {
  EXECUTE: 'run',
  COMPENSATE: 'compensate',
  JOIN: 'join',
  HUMAN: 'decision',
  TIMER: 'timer',
  SYSTEM: 'system',
};

export function InstanceDetailPage({ id, user }: { id: string; user: SessionUser }): JSX.Element {
  const qc = useQueryClient();
  const [live, setLive] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['instance', id],
    queryFn: () => api<InstanceDetail>('GET', `/instances/${id}`),
    refetchInterval: 10_000,
  });
  const onEvent = useCallback((type: string) => setLive(type), []);
  useInstanceEvents(id, onEvent);
  const cancel = useMutation({
    mutationFn: () => api('POST', `/instances/${id}/cancel`, { reason: 'cancelled from UI' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['instance', id] }),
  });
  const inst = q.data;
  if (q.error) return <ErrorBox error={q.error} />;
  if (!inst) return <p className="text-sm text-slate-500">Loading…</p>;
  const active = inst.status === 'RUNNING' || inst.status === 'WAITING';
  const canCancel = active && (inst.started_by === user.id || user.roles.includes('admin'));

  return (
    <div className="space-y-5">
      <PageHeader
        title={`${inst.definition_name} · v${inst.definition_version}`}
        subtitle={`Instance ${inst.id}`}
        actions={
          <>
            <span aria-live="polite" className="self-center text-xs text-slate-400">
              {live ? `live: ${live}` : 'live updates on'}
            </span>
            <span data-testid="instance-status" className="self-center">
              <StatusBadge status={inst.status} />
            </span>
            {canCancel && (
              <button className="btn-danger" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
                Cancel (compensate)
              </button>
            )}
          </>
        }
      />
      {inst.error && <ErrorBox error={{ message: inst.error }} />}
      <ErrorBox error={cancel.error} />
      <div className="grid gap-4 lg:grid-cols-3">
        <section className="card p-4">
          <h2 className="label">Input</h2>
          <Json value={inst.input} />
        </section>
        <section className="card p-4">
          <h2 className="label">Variables</h2>
          <Json value={inst.vars} />
        </section>
        <section className="card p-4">
          <h2 className="label">Now</h2>
          <p className="text-sm">
            Current steps: <span className="font-mono">{inst.current_steps.join(', ') || '—'}</span>
          </p>
          {inst.open_tasks.map((t) => (
            <p key={t.id} className="mt-1 text-xs text-slate-600">
              {t.kind} {t.step_id}: {t.status} (attempt {t.attempt}/{t.max_attempts})
              {t.last_error ? ` — ${t.last_error}` : ''}
            </p>
          ))}
          {inst.context.result !== undefined && (
            <>
              <h3 className="label mt-3">Result</h3>
              <Json value={inst.context.result} />
            </>
          )}
        </section>
      </div>

      <section className="card overflow-x-auto">
        <h2 className="border-b border-slate-200 px-4 py-2 text-sm font-semibold">Timeline</h2>
        <ol className="divide-y divide-slate-100" data-testid="timeline">
          {inst.timeline.map((row) => {
            const ms = Number(row.duration_ms);
            const comp = row.kind === 'COMPENSATE';
            return (
              <li
                key={row.id}
                className={`grid grid-cols-[1.5rem_1fr_auto] items-start gap-3 px-4 py-2 text-sm ${comp ? 'bg-fuchsia-50' : ''}`}
              >
                <span
                  aria-hidden
                  className={`mt-1.5 h-2.5 w-2.5 rounded-full ${row.status === 'SUCCEEDED' ? 'bg-emerald-500' : row.status === 'RETRYING' ? 'bg-orange-400' : row.status === 'FAILED' ? 'bg-rose-500' : 'bg-slate-300'}`}
                />
                <div>
                  <span className="font-mono font-medium">{row.step_id}</span>{' '}
                  <span className="text-xs text-slate-500">
                    {row.step_type} · {KIND_LABEL[row.kind] ?? row.kind} · attempt {row.attempt}
                    {row.worker_id ? ` · ${row.worker_id}` : ''}
                  </span>
                  {row.error && <p className="text-xs text-rose-700">{row.error}</p>}
                </div>
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  {Number.isFinite(ms) && (
                    <span>{ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`}</span>
                  )}
                  <StatusBadge status={row.status} />
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      {inst.human_tasks.length > 0 && (
        <section className="card p-4">
          <h2 className="mb-2 text-sm font-semibold">Human tasks</h2>
          <ul className="space-y-1 text-sm">
            {inst.human_tasks.map((h) => (
              <li key={h.id} className="flex flex-wrap items-center gap-2">
                <StatusBadge status={h.status} /> {h.title}
                {h.outcome && (
                  <span className="text-slate-600">
                    → {h.outcome}
                    {h.decided_by_name ? ` by ${h.decided_by_name}` : ''}
                  </span>
                )}
                {h.escalation_level > 0 && (
                  <span className="text-xs text-rose-700">escalated ×{h.escalation_level}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
