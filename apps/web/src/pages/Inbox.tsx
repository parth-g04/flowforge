import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { formatDurationMs } from '@flowforge/dsl';
import { api } from '../api.ts';
import { Empty, ErrorBox, PageHeader, StatusBadge, timeAgo } from '../components/ui.tsx';
import { useNow, useServerOffset } from '../hooks.ts';
import type { FormFieldSpec, InboxItem } from '../types.ts';

export function InboxPage(): JSX.Element {
  const inbox = useQuery({
    queryKey: ['inbox'],
    queryFn: () => api<InboxItem[]>('GET', '/inbox'),
    refetchInterval: 4000,
  });
  const offset = useServerOffset();
  const now = useNow() + offset;
  return (
    <div>
      <PageHeader title="Inbox" subtitle="Approvals waiting for you or one of your roles." />
      <ErrorBox error={inbox.error} />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" data-testid="inbox-list">
        {(inbox.data ?? []).map((item) => (
          <TaskCard key={item.id} item={item} now={now} />
        ))}
      </div>
      {!inbox.isLoading && (inbox.data ?? []).length === 0 && <Empty>Nothing to decide. 🎉</Empty>}
    </div>
  );
}

function SlaCountdown({ due, now }: { due: string | null; now: number }): JSX.Element | null {
  if (!due) return null;
  const left = new Date(due).getTime() - now;
  const overdue = left < 0;
  return (
    <span
      className={`text-xs font-medium ${overdue ? 'text-rose-700' : left < 4 * 3_600_000 ? 'text-amber-700' : 'text-slate-500'}`}
      title={`SLA due ${new Date(due).toLocaleString()}`}
    >
      ⏱ {overdue ? `overdue by ${formatDurationMs(-left)}` : `${formatDurationMs(left)} left`}
    </span>
  );
}

function TaskCard({ item, now }: { item: InboxItem; now: number }): JSX.Element {
  const qc = useQueryClient();
  const fields = item.form.fields ?? [];
  const [data, setData] = useState<Record<string, unknown>>(() => ({ ...(item.form.prefill ?? {}) }));
  const [comment, setComment] = useState('');
  const decide = useMutation({
    mutationFn: (outcome: string) =>
      api('POST', `/human-tasks/${item.id}/decide`, {
        outcome,
        data: pick(data, fields),
        ...(comment ? { comment } : {}),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['inbox'] }),
  });
  return (
    <article className="card flex flex-col gap-3 p-4" aria-label={item.title} data-testid="inbox-card">
      <header className="flex items-start justify-between gap-2">
        <div>
          <h2 className="font-semibold">{item.title}</h2>
          <p className="text-xs text-slate-500">
            {item.definition_name} · by {item.started_by_name ?? 'system'} · {timeAgo(item.created_at, now)}
          </p>
        </div>
        {item.status === 'ESCALATED' && <StatusBadge status="ESCALATED" />}
      </header>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        {Object.entries(item.input)
          .slice(0, 6)
          .map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-slate-500">{k}</dt>
              <dd className="truncate font-medium">{String(v)}</dd>
            </div>
          ))}
      </dl>
      <SlaCountdown due={item.due_at} now={now} />
      {fields.map((f) => (
        <FormControl
          key={f.name}
          field={f}
          value={data[f.name]}
          onChange={(v) => setData((d) => ({ ...d, [f.name]: v }))}
          idPrefix={item.id}
        />
      ))}
      {!fields.some((f) => f.name === 'comment') && (
        <div>
          <label className="label" htmlFor={`c-${item.id}`}>
            Decision note
          </label>
          <textarea
            id={`c-${item.id}`}
            className="input"
            rows={2}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
        </div>
      )}
      <ErrorBox error={decide.error} />
      <div className="mt-auto flex flex-wrap gap-2">
        {item.outcomes.map((o) => (
          <button
            key={o}
            className={/reject|deny|decline/.test(o) ? 'btn-danger' : 'btn-success'}
            disabled={decide.isPending}
            onClick={() => decide.mutate(o)}
          >
            {o.replace(/_/g, ' ')}
          </button>
        ))}
      </div>
    </article>
  );
}

function FormControl({
  field,
  value,
  onChange,
  idPrefix,
}: {
  field: FormFieldSpec;
  value: unknown;
  onChange: (v: unknown) => void;
  idPrefix: string;
}): JSX.Element {
  const id = `${idPrefix}-${field.name}`;
  const label = `${field.label ?? field.name.replace(/_/g, ' ')}${field.required ? ' *' : ''}`;
  let control: JSX.Element;
  if (field.type === 'textarea')
    control = (
      <textarea
        id={id}
        className="input"
        rows={2}
        value={String(value ?? '')}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  else if (field.type === 'select')
    control = (
      <select id={id} className="input" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {(field.options ?? []).map((o) => (
          <option key={o}>{o}</option>
        ))}
      </select>
    );
  else if (field.type === 'boolean')
    control = <input id={id} type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />;
  else
    control = (
      <input
        id={id}
        className="input"
        type={field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'}
        value={value === undefined || value === null ? '' : String(value)}
        onChange={(e) =>
          onChange(field.type === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value)
        }
      />
    );
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {control}
    </div>
  );
}

function pick(data: Record<string, unknown>, fields: FormFieldSpec[]): Record<string, unknown> {
  const names = new Set(fields.map((f) => f.name));
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => names.has(k) && v !== '' && v !== undefined));
}
