import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { API_URL, api, currentAccessToken } from './api.ts';

/** Re-render every `ms` (SLA countdowns). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Offset between server business time and the browser clock (non-zero when the dev clock is fast-forwarded). */
export function useServerOffset(): number {
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    api<{ now: string }>('GET', '/dev/clock')
      .then((r) => setOffset(new Date(r.now).getTime() - Date.now()))
      .catch(() => setOffset(0));
  }, []);
  return offset;
}

/**
 * Live instance updates over Server-Sent Events: every event invalidates the instance query.
 * EventSource cannot send headers, so the access token goes in the query string (SSE route only).
 */
export function useInstanceEvents(id: string, onEvent?: (type: string) => void): void {
  const qc = useQueryClient();
  useEffect(() => {
    const token = currentAccessToken();
    if (!token || typeof EventSource === 'undefined') return;
    const es = new EventSource(`${API_URL}/instances/${id}/events?access_token=${encodeURIComponent(token)}`);
    const handler = (e: MessageEvent<string>): void => {
      void qc.invalidateQueries({ queryKey: ['instance', id] });
      onEvent?.(e.type);
    };
    const types = [
      'instance.started',
      'step.entered',
      'step.completed',
      'step.failed',
      'human_task.created',
      'human_task.escalated',
      'join.arrived',
      'compensation.started',
      'compensation.step_completed',
      'instance.completed',
      'instance.failed',
      'instance.cancelled',
      'timer.scheduled',
      'branches.cancelled',
    ];
    types.forEach((t) => es.addEventListener(t, handler as EventListener));
    return () => es.close();
  }, [id, qc, onEvent]);
}
