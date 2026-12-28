import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ReceiptSchema, RECEIPT_FIELDS, resolveTemplate } from '@flowforge/dsl';
import { withTenantTx } from '../db.ts';
import { PermanentError, RetryableError } from '../types.ts';
import type { HandlerContext, HandlerResult } from './types.ts';

export interface ExtractionRequest {
  filename: string;
  contentType: string;
  content: Buffer;
  sha256: string;
}

export interface ExtractionResponse {
  /** Raw JSON object the model produced (validated by the handler, not trusted). */
  fields: Record<string, unknown>;
  confidence: number;
  model: string;
}

export interface AiClient {
  extract(req: ExtractionRequest, signal: AbortSignal): Promise<ExtractionResponse>;
}

export class NoRecordingError extends Error {}

/** JSON schema sent as `response_format` so the model must answer in this shape. */
export const RECEIPT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [...RECEIPT_FIELDS, 'confidence'],
  properties: {
    merchant: { type: 'string' },
    date: { type: 'string', description: 'YYYY-MM-DD' },
    total_amount: { type: 'number' },
    currency: { type: 'string', description: 'ISO-4217 code' },
    category: { type: 'string', enum: ['travel', 'meals', 'lodging', 'equipment', 'software', 'other'] },
    confidence: { type: 'number', minimum: 0, maximum: 1, description: 'how sure you are that every field is correct' },
  },
} as const;

const SYSTEM_PROMPT =
  'You extract structured data from expense receipts. Answer ONLY with JSON matching the schema. ' +
  'If a field is unreadable, give your best guess and lower "confidence" accordingly.';

interface ChatCompletion {
  model?: string;
  choices?: { message?: { content?: string } }[];
}

function parseCompletion(body: ChatCompletion, fallbackModel: string): ExtractionResponse {
  const content = body.choices?.[0]?.message?.content;
  if (!content) throw new PermanentError('model returned no content');
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { fields: {}, confidence: 0, model: body.model ?? fallbackModel };
  }
  const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
  const { confidence, ...fields } = obj;
  return { fields, confidence: typeof confidence === 'number' ? confidence : 0, model: body.model ?? fallbackModel };
}

/** Build the OpenAI-compatible chat request (text receipts inline, images as data URLs). */
export function buildChatRequest(model: string, req: ExtractionRequest): Record<string, unknown> {
  const isText = req.contentType.startsWith('text/') || req.contentType === 'application/json';
  const userContent = isText
    ? `Receipt file "${req.filename}":\n\n${req.content.toString('utf8').slice(0, 20_000)}`
    : [
        { type: 'text', text: `Receipt file "${req.filename}"` },
        { type: 'image_url', image_url: { url: `data:${req.contentType};base64,${req.content.toString('base64')}` } },
      ];
  return {
    model,
    temperature: 0,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'receipt', strict: true, schema: RECEIPT_JSON_SCHEMA },
    },
  };
}

/** Live client for any OpenAI-compatible endpoint (Groq, OpenAI, vLLM, Ollama...). */
export class OpenAiCompatibleClient implements AiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  constructor(baseUrl: string, apiKey: string, model: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.model = model;
  }
  async extract(req: ExtractionRequest, signal: AbortSignal): Promise<ExtractionResponse> {
    const body = await this.raw(req, signal);
    return parseCompletion(body, this.model);
  }
  async raw(req: ExtractionRequest, signal: AbortSignal): Promise<ChatCompletion> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(buildChatRequest(this.model, req)),
        signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      });
    } catch (err) {
      throw new RetryableError(`AI endpoint unreachable: ${(err as Error).message}`);
    }
    if (res.status === 429 || res.status >= 500) throw new RetryableError(`AI endpoint HTTP ${res.status}`);
    if (!res.ok) throw new PermanentError(`AI endpoint HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
    return (await res.json()) as ChatCompletion;
  }
}

/**
 * Replays recorded chat completions from `<dir>/<sha256 of file>.json` (deterministic tests and
 * offline demos). With a live client attached it records missing responses (AI_MODE=record).
 */
export class RecordedAiClient implements AiClient {
  private readonly dir: string;
  private readonly recorder: OpenAiCompatibleClient | undefined;
  constructor(dir: string, recorder?: OpenAiCompatibleClient) {
    this.dir = dir;
    this.recorder = recorder;
  }
  async extract(req: ExtractionRequest, signal: AbortSignal): Promise<ExtractionResponse> {
    const path = join(this.dir, `${req.sha256}.json`);
    if (existsSync(path)) {
      const rec = JSON.parse(await readFile(path, 'utf8')) as { response: ChatCompletion };
      return parseCompletion(rec.response, 'recorded');
    }
    if (!this.recorder) throw new NoRecordingError(`no recorded AI response for file sha256 ${req.sha256}`);
    const response = await this.recorder.raw(req, signal);
    await mkdir(this.dir, { recursive: true });
    await writeFile(path, JSON.stringify({ file: req.filename, response }, null, 2));
    return parseCompletion(response, 'recorded');
  }
}

/** Read an uploaded file (metadata via RLS-protected table, bytes from disk). */
export async function loadFile(ctx: HandlerContext, filesDir: string, fileId: string): Promise<ExtractionRequest> {
  const row = await withTenantTx(ctx.pool, ctx.tenantId, (tx) =>
    tx.maybeOne<{ filename: string; content_type: string; storage_path: string; sha256: string }>(
      'SELECT filename, content_type, storage_path, sha256 FROM files WHERE id = $1',
      [fileId],
    ),
  );
  if (!row) throw new PermanentError(`file ${fileId} not found`);
  const content = await readFile(join(filesDir, row.storage_path));
  const sha256 = createHash('sha256').update(content).digest('hex');
  if (sha256 !== row.sha256) throw new PermanentError(`file ${fileId} failed integrity check`);
  return { filename: row.filename, contentType: row.content_type, content, sha256 };
}

/**
 * ai_extract step (Phase 6): file -> LLM -> Zod-validated receipt. Low confidence, invalid JSON or
 * a missing recording are not errors: the engine routes to the step's human `fallback` with the
 * partial extraction prefilled.
 */
export function createAiExtractHandler(client: AiClient, filesDir: string) {
  return async (ctx: HandlerContext): Promise<HandlerResult> => {
    const step = ctx.step;
    if (step.type !== 'ai_extract') throw new PermanentError(`ai handler got ${step.type}`);
    const fileId = resolveTemplate(step.file, ctx.data);
    if (typeof fileId !== 'string' || !fileId) throw new PermanentError(`${step.file} did not resolve to a file id`);
    const file = await loadFile(ctx, filesDir, fileId);
    let response: ExtractionResponse;
    try {
      response = await client.extract(file, ctx.signal);
    } catch (err) {
      if (err instanceof NoRecordingError) {
        return {
          input: { file_id: fileId },
          output: { low_confidence: true, confidence: 0, extracted: {}, reason: err.message },
        };
      }
      throw err;
    }
    const parsed = ReceiptSchema.safeParse(response.fields);
    const input = { file_id: fileId, sha256: file.sha256, model: response.model };
    if (!parsed.success) {
      const reason = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      return {
        input,
        output: { low_confidence: true, confidence: response.confidence, extracted: response.fields, reason },
      };
    }
    if (response.confidence < step.min_confidence) {
      return {
        input,
        output: {
          low_confidence: true,
          confidence: response.confidence,
          extracted: parsed.data,
          reason: `confidence ${response.confidence} < ${step.min_confidence}`,
        },
      };
    }
    return { input, output: { low_confidence: false, confidence: response.confidence, extracted: parsed.data } };
  };
}
