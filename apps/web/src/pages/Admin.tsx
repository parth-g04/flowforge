import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../api.ts';
import { ErrorBox, Json, PageHeader } from '../components/ui.tsx';

interface UserRow {
  id: string;
  email: string;
  name: string;
  roles: string[];
  manager_id: string | null;
  active: boolean;
}
interface AuditRow {
  id: string;
  action: string;
  entity: string;
  entity_id: string | null;
  actor_email: string | null;
  details: unknown;
  at: string;
}

export function AdminPage(): JSX.Element {
  const [tab, setTab] = useState<'users' | 'audit'>('users');
  return (
    <div>
      <PageHeader title="Admin" subtitle="Users, roles and the append-only audit log." />
      <div role="tablist" className="mb-4 flex gap-2">
        {(['users', 'audit'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            className={tab === t ? 'btn-primary' : 'btn-secondary'}
            onClick={() => setTab(t)}
          >
            {t === 'users' ? 'Users' : 'Audit log'}
          </button>
        ))}
      </div>
      {tab === 'users' ? <Users /> : <Audit />}
    </div>
  );
}

function Users(): JSX.Element {
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ['users'], queryFn: () => api<UserRow[]>('GET', '/admin/users') });
  const [form, setForm] = useState({ email: '', name: '', password: '', roles: 'employee', manager_id: '' });
  const create = useMutation({
    mutationFn: () =>
      api('POST', '/users', {
        email: form.email,
        name: form.name,
        password: form.password,
        roles: form.roles
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean),
        manager_id: form.manager_id || null,
      }),
    onSuccess: () => {
      setForm({ email: '', name: '', password: '', roles: 'employee', manager_id: '' });
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
  });
  const update = useMutation({
    mutationFn: (u: { id: string; roles?: string[]; active?: boolean }) =>
      api('PATCH', `/users/${u.id}`, { roles: u.roles, active: u.active }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['users'] }),
  });
  const byId = new Map((users.data ?? []).map((u) => [u.id, u]));
  function submit(e: FormEvent): void {
    e.preventDefault();
    create.mutate();
  }
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
      <div className="card overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200 text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
            <tr>
              <th className="px-3 py-2">Name</th>
              <th className="px-3 py-2">Email</th>
              <th className="px-3 py-2">Roles</th>
              <th className="px-3 py-2">Manager</th>
              <th className="px-3 py-2">Active</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {(users.data ?? []).map((u) => (
              <tr key={u.id}>
                <td className="px-3 py-2 font-medium">{u.name}</td>
                <td className="px-3 py-2">{u.email}</td>
                <td className="px-3 py-2">
                  <input
                    aria-label={`Roles of ${u.email}`}
                    className="input"
                    defaultValue={u.roles.join(', ')}
                    onBlur={(e) => {
                      const roles = e.target.value
                        .split(',')
                        .map((r) => r.trim())
                        .filter(Boolean);
                      if (roles.join(',') !== u.roles.join(',')) update.mutate({ id: u.id, roles });
                    }}
                  />
                </td>
                <td className="px-3 py-2 text-slate-600">
                  {u.manager_id ? (byId.get(u.manager_id)?.name ?? '?') : '—'}
                </td>
                <td className="px-3 py-2">
                  <input
                    type="checkbox"
                    aria-label={`Active ${u.email}`}
                    checked={u.active}
                    onChange={(e) => update.mutate({ id: u.id, active: e.target.checked })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <ErrorBox error={users.error ?? update.error} />
      </div>
      <form className="card space-y-3 p-4" onSubmit={submit} aria-label="Create user">
        <h2 className="font-semibold">New user</h2>
        {(['email', 'name', 'password', 'roles'] as const).map((k) => (
          <div key={k}>
            <label className="label" htmlFor={`nu-${k}`}>
              {k}
            </label>
            <input
              id={`nu-${k}`}
              className="input"
              type={k === 'password' ? 'password' : k === 'email' ? 'email' : 'text'}
              value={form[k]}
              onChange={(e) => setForm({ ...form, [k]: e.target.value })}
              required
            />
          </div>
        ))}
        <div>
          <label className="label" htmlFor="nu-manager">
            manager
          </label>
          <select
            id="nu-manager"
            className="input"
            value={form.manager_id}
            onChange={(e) => setForm({ ...form, manager_id: e.target.value })}
          >
            <option value="">—</option>
            {(users.data ?? []).map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </div>
        <ErrorBox error={create.error} />
        <button className="btn-primary" type="submit" disabled={create.isPending}>
          Create user
        </button>
      </form>
    </div>
  );
}

function Audit(): JSX.Element {
  const [entity, setEntity] = useState('');
  const audit = useQuery({
    queryKey: ['audit', entity],
    queryFn: () => api<AuditRow[]>('GET', `/audit?limit=200${entity ? `&entity=${entity}` : ''}`),
  });
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      <select
        aria-label="Filter by entity"
        className="input w-60"
        value={entity}
        onChange={(e) => setEntity(e.target.value)}
      >
        {['', 'workflow_definition', 'workflow_instance', 'human_task', 'user', 'file', 'tenant', 'clock'].map((e) => (
          <option key={e} value={e}>
            {e || 'All entities'}
          </option>
        ))}
      </select>
      <div className="card divide-y divide-slate-100 text-sm" data-testid="audit-list">
        {(audit.data ?? []).map((a) => (
          <div key={a.id} className="px-3 py-2">
            <button
              className="flex w-full items-center gap-3 text-left"
              onClick={() => setOpen(open === a.id ? null : a.id)}
              aria-expanded={open === a.id}
            >
              <span className="w-44 shrink-0 text-xs text-slate-500">{new Date(a.at).toLocaleString()}</span>
              <span className="font-mono text-xs font-semibold">{a.action}</span>
              <span className="truncate text-xs text-slate-500">
                {a.actor_email ?? 'system'} · {a.entity} {a.entity_id ?? ''}
              </span>
            </button>
            {open === a.id && (
              <div className="mt-2">
                <Json value={a.details} />
              </div>
            )}
          </div>
        ))}
      </div>
      <ErrorBox error={audit.error} />
    </div>
  );
}
