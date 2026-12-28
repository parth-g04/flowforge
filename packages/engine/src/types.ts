import type { WorkflowDefinition } from '@flowforge/dsl';

export type InstanceStatus = 'RUNNING' | 'WAITING' | 'COMPLETED' | 'FAILED' | 'COMPENSATING' | 'CANCELLED';
export type TaskKind = 'EXECUTE' | 'COMPENSATE' | 'JOIN';
export type ExecutionKind = TaskKind | 'HUMAN' | 'TIMER' | 'SYSTEM';

export const ACTIVE_STATUSES: ReadonlySet<InstanceStatus> = new Set(['RUNNING', 'WAITING']);

/** Parallel join bookkeeping, stored in workflow_instances.context. */
export interface JoinState {
  visit: number;
  arrived: string[];
  done: boolean;
}

export interface CompensationEntry {
  /** Original (completed) step whose effect is being undone. */
  step: string;
  /** Compensation step to execute. */
  compensate: string;
}

export interface CompensationState {
  pending: CompensationEntry[];
  current: CompensationEntry | null;
  final: 'FAILED' | 'CANCELLED';
  reason: string;
  sequence: number;
}

export interface InstanceContext {
  visits: Record<string, number>;
  joins: Record<string, JoinState>;
  compensation?: CompensationState;
  result?: unknown;
}

export interface InstanceRow {
  id: string;
  tenant_id: string;
  definition_id: string;
  status: InstanceStatus;
  input: Record<string, unknown>;
  vars: Record<string, unknown>;
  step_outputs: Record<string, { output: unknown }>;
  context: InstanceContext;
  current_steps: string[];
  error: string | null;
  started_by: string | null;
  started_at: Date;
  ended_at: Date | null;
  parent_instance_id: string | null;
  parent_step_id: string | null;
  version: number;
}

export interface DefinitionRecord {
  id: string;
  key: string;
  version: number;
  name: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  definition: WorkflowDefinition;
}

export interface TaskRow {
  id: string;
  tenant_id: string;
  instance_id: string;
  step_id: string;
  kind: TaskKind;
  attempt: number;
  max_attempts: number;
  idempotency_key: string;
  payload: Record<string, unknown>;
  run_after: Date;
}

export interface HumanTaskRow {
  id: string;
  tenant_id: string;
  instance_id: string;
  step_id: string;
  title: string;
  assignee_user_id: string | null;
  assignee_role: string | null;
  status: 'OPEN' | 'DONE' | 'ESCALATED' | 'CANCELLED';
  form: {
    fields?: { name: string; type: string; required?: boolean; options?: string[]; label?: string }[];
    prefill?: Record<string, unknown>;
  };
  outcomes: string[];
  outcome: string | null;
  decision: unknown;
  decided_by: string | null;
  decided_at: Date | null;
  due_at: Date | null;
  escalation_level: number;
  visit: number;
  created_at: Date;
}

/** Thrown when an optimistic instance update lost a race; the whole transaction is retried. */
export class VersionConflictError extends Error {
  constructor(instanceId: string) {
    super(`instance ${instanceId} was modified concurrently`);
  }
}

/** Handler errors decide between "retry with backoff" and "fail now (and compensate)". */
export class RetryableError extends Error {
  override name = 'RetryableError';
}
export class PermanentError extends Error {
  override name = 'PermanentError';
}

export class NotFoundError extends Error {
  override name = 'NotFoundError';
}
export class ForbiddenError extends Error {
  override name = 'ForbiddenError';
}
export class ConflictError extends Error {
  override name = 'ConflictError';
}
export class BadRequestError extends Error {
  override name = 'BadRequestError';
  readonly details: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.details = details;
  }
}
