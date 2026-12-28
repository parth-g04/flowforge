import type { WorkflowDefinition } from '@flowforge/dsl';

export interface DefinitionSummary {
  id: string;
  key: string;
  version: number;
  name: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  input_schema: WorkflowDefinition['input_schema'] | null;
  description: string | null;
  published_at: string | null;
  updated_at: string;
}

export interface DefinitionDetail extends Omit<DefinitionSummary, 'input_schema' | 'description'> {
  definition: Record<string, unknown>;
  validation: { ok: boolean; errors: { path: string; message: string }[] };
}

export interface FormFieldSpec {
  name: string;
  type: string;
  label?: string;
  required?: boolean;
  options?: string[];
}

export interface InboxItem {
  id: string;
  instance_id: string;
  step_id: string;
  title: string;
  status: 'OPEN' | 'ESCALATED';
  form: { fields?: FormFieldSpec[]; prefill?: Record<string, unknown> };
  outcomes: string[];
  due_at: string | null;
  created_at: string;
  escalation_level: number;
  definition_name: string;
  started_by_name: string | null;
  input: Record<string, unknown>;
}

export interface InstanceSummary {
  id: string;
  status: string;
  current_steps: string[];
  started_at: string;
  ended_at: string | null;
  error: string | null;
  definition_key: string;
  definition_version: number;
  definition_name: string;
  started_by_name: string | null;
}

export interface TimelineRow {
  id: string;
  step_id: string;
  step_type: string;
  kind: string;
  attempt: number;
  status: string;
  output: unknown;
  error: string | null;
  worker_id: string | null;
  started_at: string;
  ended_at: string;
  duration_ms: number | string;
}

export interface InstanceDetail extends InstanceSummary {
  input: Record<string, unknown>;
  vars: Record<string, unknown>;
  context: { result?: unknown };
  started_by: string | null;
  definition: Record<string, unknown>;
  timeline: TimelineRow[];
  human_tasks: {
    id: string;
    step_id: string;
    title: string;
    status: string;
    outcome: string | null;
    due_at: string | null;
    escalation_level: number;
    decided_by_name: string | null;
    decided_at: string | null;
    created_at: string;
  }[];
  open_tasks: {
    id: string;
    step_id: string;
    kind: string;
    status: string;
    attempt: number;
    max_attempts: number;
    run_after: string;
    last_error: string | null;
  }[];
}
