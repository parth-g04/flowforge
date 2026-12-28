import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  useReactFlow,
  type Connection,
  type Edge,
  type NodeChange,
} from '@xyflow/react';
import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { EXAMPLE_DEFINITIONS, STEP_TYPES, newStepTemplate, validateDefinition, type StepType } from '@flowforge/dsl';
import { api } from '../api.ts';
import { ErrorBox, StatusBadge } from '../components/ui.tsx';
import {
  autoLayout,
  connect,
  issuesByStep,
  removeStep,
  renameStep,
  safeEdges,
  type DraftDefinition,
  type Steps,
} from '../designer/graph.ts';
import { SidePanel } from '../designer/SidePanel.tsx';
import { STEP_STYLE, StepNode, type StepFlowNode } from '../designer/StepNode.tsx';
import { navigate } from '../router.ts';
import type { DefinitionDetail, DefinitionSummary } from '../types.ts';

const nodeTypes = { step: StepNode };
const BLANK: DraftDefinition = {
  key: 'new_workflow',
  name: 'New workflow',
  start: 'done',
  steps: { done: { type: 'end' } },
};

export function DesignerPage({ definitionId }: { definitionId?: string }): JSX.Element {
  return (
    <ReactFlowProvider>
      <Designer key={definitionId ?? 'new'} definitionId={definitionId} />
    </ReactFlowProvider>
  );
}

function Designer({ definitionId }: { definitionId?: string }): JSX.Element {
  const qc = useQueryClient();
  const flow = useReactFlow();
  const record = useQuery({
    queryKey: ['definition', definitionId],
    queryFn: () => api<DefinitionDetail>('GET', `/definitions/${definitionId}`),
    enabled: Boolean(definitionId),
  });
  const all = useQuery({ queryKey: ['definitions'], queryFn: () => api<DefinitionSummary[]>('GET', '/definitions') });
  const [def, setDef] = useState<DraftDefinition>(() => withLayout(BLANK));
  const [dirty, setDirty] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [serverErrors, setServerErrors] = useState<unknown>(null);
  const [nodes, setNodes] = useState<StepFlowNode[]>([]);

  useEffect(() => {
    if (record.data) {
      setDef(withLayout(record.data.definition as unknown as DraftDefinition));
      setDirty(false);
    }
  }, [record.data]);

  const validation = useMemo(() => validateDefinition(def), [def]);
  const issues = useMemo(() => issuesByStep(validation.errors), [validation]);

  // nodes are React Flow state (it measures them); rebuild data/positions whenever the definition changes
  useEffect(() => {
    setNodes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]));
      return Object.entries(def.steps).map(([id, step]) => ({
        ...(byId.get(id) ?? {}),
        id,
        type: 'step' as const,
        position: def.layout?.[id] ?? { x: 0, y: 0 },
        selected: id === selected,
        data: { stepId: id, step, isStart: def.start === id, issues: issues.get(id) ?? [] },
      }));
    });
  }, [def, issues, selected]);

  const edges: Edge[] = useMemo(
    () =>
      safeEdges(def)
        .filter((e) => def.steps[e.to])
        .map((e) => ({
          id: `${e.from}-${e.kind}-${e.label}-${e.to}`,
          source: e.from,
          target: e.to,
          sourceHandle:
            e.kind === 'outcome'
              ? e.label
              : e.kind === 'branch'
                ? 'branch'
                : e.kind === 'true' || e.kind === 'false'
                  ? e.kind
                  : e.kind === 'fallback'
                    ? 'fallback'
                    : e.kind === 'compensate'
                      ? 'compensate'
                      : 'next',
          label: e.kind === 'next' && e.label === 'next' ? undefined : e.label,
          animated: e.kind === 'branch',
          style:
            e.kind === 'compensate'
              ? { strokeDasharray: '6 4', stroke: '#c026d3' }
              : e.kind === 'fallback'
                ? { strokeDasharray: '3 3', stroke: '#db2777' }
                : undefined,
          markerEnd: { type: MarkerType.ArrowClosed },
        })),
    [def],
  );

  const update = (next: DraftDefinition): void => {
    setDef(next);
    setDirty(true);
  };

  function onNodesChange(changes: NodeChange<StepFlowNode>[]): void {
    setNodes((nds) => applyNodeChanges(changes, nds));
    const moved = changes.filter(
      (c): c is Extract<NodeChange<StepFlowNode>, { type: 'position' }> =>
        c.type === 'position' && Boolean(c.position) && c.dragging === false,
    );
    const sel = changes.find((c) => c.type === 'select' && c.selected);
    if (sel && 'id' in sel) setSelected(sel.id);
    if (moved.length) {
      setDef((d) => ({
        ...d,
        layout: {
          ...(d.layout ?? {}),
          ...Object.fromEntries(moved.map((m) => [m.id, m.position as { x: number; y: number }])),
        },
      }));
      setDirty(true);
    }
  }

  function addStep(type: StepType, position?: { x: number; y: number }): void {
    let i = 1;
    while (def.steps[`${type}_${i}`]) i++;
    const id = `${type}_${i}`;
    const pos = position ?? {
      x: 80 + (Object.keys(def.steps).length % 4) * 240,
      y: 380 + Math.floor(Object.keys(def.steps).length / 4) * 120,
    };
    update({
      ...def,
      steps: { ...def.steps, [id]: newStepTemplate(type) as Steps[string] },
      layout: { ...(def.layout ?? {}), [id]: pos },
    });
    setSelected(id);
  }

  function onDrop(e: DragEvent): void {
    e.preventDefault();
    const type = e.dataTransfer.getData('application/x-flowforge-step') as StepType;
    if (!STEP_TYPES.includes(type)) return;
    addStep(type, flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  }

  const isDraft = record.data?.status === 'DRAFT';
  const save = useMutation({
    mutationFn: async (): Promise<DefinitionDetail> => {
      setServerErrors(null);
      if (definitionId && isDraft)
        return api<DefinitionDetail>('PUT', `/definitions/${definitionId}`, { definition: def });
      return api<DefinitionDetail>('POST', '/definitions', { definition: def });
    },
    onSuccess: (saved) => {
      setDirty(false);
      void qc.invalidateQueries({ queryKey: ['definitions'] });
      qc.setQueryData(['definition', saved.id], saved);
      if (saved.id !== definitionId) navigate(`/designer/${saved.id}`);
    },
    onError: (err) => setServerErrors(err),
  });
  const publish = useMutation({
    mutationFn: async () => {
      setServerErrors(null);
      let id = definitionId;
      if (!id || !isDraft || dirty) id = (await save.mutateAsync()).id;
      return api<DefinitionDetail>('POST', `/definitions/${id}/publish`);
    },
    onSuccess: (pub) => {
      void qc.invalidateQueries({ queryKey: ['definitions'] });
      qc.setQueryData(['definition', pub.id], { ...pub, validation: { ok: true, errors: [] } });
      void qc.invalidateQueries({ queryKey: ['definition', pub.id] });
      if (pub.id !== definitionId) navigate(`/designer/${pub.id}`);
    },
    onError: (err) => setServerErrors(err),
  });

  const versions = (all.data ?? []).filter((d) => d.key === def.key);
  const status = record.data?.status;

  return (
    <div className="flex h-[calc(100vh-7rem)] flex-col gap-3">
      <div className="card flex flex-wrap items-end gap-3 p-3">
        <div>
          <label className="label" htmlFor="wf-name">
            Name
          </label>
          <input
            id="wf-name"
            className="input w-56"
            value={def.name}
            onChange={(e) => update({ ...def, name: e.target.value })}
          />
        </div>
        <div>
          <label className="label" htmlFor="wf-key">
            Key
          </label>
          <input
            id="wf-key"
            className="input w-48 font-mono"
            value={def.key}
            disabled={Boolean(definitionId)}
            onChange={(e) => update({ ...def, key: e.target.value.replace(/[^a-z0-9_]/g, '') })}
          />
        </div>
        <div>
          <label className="label" htmlFor="wf-template">
            Template
          </label>
          <select
            id="wf-template"
            className="input w-52"
            value=""
            onChange={(e) => {
              const tpl =
                e.target.value === 'blank'
                  ? BLANK
                  : (EXAMPLE_DEFINITIONS.find((d) => (d as { key: string }).key === e.target.value) as
                      | DraftDefinition
                      | undefined);
              if (tpl) {
                navigate('/designer');
                update(withLayout(structuredClone(tpl)));
                setSelected(null);
              }
            }}
          >
            <option value="">Load template…</option>
            <option value="blank">Blank</option>
            {EXAMPLE_DEFINITIONS.map((d) => {
              const x = d as { key: string; name: string };
              return (
                <option key={x.key} value={x.key}>
                  {x.name}
                </option>
              );
            })}
          </select>
        </div>
        {versions.length > 0 && (
          <div>
            <label className="label" htmlFor="wf-version">
              Versions
            </label>
            <select
              id="wf-version"
              className="input w-40"
              value={definitionId ?? ''}
              onChange={(e) => e.target.value && navigate(`/designer/${e.target.value}`)}
            >
              <option value="">—</option>
              {versions.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.version} {v.status.toLowerCase()}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="flex items-center gap-2 self-center text-sm">
          {status && <StatusBadge status={status} />}
          {record.data && <span className="text-slate-500">v{record.data.version}</span>}
          {dirty && <span className="text-amber-700">unsaved</span>}
          <span data-testid="validation-summary" className={validation.ok ? 'text-emerald-700' : 'text-rose-700'}>
            {validation.ok
              ? '✓ valid'
              : `${validation.errors.length} problem${validation.errors.length === 1 ? '' : 's'}`}
          </span>
        </div>
        <div className="ml-auto flex gap-2">
          <button className="btn-secondary" onClick={() => save.mutate()} disabled={save.isPending}>
            {status === 'PUBLISHED' ? 'Save as new draft' : 'Save draft'}
          </button>
          <button
            className="btn-primary"
            onClick={() => publish.mutate()}
            disabled={!validation.ok || publish.isPending}
          >
            Publish
          </button>
        </div>
      </div>
      <ErrorBox error={serverErrors} />

      <div className="grid min-h-0 flex-1 grid-cols-[150px_1fr_340px] gap-3">
        <div className="card space-y-1 overflow-y-auto p-2" aria-label="Step palette">
          <p className="label px-1">Palette</p>
          {STEP_TYPES.map((t) => (
            <button
              key={t}
              draggable
              onDragStart={(e) => e.dataTransfer.setData('application/x-flowforge-step', t)}
              onClick={() => addStep(t)}
              className="flex w-full items-center gap-2 rounded-md border border-slate-200 px-2 py-1.5 text-left text-xs hover:border-indigo-300 hover:bg-indigo-50"
              title={`Drag onto the canvas or click to add a ${t} step`}
            >
              <span aria-hidden>{STEP_STYLE[t].icon}</span> {STEP_STYLE[t].label}
            </button>
          ))}
        </div>

        <div
          className="card min-h-0 overflow-hidden"
          onDragOver={(e) => e.preventDefault()}
          onDrop={onDrop}
          data-testid="canvas"
        >
          <ReactFlow<StepFlowNode, Edge>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onConnect={(c: Connection) =>
              c.source && c.target && update(connect(def, c.source, c.sourceHandle ?? null, c.target))
            }
            onNodeClick={(_e, n) => setSelected(n.id)}
            onPaneClick={() => setSelected(null)}
            fitView
          >
            <Background />
            <Controls />
            <MiniMap pannable zoomable />
          </ReactFlow>
        </div>

        <div className="card overflow-y-auto p-3">
          {selected && def.steps[selected] ? (
            <SidePanel
              def={def}
              stepId={selected}
              issues={issues.get(selected) ?? []}
              onChange={(step) => update({ ...def, steps: { ...def.steps, [selected]: step } })}
              onRename={(to) => {
                const next = renameStep(def, selected, to);
                if (next !== def) {
                  update(next);
                  setSelected(to);
                }
              }}
              onDelete={() => {
                update(removeStep(def, selected));
                setSelected(null);
              }}
              onSetStart={() => update({ ...def, start: selected })}
            />
          ) : (
            <WorkflowSettings
              def={def}
              onChange={update}
              errors={issues.get('__definition__') ?? []}
              allErrors={validation.errors}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function WorkflowSettings({
  def,
  onChange,
  errors,
  allErrors,
}: {
  def: DraftDefinition;
  onChange: (d: DraftDefinition) => void;
  errors: string[];
  allErrors: { path: string; message: string }[];
}): JSX.Element {
  const [schemaText, setSchemaText] = useState(
    JSON.stringify(def.input_schema ?? { type: 'object', properties: {} }, null, 2),
  );
  const [schemaError, setSchemaError] = useState<string | null>(null);
  useEffect(
    () => setSchemaText(JSON.stringify(def.input_schema ?? { type: 'object', properties: {} }, null, 2)),
    [def.key, def.input_schema],
  );
  return (
    <div className="space-y-3">
      <h2 className="text-sm font-semibold">Workflow settings</h2>
      <p className="text-xs text-slate-500">
        Select a node to edit it. Drag between handles to connect steps, or use the Connections section of a step.
      </p>
      <div>
        <label className="label" htmlFor="wf-desc">
          Description
        </label>
        <textarea
          id="wf-desc"
          className="input"
          rows={2}
          value={def.description ?? ''}
          onChange={(e) => onChange({ ...def, description: e.target.value || undefined })}
        />
      </div>
      <div>
        <label className="label" htmlFor="wf-input">
          input_schema (JSON)
        </label>
        <textarea
          id="wf-input"
          className="input font-mono text-xs"
          rows={10}
          value={schemaText}
          onChange={(e) => setSchemaText(e.target.value)}
          onBlur={() => {
            try {
              onChange({ ...def, input_schema: JSON.parse(schemaText) });
              setSchemaError(null);
            } catch (err) {
              setSchemaError((err as Error).message);
            }
          }}
        />
        {schemaError && <p className="text-xs text-rose-600">{schemaError}</p>}
      </div>
      <div>
        <h3 className="label">Problems ({allErrors.length})</h3>
        {allErrors.length === 0 ? (
          <p className="text-xs text-emerald-700">No problems — ready to publish.</p>
        ) : (
          <ul className="space-y-1 text-xs text-rose-700" data-testid="problems">
            {allErrors.map((e) => (
              <li key={`${e.path}-${e.message}`}>
                <span className="font-mono">{e.path || '(root)'}</span>: {e.message}
              </li>
            ))}
          </ul>
        )}
        {errors.length > 0 && <p className="sr-only">{errors.join(' ')}</p>}
      </div>
    </div>
  );
}

function withLayout(def: DraftDefinition): DraftDefinition {
  return { ...def, layout: autoLayout(def) };
}
