import { z } from 'zod';
import { runtimeIdSchema } from '../runtime/limits.js';
import { publicErrorSchema } from '../runtime/public-error.js';
import { startRunRequestSchema } from '../runtime/start-run-contract.js';
import { agentDescriptionSchema, agentNameSchema, agentPersonaSchema } from './agent.js';
import { modelPinSchema } from './agent-model-pin.js';
import { isoTimestampSchema } from './common.js';
import { managedModelSelectionSchema } from './private-test-account.js';

/** Model output is descriptive, never an AgentCreateRequest with access authority. */
export const generatedAgentConfigurationSchema = z
  .object({
    name: agentNameSchema,
    description: agentDescriptionSchema,
    persona: agentPersonaSchema,
    /** Requirements are requests for supported behavior, not tool or permission grants. */
    requirements: z.array(z.enum(['documents', 'data_summary', 'planning'])).max(3),
  })
  .strict();
export type GeneratedAgentConfiguration = z.infer<typeof generatedAgentConfigurationSchema>;

/** Explicit funding choice. Existing personal pins are never silently converted. */
export const creationModelSelectionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('managed'), pin: managedModelSelectionSchema }).strict(),
  z.object({ kind: z.literal('personal'), pin: modelPinSchema }).strict(),
]);
export type CreationModelSelection = z.infer<typeof creationModelSelectionSchema>;

/** M-1: Claude Opus 5.5 on the global Bedrock profile (was GPT-6 Sol, then GPT-5.6 Sol). */
export const FIRST_USE_PERSONAL_BEDROCK_MODEL_ID = 'global.anthropic.claude-opus-5-5';
// Recovery must retain the model and paid-attempt identity captured by older builds.
// GPT-5.6 Sol is not one of them: it only ran at high effort, so a first use saved
// on it fails closed rather than creating an agent there (MODEL-NO-HIGH-1).
export function isFirstUsePersonalBedrockModel(modelId: string): boolean {
  return modelId === FIRST_USE_PERSONAL_BEDROCK_MODEL_ID || modelId === 'us.openai.gpt-6-sol';
}
/** Legacy Bedrock predicate retained for existing renderer callers. */
export function isUnboundFirstUseModelSelection(selection: CreationModelSelection | null): boolean {
  return (
    selection?.kind === 'personal' &&
    isFirstUsePersonalBedrockModel(selection.pin.modelId) &&
    selection.pin.effort === null
  );
}
/** Structural check only: utility resolves the exact source; main verifies its native binding. */
export function isUnboundPersonalFirstUseModelSelection(
  selection: CreationModelSelection | null
): boolean {
  return (
    selection?.kind === 'personal' &&
    // Retired high-only route: preserve its existing fail-closed recovery.
    selection.pin.modelId !== 'us.openai.gpt-5.6-sol' &&
    (selection.pin.effort === null ||
      selection.pin.effort === 'light' ||
      selection.pin.effort === 'medium')
  );
}

/** Agent/task mapping committed by desktop; runtime and product runs are admitted later. */
export const createdWorkIdentitySchema = z
  .object({
    agentId: runtimeIdSchema,
    taskId: runtimeIdSchema,
  })
  .strict();
export type CreatedWorkIdentity = z.infer<typeof createdWorkIdentitySchema>;

/** Existing start API takes this exact persisted request, never a caller-reserved runId. */
export const firstRunAdmissionSchema = z
  .object({
    request: startRunRequestSchema,
    /** Null until admission returns; a crash before saving it retries the same request. */
    receipt: z
      .object({
        runtimeRunId: runtimeIdSchema,
        productRunId: runtimeIdSchema,
      })
      .strict()
      .nullable(),
  })
  .strict();
export type FirstRunAdmission = z.infer<typeof firstRunAdmissionSchema>;

/** Bounded configuration attempt lifecycle owned by the existing creation intent. */
export const setupOperationSchema = z
  .object({
    operationId: runtimeIdSchema,
    attemptId: runtimeIdSchema,
    attemptIndex: z.number().int().min(0).max(1),
    state: z.enum(['running', 'completed', 'failed', 'unknown', 'cancelled']),
    ownerSessionId: runtimeIdSchema,
    sourceRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
  })
  .strict();
export type SetupOperation = z.infer<typeof setupOperationSchema>;

/** Durable desktop record. Parsing a record does not authenticate or authorize its owner. */
export const agentCreationIntentSchema = z
  .object({
    schemaVersion: z.literal(1),
    intentId: runtimeIdSchema,
    profileId: runtimeIdSchema,
    /** Bound once by trusted desktop session code; null while preserving a pre-auth goal. */
    accountId: runtimeIdSchema.nullable(),
    /** First-use reset creates a new ID; later ordinary creation uses null. */
    firstRunId: runtimeIdSchema.nullable(),
    /** Existing transcript scope and original user message; never create a second conversation. */
    chatScopeId: runtimeIdSchema,
    goalMessageId: runtimeIdSchema,
    goal: z
      .string()
      .min(1)
      .max(32_000)
      .refine((goal) => goal.trim().length > 0, 'Goal cannot be blank'),
    model: creationModelSelectionSchema.nullable(),
    configuration: generatedAgentConfigurationSchema.nullable(),
    setup: setupOperationSchema.optional(),
    work: createdWorkIdentitySchema.nullable(),
    admission: firstRunAdmissionSchema.nullable(),
    checkpoint: z.enum(['captured', 'configured', 'agent_created', 'run_started', 'finished']),
    /** Recovery never erases the last durable checkpoint or goal. */
    interruption: z
      .enum([
        'sign_in_cancelled',
        'reauthentication_required',
        'network_unavailable',
        'allowance_unavailable',
        'configuration_failed',
        'creation_failed',
        'run_failed',
        'cancelled',
      ])
      .nullable(),
    /**
     * Why the first start was REFUSED (D-4 / D-R24), kept with the record so a
     * relaunch still says it. Present exactly while `interruption` is
     * `run_failed` at the `agent_created` checkpoint; cleared by the start
     * that succeeds.
     */
    startRefusal: publicErrorSchema.optional(),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict()
  .superRefine((intent, context) => {
    if (intent.startRefusal !== undefined && intent.interruption !== 'run_failed')
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['startRefusal'],
        message: 'A start refusal is recorded only with the run_failed interruption',
      });
    if (intent.checkpoint !== 'captured') {
      for (const field of ['model', 'configuration'] as const) {
        if (intent[field] === null)
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: 'Configured work requires this field',
          });
      }
      if (
        intent.accountId === null &&
        (!intent.firstRunId || !isUnboundPersonalFirstUseModelSelection(intent.model))
      )
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['accountId'],
          message:
            'Configured work requires a bound account or exact personal first-use generation',
        });
    }
    const committed = ['agent_created', 'run_started', 'finished'].includes(intent.checkpoint);
    if (committed !== (intent.admission !== null))
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['admission'],
        message: 'Committed work requires the exact durable start request',
      });
    if (intent.admission !== null && intent.work !== null) {
      const { request } = intent.admission;
      const matches =
        request.agentId === intent.work.agentId &&
        request.taskId === intent.work.taskId &&
        request.inputMessageId === intent.goalMessageId &&
        request.content === intent.goal;
      if (!matches)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['admission', 'request'],
          message: 'Start request must retain the committed owner, task and original message',
        });
    }
    if (
      ['run_started', 'finished'].includes(intent.checkpoint) &&
      intent.admission?.receipt == null
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['admission', 'receipt'],
        message: 'Started work requires both admitted runtime and product run identities',
      });
    }

    if (committed !== (intent.work !== null))
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['work'],
        message: 'Work identity exists exactly when agent creation has committed',
      });
  });
export type AgentCreationIntent = z.infer<typeof agentCreationIntentSchema>;
