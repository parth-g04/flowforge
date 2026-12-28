import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import type { StepType } from '@flowforge/dsl';

export interface StepNodeData extends Record<string, unknown> {
  stepId: string;
  step: Record<string, unknown> & { type: StepType };
  isStart: boolean;
  issues: string[];
}
export type StepFlowNode = Node<StepNodeData, 'step'>;

const STYLE: Record<StepType, { icon: string; color: string; label: string }> = {
  human_task: { icon: '👤', color: 'border-sky-400', label: 'Human task' },
  condition: { icon: '◇', color: 'border-amber-400', label: 'Condition' },
  http: { icon: '⇄', color: 'border-indigo-400', label: 'HTTP call' },
  email: { icon: '✉', color: 'border-teal-400', label: 'Email' },
  set_vars: { icon: '≔', color: 'border-slate-400', label: 'Set variables' },
  timer: { icon: '⏱', color: 'border-orange-400', label: 'Timer' },
  parallel: { icon: '⫴', color: 'border-violet-400', label: 'Parallel' },
  ai_extract: { icon: '✦', color: 'border-pink-400', label: 'AI extract' },
  subworkflow: { icon: '↳', color: 'border-cyan-400', label: 'Subworkflow' },
  end: { icon: '■', color: 'border-emerald-500', label: 'End' },
};

export const STEP_STYLE = STYLE;

/** Output handles per step type: one per outcome / true+false / branch+join / fallback, plus compensate. */
function outputs(step: StepNodeData['step']): { id: string; label: string }[] {
  switch (step.type) {
    case 'human_task':
      return ((step.outcomes as string[] | undefined) ?? []).map((o) => ({ id: o, label: o }));
    case 'condition':
      return [
        { id: 'true', label: 'true' },
        { id: 'false', label: 'false' },
      ];
    case 'parallel':
      return [
        { id: 'branch', label: 'branch' },
        { id: 'next', label: 'join →' },
      ];
    case 'ai_extract':
      return [
        { id: 'next', label: 'ok' },
        { id: 'fallback', label: 'low conf.' },
      ];
    case 'end':
      return [];
    default: {
      const out = [{ id: 'next', label: 'next' }];
      if (step.type === 'http' || step.type === 'email' || step.type === 'set_vars')
        out.push({ id: 'compensate', label: 'undo' });
      return out;
    }
  }
}

export function StepNode({ data, selected }: NodeProps<StepFlowNode>): JSX.Element {
  const s = STYLE[data.step.type] ?? STYLE.set_vars;
  const outs = outputs(data.step);
  const title = (data.step.title as string | undefined) ?? (data.step.name as string | undefined);
  return (
    <div
      data-testid={`node-${data.stepId}`}
      className={`min-w-[190px] rounded-lg border-2 bg-white px-3 py-2 shadow-sm ${data.issues.length ? 'border-rose-500' : s.color} ${selected ? 'ring-2 ring-indigo-500 ring-offset-1' : ''}`}
      title={data.issues.join('\n')}
    >
      <Handle type="target" position={Position.Left} className="!h-3 !w-3 !bg-slate-400" />
      <div className="flex items-center gap-2">
        <span aria-hidden className="text-lg leading-none">
          {s.icon}
        </span>
        <div className="min-w-0">
          <div className="truncate font-mono text-xs font-semibold">{data.stepId}</div>
          <div className="truncate text-[11px] text-slate-500">{title ?? s.label}</div>
        </div>
        {data.isStart && (
          <span className="ml-auto rounded bg-indigo-100 px-1 text-[10px] font-semibold text-indigo-700">START</span>
        )}
      </div>
      {data.issues.length > 0 && (
        <div className="mt-1 text-[11px] font-medium text-rose-600">
          {data.issues.length} problem{data.issues.length > 1 ? 's' : ''}
        </div>
      )}
      {outs.map((o, i) => (
        <div key={o.id}>
          <Handle
            id={o.id}
            type="source"
            position={Position.Right}
            style={{ top: `${((i + 1) * 100) / (outs.length + 1)}%` }}
            className="!h-3 !w-3 !bg-indigo-500"
          />
          <span
            className="pointer-events-none absolute right-3 text-[10px] text-slate-400"
            style={{ top: `calc(${((i + 1) * 100) / (outs.length + 1)}% - 7px)` }}
          >
            {o.label}
          </span>
        </div>
      ))}
    </div>
  );
}
