import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api.ts';
import { Empty, ErrorBox, PageHeader, StatusBadge, timeAgo } from '../components/ui.tsx';
import type { InstanceSummary } from '../types.ts';

const STATUSES = ['', 'RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'COMPENSATING', 'CANCELLED'];

export function InstancesPage(): JSX.Element {
  const [status, setStatus] = useState('');
  const list = useQuery({
    queryKey: ['instances', status],
    queryFn: () => api<InstanceSummary[]>('GET', `/instances?limit=100${status ? `&status=${status}` : ''}`),
    refetchInterval: 3000,
  });
  return (
    <div>
      <PageHeader
        title="Instances"
        subtitle="Every workflow run you can see. Click one for its timeline."
        actions={
          <select
            aria-label="Filter by status"
            className="input w-44"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s || 'All statuses'}
              </option>
            ))}
          </select>
        }
      />
      <ErrorBox error={list.error} />
      {(list.data ?? []).length === 0 && !list.isLoading ? (
        <Empty>No instances yet.</Empty>
      ) : (
        <div className="card overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-3 py-2">Workflow</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Current step</th>
                <th className="px-3 py-2">Started by</th>
                <th className="px-3 py-2">Started</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(list.data ?? []).map((i) => (
                <tr key={i.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2">
                    <a className="font-medium text-indigo-700 hover:underline" href={`#/instances/${i.id}`}>
                      {i.definition_name}
                    </a>
                    <span className="ml-1 text-xs text-slate-400">v{i.definition_version}</span>
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge status={i.status} />
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">{i.current_steps.join(', ') || '—'}</td>
                  <td className="px-3 py-2">{i.started_by_name ?? '—'}</td>
                  <td className="px-3 py-2 text-slate-500">{timeAgo(i.started_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
