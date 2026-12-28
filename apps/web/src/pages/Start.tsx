import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { applyInputDefaults, validateInput, type InputSchema } from '@flowforge/dsl';
import { api, fileToBase64 } from '../api.ts';
import { Empty, ErrorBox, PageHeader } from '../components/ui.tsx';
import { navigate } from '../router.ts';
import type { DefinitionSummary } from '../types.ts';

/** Start form generated from the definition's input_schema (same schema the API validates with). */
export function StartPage(): JSX.Element {
  const defs = useQuery({ queryKey: ['definitions'], queryFn: () => api<DefinitionSummary[]>('GET', '/definitions') });
  const latest = useMemo(() => {
    const map = new Map<string, DefinitionSummary>();
    for (const d of defs.data ?? []) if (d.status === 'PUBLISHED' && !map.has(d.key)) map.set(d.key, d);
    return [...map.values()];
  }, [defs.data]);
  const [selected, setSelected] = useState<string | null>(null);
  const def = latest.find((d) => d.key === selected) ?? null;

  return (
    <div>
      <PageHeader title="Start a workflow" subtitle="Pick a published workflow and fill in its input." />
      {defs.error ? <ErrorBox error={defs.error} /> : null}
      <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
        <ul className="space-y-2" aria-label="Published workflows">
          {latest.map((d) => (
            <li key={d.key}>
              <button
                className={`card w-full p-3 text-left hover:border-indigo-300 ${selected === d.key ? 'border-indigo-500 ring-1 ring-indigo-500' : ''}`}
                onClick={() => setSelected(d.key)}
              >
                <div className="font-medium">{d.name}</div>
                <div className="text-xs text-slate-500">
                  {d.key} · v{d.version}
                </div>
                {d.description && <p className="mt-1 line-clamp-2 text-xs text-slate-600">{d.description}</p>}
              </button>
            </li>
          ))}
          {!defs.isLoading && latest.length === 0 && <Empty>No published workflows yet.</Empty>}
        </ul>
        {def ? <StartForm key={def.key} def={def} /> : <Empty>Select a workflow on the left.</Empty>}
      </div>
    </div>
  );
}

function StartForm({ def }: { def: DefinitionSummary }): JSX.Element {
  const schema = (def.input_schema ?? undefined) as InputSchema | undefined;
  const [values, setValues] = useState<Record<string, unknown>>(() => applyInputDefaults(schema, {}));
  const [uploading, setUploading] = useState(false);
  const start = useMutation({
    mutationFn: (input: Record<string, unknown>) =>
      api<{ id: string }>('POST', '/instances', { definition_key: def.key, input }),
    onSuccess: (res) => navigate(`/instances/${res.id}`),
  });
  const issues = validateInput(schema, clean(values));

  async function upload(name: string, file: File | undefined): Promise<void> {
    if (!file) return;
    setUploading(true);
    try {
      const res = await api<{ id: string }>('POST', '/files', {
        filename: file.name,
        content_type: file.type || 'text/plain',
        content_base64: await fileToBase64(file),
      });
      setValues((v) => ({ ...v, [name]: res.id }));
    } finally {
      setUploading(false);
    }
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    start.mutate(clean(values));
  }

  return (
    <form className="card space-y-4 p-5" onSubmit={submit} aria-label={`Start ${def.name}`}>
      <h2 className="text-lg font-semibold">{def.name}</h2>
      {Object.entries(schema?.properties ?? {}).map(([name, prop]) => {
        const id = `in-${name}`;
        const required = schema?.required?.includes(name);
        const label = `${prop.title ?? name}${required ? ' *' : ''}`;
        const set = (v: unknown): void => setValues((cur) => ({ ...cur, [name]: v }));
        let control: JSX.Element;
        if (prop.enum) {
          control = (
            <select id={id} className="input" value={String(values[name] ?? '')} onChange={(e) => set(e.target.value)}>
              <option value="">—</option>
              {prop.enum.map((o) => (
                <option key={String(o)} value={String(o)}>
                  {String(o)}
                </option>
              ))}
            </select>
          );
        } else if (prop.format === 'file') {
          control = (
            <div className="flex items-center gap-2">
              <input
                id={id}
                type="file"
                accept=".txt,.pdf,.png,.jpg,.jpeg,.webp,.json"
                onChange={(e) => void upload(name, e.target.files?.[0])}
              />
              {uploading ? (
                <span className="text-xs text-slate-500">uploading…</span>
              ) : values[name] ? (
                <span className="text-xs text-emerald-700">uploaded ✓</span>
              ) : null}
            </div>
          );
        } else if (prop.type === 'boolean') {
          control = (
            <input id={id} type="checkbox" checked={Boolean(values[name])} onChange={(e) => set(e.target.checked)} />
          );
        } else if (prop.type === 'number' || prop.type === 'integer') {
          control = (
            <input
              id={id}
              type="number"
              step="any"
              className="input"
              value={values[name] === undefined ? '' : String(values[name])}
              onChange={(e) => set(e.target.value === '' ? undefined : Number(e.target.value))}
            />
          );
        } else {
          control = (
            <input
              id={id}
              type={prop.format === 'date' ? 'date' : prop.format === 'email' ? 'email' : 'text'}
              className="input"
              value={String(values[name] ?? '')}
              onChange={(e) => set(e.target.value)}
            />
          );
        }
        return (
          <div key={name}>
            <label className="label" htmlFor={id}>
              {label}
            </label>
            {control}
            {prop.description && <p className="mt-1 text-xs text-slate-500">{prop.description}</p>}
          </div>
        );
      })}
      {issues.length > 0 && (
        <p className="text-xs text-slate-500">
          To start: {issues.map((i) => `${i.path.replace('input.', '')} ${i.message}`).join('; ')}
        </p>
      )}
      <ErrorBox error={start.error} />
      <button type="submit" className="btn-primary" disabled={issues.length > 0 || start.isPending}>
        Start {def.name}
      </button>
    </form>
  );
}

function clean(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined && v !== ''));
}
