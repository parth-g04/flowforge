import { resolveTemplate } from '@flowforge/dsl';
import { PermanentError, RetryableError } from '../types.ts';
import { EMAIL_TEMPLATES } from './templates.ts';
import type { HandlerContext, HandlerResult } from './types.ts';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  idempotencyKey: string;
}

/** Pluggable delivery so tests can capture mail and dev can use Mailpit. */
export interface EmailTransport {
  send(msg: EmailMessage, signal: AbortSignal): Promise<{ id: string }>;
}

/** Captures messages in memory, de-duplicating by idempotency key like a real provider would. */
export class MemoryEmailTransport implements EmailTransport {
  readonly sent = new Map<string, EmailMessage>();
  attempts = 0;
  async send(msg: EmailMessage): Promise<{ id: string }> {
    this.attempts += 1;
    if (!this.sent.has(msg.idempotencyKey)) this.sent.set(msg.idempotencyKey, msg);
    return { id: msg.idempotencyKey };
  }
}

/**
 * Mailpit's HTTP send API (dev SMTP sink). The idempotency key travels as a header; real
 * providers (SES, SendGrid, Postmark) accept an equivalent key for de-duplication.
 */
export class MailpitTransport implements EmailTransport {
  private readonly baseUrl: string;
  private readonly from: string;
  constructor(baseUrl: string, from: string) {
    this.baseUrl = baseUrl;
    this.from = from;
  }
  async send(msg: EmailMessage, signal: AbortSignal): Promise<{ id: string }> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/v1/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': msg.idempotencyKey },
        body: JSON.stringify({
          From: { Email: this.from, Name: 'FlowForge' },
          To: [{ Email: msg.to }],
          Subject: msg.subject,
          Text: msg.text,
          Headers: { 'X-Idempotency-Key': msg.idempotencyKey },
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
    } catch (err) {
      throw new RetryableError(`mail transport unreachable: ${(err as Error).message}`);
    }
    if (res.status >= 500 || res.status === 429) throw new RetryableError(`mail transport HTTP ${res.status}`);
    if (!res.ok) throw new PermanentError(`mail transport HTTP ${res.status}: ${await res.text()}`);
    const body = (await res.json().catch(() => ({}))) as { ID?: string };
    return { id: body.ID ?? msg.idempotencyKey };
  }
}

/** Logs instead of sending (EMAIL_TRANSPORT=log). */
export class LogEmailTransport implements EmailTransport {
  private readonly log: (msg: EmailMessage) => void;
  constructor(log: (msg: EmailMessage) => void) {
    this.log = log;
  }
  async send(msg: EmailMessage): Promise<{ id: string }> {
    this.log(msg);
    return { id: msg.idempotencyKey };
  }
}

/** Build the email step handler around a transport. */
export function createEmailHandler(
  transport: EmailTransport,
  lookupEmail: (ctx: HandlerContext, ref: string) => Promise<string | undefined>,
) {
  return async (ctx: HandlerContext): Promise<HandlerResult> => {
    if (ctx.payload.system === 'notify_escalation') return notifyEscalation(ctx, transport, lookupEmail);
    const step = ctx.step;
    if (step.type !== 'email') throw new PermanentError(`email handler got ${step.type}`);
    const tpl = step.template ? EMAIL_TEMPLATES[step.template] : undefined;
    if (step.template && !tpl) throw new PermanentError(`unknown email template "${step.template}"`);
    const rawTo = resolveTemplate(step.to, ctx.data);
    const to = typeof rawTo === 'string' && rawTo.includes('@') ? rawTo : await lookupEmail(ctx, String(rawTo ?? ''));
    if (!to) throw new PermanentError(`cannot resolve email recipient from ${step.to}`);
    const subject = String(resolveTemplate(step.subject ?? tpl?.subject ?? '(no subject)', ctx.data));
    const text = String(resolveTemplate(step.body ?? tpl?.body ?? '', ctx.data));
    const sent = await transport.send({ to, subject, text, idempotencyKey: ctx.idempotencyKey }, ctx.signal);
    return { input: { to, subject }, output: { message_id: sent.id, to } };
  };
}

async function notifyEscalation(
  ctx: HandlerContext,
  transport: EmailTransport,
  lookupEmail: (ctx: HandlerContext, ref: string) => Promise<string | undefined>,
): Promise<HandlerResult> {
  const userId = typeof ctx.payload.user_id === 'string' ? ctx.payload.user_id : undefined;
  const to = userId ? await lookupEmail(ctx, userId) : undefined;
  if (!to) return { output: { skipped: 'escalated to a role; inbox notification only' } };
  const tpl = EMAIL_TEMPLATES.escalation as { subject: string; body: string };
  const title = String(ctx.payload.title ?? 'task');
  const sent = await transport.send(
    {
      to,
      subject: tpl.subject.replace('${title}', title),
      text: tpl.body.replace('${title}', title),
      idempotencyKey: ctx.idempotencyKey,
    },
    ctx.signal,
  );
  return { input: { to }, output: { message_id: sent.id } };
}
