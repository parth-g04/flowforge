/**
 * Idempotency key for a task: sha256(instance_id + step_id + kind [+ visit]).
 * Attempt-independent on purpose: a retry after a crash must send the SAME key so the external
 * system de-duplicates. `visit` distinguishes legitimate re-entries of a step in a loop
 * (e.g. "request changes" sends the flow back to an earlier step); it is 1 for the first visit.
 * Uses Web Crypto so the same function works in Node 20 and the browser.
 */
export async function idempotencyKey(instanceId: string, stepId: string, kind: string, visit = 1): Promise<string> {
  const material = visit === 1 ? `${instanceId}:${stepId}:${kind}` : `${instanceId}:${stepId}:${kind}:${visit}`;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
