import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/** Domain metrics from ARCHITECTURE.md §7 (plus a few engine health counters). */
export interface EngineMetrics {
  registry: Registry;
  tasksClaimed: Counter;
  taskDuration: Histogram;
  taskRetries: Counter;
  queueDepth: Gauge;
  queueLag: Gauge;
  instances: Gauge;
  slaEscalations: Counter;
  compensations: Counter;
  leaseLost: Counter;
  commitConflicts: Counter;
  stepsCompleted: Counter;
}

export function createEngineMetrics(registry: Registry = new Registry(), withDefaults = false): EngineMetrics {
  if (withDefaults) collectDefaultMetrics({ register: registry, prefix: 'ff_process_' });
  const registers = [registry];
  return {
    registry,
    tasksClaimed: new Counter({ name: 'ff_tasks_claimed_total', help: 'Tasks claimed by workers', registers }),
    taskDuration: new Histogram({
      name: 'ff_task_duration_seconds',
      help: 'Handler execution time per step type',
      labelNames: ['step_type'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
      registers,
    }),
    taskRetries: new Counter({ name: 'ff_task_retries_total', help: 'Task attempts scheduled for retry', registers }),
    queueDepth: new Gauge({ name: 'ff_queue_depth', help: 'READY tasks that are due', registers }),
    queueLag: new Gauge({ name: 'ff_queue_lag_seconds', help: 'now - oldest due READY run_after', registers }),
    instances: new Gauge({
      name: 'ff_instances',
      help: 'Workflow instances by status',
      labelNames: ['status'],
      registers,
    }),
    slaEscalations: new Counter({
      name: 'ff_sla_escalations_total',
      help: 'Human tasks escalated after SLA breach',
      registers,
    }),
    compensations: new Counter({
      name: 'ff_compensations_total',
      help: 'Instances that started compensation',
      registers,
    }),
    leaseLost: new Counter({
      name: 'ff_lease_lost_total',
      help: 'Commits rejected because the lease was taken over',
      registers,
    }),
    commitConflicts: new Counter({
      name: 'ff_commit_conflicts_total',
      help: 'Optimistic instance version conflicts (retried)',
      registers,
    }),
    stepsCompleted: new Counter({
      name: 'ff_steps_completed_total',
      help: 'Steps committed',
      labelNames: ['step_type'],
      registers,
    }),
  };
}
