import { z } from 'zod';
import { isDuration } from './duration.ts';

/**
 * Zod schemas for the workflow DSL (ARCHITECTURE.md §2). These are the single source of truth for
 * the API (validation), the worker (typed step access) and the web designer (side-panel forms).
 * Objects are `.strict()` so typos like "nxt" are rejected instead of silently ignored.
 * Cross-field / graph rules live in validator.ts, which reports precise "path: reason" errors.
 */

export const STEP_ID_RE = /^[a-z][a-z0-9_]{0,62}$/;
export const StepIdSchema = z.string().regex(STEP_ID_RE, 'step ids are lower_snake_case (a-z, 0-9, _), max 63 chars');
export const DurationSchema = z
  .string()
  .refine(isDuration, { message: 'must be an ISO-8601 duration like PT48H, P2D, PT30S' });

/** Arbitrary JSONLogic rule (operators are checked by the validator). */
export const JsonLogicSchema = z.unknown();

export const AssigneeSchema = z
  .object({
    user: z.string().min(1).optional(),
    role: z.string().min(1).optional(),
    of: z.string().min(1).optional(),
  })
  .strict();

export const RetrySchema = z
  .object({
    max_attempts: z.number().int().min(1).max(25).default(3),
    backoff: z.enum(['exponential', 'fixed']).default('exponential'),
    initial: DurationSchema.default('PT1S'),
    max: DurationSchema.optional(),
  })
  .strict();

export const FormFieldSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_]*$/, 'form field names are lower_snake_case'),
    type: z.enum(['text', 'textarea', 'number', 'boolean', 'date', 'select']),
    label: z.string().optional(),
    required: z.boolean().optional(),
    options: z.array(z.string()).optional(),
  })
  .strict();

export const SlaSchema = z
  .object({
    after: DurationSchema,
    action: z.enum(['escalate', 'auto_outcome']).default('escalate'),
    to: AssigneeSchema.optional(),
    outcome: z.string().optional(),
  })
  .strict();

const common = {
  name: z.string().max(120).optional(),
  description: z.string().max(500).optional(),
};

export const HumanTaskStepSchema = z
  .object({
    type: z.literal('human_task'),
    ...common,
    title: z.string().max(200).optional(),
    assignee: AssigneeSchema,
    form: z
      .object({ fields: z.array(FormFieldSchema) })
      .strict()
      .optional(),
    outcomes: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/, 'outcomes are lower_snake_case')).min(1),
    sla: SlaSchema.optional(),
    /** Copy the decision's form data into vars[save_as]. */
    save_as: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/)
      .optional(),
    next: z.record(StepIdSchema),
  })
  .strict();

export const ConditionStepSchema = z
  .object({
    type: z.literal('condition'),
    ...common,
    expr: JsonLogicSchema,
    next: z.object({ true: StepIdSchema, false: StepIdSchema }).strict(),
  })
  .strict();

export const HttpStepSchema = z
  .object({
    type: z.literal('http'),
    ...common,
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
    url: z.string().min(1),
    headers: z.record(z.string()).optional(),
    body: z.unknown().optional(),
    timeout: DurationSchema.optional(),
    retry: RetrySchema.optional(),
    compensate: StepIdSchema.optional(),
    save_as: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/)
      .optional(),
    next: StepIdSchema.optional(),
  })
  .strict();

export const EmailStepSchema = z
  .object({
    type: z.literal('email'),
    ...common,
    to: z.string().min(1),
    template: z.string().optional(),
    subject: z.string().optional(),
    body: z.string().optional(),
    retry: RetrySchema.optional(),
    compensate: StepIdSchema.optional(),
    next: StepIdSchema.optional(),
  })
  .strict();

export const SetVarsStepSchema = z
  .object({
    type: z.literal('set_vars'),
    ...common,
    vars: z.record(z.unknown()),
    compensate: StepIdSchema.optional(),
    next: StepIdSchema.optional(),
  })
  .strict();

export const TimerStepSchema = z
  .object({
    type: z.literal('timer'),
    ...common,
    wait: DurationSchema.optional(),
    until: JsonLogicSchema.optional(),
    next: StepIdSchema.optional(),
  })
  .strict();

export const ParallelStepSchema = z
  .object({
    type: z.literal('parallel'),
    ...common,
    branches: z.array(StepIdSchema).min(2, 'a parallel step needs at least 2 branches'),
    join: z.enum(['all', 'any']).default('all'),
    next: StepIdSchema,
  })
  .strict();

export const RECEIPT_FIELDS = ['merchant', 'date', 'total_amount', 'currency', 'category'] as const;

export const AiExtractStepSchema = z
  .object({
    type: z.literal('ai_extract'),
    ...common,
    /** Path to the uploaded file id, e.g. "$.input.receipt_file_id". */
    file: z.string().min(1),
    schema: z.literal('receipt').default('receipt'),
    min_confidence: z.number().min(0).max(1).default(0.8),
    /** human_task used for manual entry when confidence is low or output is invalid. */
    fallback: StepIdSchema,
    save_as: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/)
      .optional(),
    retry: RetrySchema.optional(),
    next: StepIdSchema.optional(),
  })
  .strict();

export const SubworkflowStepSchema = z
  .object({
    type: z.literal('subworkflow'),
    ...common,
    definition_key: z.string().regex(/^[a-z][a-z0-9_]*$/),
    input: z.record(z.unknown()).optional(),
    save_as: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/)
      .optional(),
    next: StepIdSchema.optional(),
  })
  .strict();

export const EndStepSchema = z
  .object({
    type: z.literal('end'),
    ...common,
    status: z.enum(['COMPLETED', 'FAILED']).default('COMPLETED'),
    result: z.unknown().optional(),
  })
  .strict();

export const StepSchema = z.discriminatedUnion('type', [
  HumanTaskStepSchema,
  ConditionStepSchema,
  HttpStepSchema,
  EmailStepSchema,
  SetVarsStepSchema,
  TimerStepSchema,
  ParallelStepSchema,
  AiExtractStepSchema,
  SubworkflowStepSchema,
  EndStepSchema,
]);

/** Step schema per type — the designer renders side-panel forms from these. */
export const STEP_SCHEMAS = {
  human_task: HumanTaskStepSchema,
  condition: ConditionStepSchema,
  http: HttpStepSchema,
  email: EmailStepSchema,
  set_vars: SetVarsStepSchema,
  timer: TimerStepSchema,
  parallel: ParallelStepSchema,
  ai_extract: AiExtractStepSchema,
  subworkflow: SubworkflowStepSchema,
  end: EndStepSchema,
} as const;

export type StepType = keyof typeof STEP_SCHEMAS;
export const STEP_TYPES = Object.keys(STEP_SCHEMAS) as StepType[];

const InputPropertySchema = z
  .object({
    type: z.enum(['string', 'number', 'integer', 'boolean', 'object', 'array']),
    title: z.string().optional(),
    description: z.string().optional(),
    enum: z.array(z.union([z.string(), z.number()])).optional(),
    format: z.enum(['date', 'email', 'uuid', 'file']).optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    default: z.unknown().optional(),
  })
  .strict();

/** JSON-Schema subset for instance input; drives the "start workflow" form. */
export const InputSchemaSchema = z
  .object({
    type: z.literal('object'),
    properties: z.record(InputPropertySchema),
    required: z.array(z.string()).optional(),
  })
  .strict();

export const WorkflowDefinitionSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_]{1,62}$/, 'keys are lower_snake_case, 2-63 chars'),
    name: z.string().min(1).max(120),
    version: z.number().int().positive().optional(),
    description: z.string().max(1000).optional(),
    input_schema: InputSchemaSchema.optional(),
    start: StepIdSchema,
    steps: z
      .record(StepIdSchema, StepSchema)
      .refine((s) => Object.keys(s).length > 0, { message: 'at least one step is required' }),
    /** Designer canvas positions; ignored by the engine. */
    layout: z.record(z.object({ x: z.number(), y: z.number() }).strict()).optional(),
  })
  .strict();

export type Assignee = z.infer<typeof AssigneeSchema>;
export type RetryPolicy = z.infer<typeof RetrySchema>;
export type FormField = z.infer<typeof FormFieldSchema>;
export type HumanTaskStep = z.infer<typeof HumanTaskStepSchema>;
export type ConditionStep = z.infer<typeof ConditionStepSchema>;
export type HttpStep = z.infer<typeof HttpStepSchema>;
export type EmailStep = z.infer<typeof EmailStepSchema>;
export type SetVarsStep = z.infer<typeof SetVarsStepSchema>;
export type TimerStep = z.infer<typeof TimerStepSchema>;
export type ParallelStep = z.infer<typeof ParallelStepSchema>;
export type AiExtractStep = z.infer<typeof AiExtractStepSchema>;
export type SubworkflowStep = z.infer<typeof SubworkflowStepSchema>;
export type EndStep = z.infer<typeof EndStepSchema>;
export type Step = z.infer<typeof StepSchema>;
export type InputSchema = z.infer<typeof InputSchemaSchema>;
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

/** Receipt extraction result (Phase 6), validated after the LLM answers. */
export const ReceiptSchema = z
  .object({
    merchant: z.string().min(1),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
    total_amount: z.number().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/, 'currency must be ISO-4217 (e.g. INR)'),
    category: z.enum(['travel', 'meals', 'lodging', 'equipment', 'software', 'other']),
  })
  .strict();
export type Receipt = z.infer<typeof ReceiptSchema>;
