import { useEffect, useState } from 'react';
import { describeStepFields, type FieldSpec } from '@flowforge/dsl';
import type { DraftDefinition, Steps } from './graph.ts';

const LINK_FIELDS = new Set(['next', 'branches', 'fallback', 'compensate']);

interface Props {
  def: DraftDefinition;
  stepId: string;
  issues: string[];
  onChange(step: Steps[string]): void;
  onRename(to: string): void;
  onDelete(): void;
  onSetStart(): void;
}

/** Side-panel form generated from the step's Zod schema (packages/dsl describeStepFields). */
export function SidePanel({ def, stepId, issues, onChange, onRename, onDelete, onSetStart }: Props): JSX.Element {
  const step = def.steps[stepId] as Steps[string];
  const fields = describeStepFields(step.type).filter((f) => !LINK_FIELDS.has(f.name));
  const [newId, setNewId] = useState(stepId);
  useEffect(() => setNewId(stepId), [stepId]);
  const others = Object.keys(def.steps).filter((id) => id !== stepId);
  const set = (name: string, value: unknown): void => {
    const copy = { ...step } as Record<string, unknown>;
    if (value === undefined || value === '') delete copy[name];
    else copy[name] = value;
    onChange(copy as Steps[string]);
  };

  return (
    <aside className="space-y-4" aria-label={`Step ${stepId}`}>
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <label className="label" htmlFor="step-id">
            Step id ({step.type})
          </label>
          <input
            id="step-id"
            className="input font-mono"
            value={newId}
            onChange={(e) => setNewId(e.target.value.replace(/[^a-z0-9_]/g, ''))}
            onBlur={() => newId !== stepId && onRename(newId)}
          />
        </div>
        {def.start !== stepId && (
          <button className="btn-secondary" onClick={onSetStart}>
            Set start
          </button>
        )}
        <button className="btn-danger" onClick={onDelete} aria-label={`Delete step ${stepId}`}>
          Delete
        </button>
      </div>

      {fields.map((f) => (
        <FieldEditor
          key={`${stepId}-${f.name}`}
          field={f}
          value={(step as Record<string, unknown>)[f.name]}
          onChange={(v) => set(f.name, v)}
        />
      ))}

      <Connections step={step} others={others} onChange={onChange} />

      {issues.length > 0 && (
        <div role="alert" className="rounded-md border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">
          <ul className="list-disc pl-4">
            {issues.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
        </div>
      )}
    </aside>
  );
}

function FieldEditor({
  field,
  value,
  onChange,
}: {
  field: FieldSpec;
  value: unknown;
  onChange: (v: unknown) => void;
}): JSX.Element {
  const id = `f-${field.name}`;
  const label = `${field.name}${field.optional ? '' : ' *'}`;
  if (field.name === 'outcomes') {
    return (
      <div>
        <label className="label" htmlFor={id}>
          outcomes (comma separated) *
        </label>
        <input
          id={id}
          className="input"
          defaultValue={((value as string[] | undefined) ?? []).join(', ')}
          onBlur={(e) =>
            onChange(
              e.target.value
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            )
          }
        />
      </div>
    );
  }
  if (field.kind === 'enum') {
    return (
      <div>
        <label className="label" htmlFor={id}>
          {label}
        </label>
        <select
          id={id}
          className="input"
          value={String(value ?? field.defaultValue ?? '')}
          onChange={(e) => onChange(e.target.value || undefined)}
        >
          {field.optional && <option value="">—</option>}
          {(field.options ?? []).map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
      </div>
    );
  }
  if (field.kind === 'number') {
    return (
      <div>
        <label className="label" htmlFor={id}>
          {label}
        </label>
        <input
          id={id}
          type="number"
          step="any"
          className="input"
          value={value === undefined ? '' : String(value)}
          placeholder={field.defaultValue === undefined ? '' : String(field.defaultValue)}
          onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
        />
      </div>
    );
  }
  if (field.kind === 'boolean') {
    return (
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} /> {field.name}
      </label>
    );
  }
  if (field.kind === 'string') {
    return (
      <div>
        <label className="label" htmlFor={id}>
          {label}
        </label>
        <input
          id={id}
          className="input"
          value={String(value ?? '')}
          placeholder={field.defaultValue === undefined ? '' : String(field.defaultValue)}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    );
  }
  return <JsonField id={id} label={label} value={value} onChange={onChange} />;
}

function JsonField({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: unknown;
  onChange: (v: unknown) => void;
}): JSX.Element {
  const [text, setText] = useState(value === undefined ? '' : JSON.stringify(value, null, 2));
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label} (JSON)
      </label>
      <textarea
        id={id}
        className={`input font-mono text-xs ${error ? 'border-rose-400' : ''}`}
        rows={Math.min(10, Math.max(2, text.split('\n').length))}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (!text.trim()) {
            setError(null);
            onChange(undefined);
            return;
          }
          try {
            onChange(JSON.parse(text));
            setError(null);
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      />
      {error && <p className="mt-1 text-xs text-rose-600">{error}</p>}
    </div>
  );
}

function StepSelect({
  id,
  label,
  value,
  others,
  onChange,
}: {
  id: string;
  label: string;
  value: string | undefined;
  others: string[];
  onChange: (v: string | undefined) => void;
}): JSX.Element {
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="input font-mono"
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value || undefined)}
      >
        <option value="">— none —</option>
        {others.map((o) => (
          <option key={o}>{o}</option>
        ))}
      </select>
    </div>
  );
}

/** Keyboard-accessible alternative to dragging edges on the canvas. */
function Connections({
  step,
  others,
  onChange,
}: {
  step: Steps[string];
  others: string[];
  onChange: (s: Steps[string]) => void;
}): JSX.Element | null {
  const s = step as Record<string, unknown> & Steps[string];
  const patch = (k: string, v: unknown): void => {
    const copy = { ...s } as Record<string, unknown>;
    if (v === undefined) delete copy[k];
    else copy[k] = v;
    onChange(copy as Steps[string]);
  };
  const nextMap = (s.next && typeof s.next === 'object' ? s.next : {}) as Record<string, string>;
  const setMapped = (key: string, v: string | undefined): void => {
    const n = { ...nextMap };
    if (v) n[key] = v;
    else delete n[key];
    patch('next', n);
  };
  if (s.type === 'end') return null;
  return (
    <fieldset className="space-y-2 rounded-md border border-slate-200 p-3">
      <legend className="px-1 text-xs font-semibold text-slate-500">Connections</legend>
      {s.type === 'human_task' &&
        ((s.outcomes as string[] | undefined) ?? []).map((o) => (
          <StepSelect
            key={o}
            id={`next-${o}`}
            label={`on "${o}" go to`}
            value={nextMap[o]}
            others={others}
            onChange={(v) => setMapped(o, v)}
          />
        ))}
      {s.type === 'condition' && (
        <>
          <StepSelect
            id="next-true"
            label="if true"
            value={nextMap.true}
            others={others}
            onChange={(v) => setMapped('true', v)}
          />
          <StepSelect
            id="next-false"
            label="if false"
            value={nextMap.false}
            others={others}
            onChange={(v) => setMapped('false', v)}
          />
        </>
      )}
      {s.type === 'parallel' && (
        <div>
          <span className="label">branches</span>
          {others.map((o) => (
            <label key={o} className="mr-3 inline-flex items-center gap-1 text-xs">
              <input
                type="checkbox"
                checked={((s.branches as string[] | undefined) ?? []).includes(o)}
                onChange={(e) => {
                  const cur = (s.branches as string[] | undefined) ?? [];
                  patch('branches', e.target.checked ? [...cur, o] : cur.filter((b) => b !== o));
                }}
              />
              <span className="font-mono">{o}</span>
            </label>
          ))}
        </div>
      )}
      {s.type === 'ai_extract' && (
        <StepSelect
          id="next-fallback"
          label="low confidence → (human task)"
          value={s.fallback as string | undefined}
          others={others}
          onChange={(v) => patch('fallback', v)}
        />
      )}
      {s.type !== 'human_task' && s.type !== 'condition' && (
        <StepSelect
          id="next"
          label={s.type === 'parallel' ? 'after join' : 'next'}
          value={typeof s.next === 'string' ? s.next : undefined}
          others={others}
          onChange={(v) => patch('next', v)}
        />
      )}
      {(s.type === 'http' || s.type === 'email' || s.type === 'set_vars') && (
        <StepSelect
          id="compensate"
          label="compensate with"
          value={s.compensate as string | undefined}
          others={others}
          onChange={(v) => patch('compensate', v)}
        />
      )}
    </fieldset>
  );
}
