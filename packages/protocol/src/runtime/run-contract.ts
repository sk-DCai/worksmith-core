import { z } from 'zod';
import { approvalPostureSchema, DEFAULT_AGENT_ID } from '../entities/agent.js';
import { isoTimestampSchema } from '../entities/common.js';
import {
  boundedTextSchema,
  generationSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  serializedByteLength,
  uiSequenceSchema,
  withSerializedByteCap,
} from './limits.js';
import { providerSelectionSchema } from './provider-descriptor.js';
import { publicErrorSchema, publicResponseSchema } from './public-error.js';
import { type UIMessageChunk, uiMessageChunkSchema } from './ui-message-chunk.js';
import {
  hasPendingToolApproval,
  initialUIMessageLifecycleState,
  transitionUIMessageLifecycle,
  type UIMessageLifecycleState,
  uiMessageChunkApprovalSuspensionSchema,
  uiMessageChunkLifecyclePrefixSchema,
  uiMessageChunkSequenceSchema,
  uiMessageLifecycleStateSchema,
} from './ui-message-lifecycle.js';

/** Cross-boundary semantics are LOCKED in docs/contracts/w1-runtime.md. */

export const runStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_for_approval',
  'reconciling',
  'outcome_unknown',
  'completed',
  'failed',
  'cancelled',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const terminalRunStatusSchema = z.enum(['completed', 'failed', 'cancelled']);
export type TerminalRunStatus = z.infer<typeof terminalRunStatusSchema>;

export const resumableRunStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_for_approval',
  'reconciling',
  'outcome_unknown',
]);
export type ResumableRunStatus = z.infer<typeof resumableRunStatusSchema>;

export const runtimeRunSchema = z
  .object({
    runId: runtimeIdSchema,
    taskId: runtimeIdSchema,
    inputMessageId: runtimeIdSchema,
    status: runStatusSchema,
    generation: generationSchema,
    lastSequence: uiSequenceSchema.nullable(),
    cancelRequested: z.boolean(),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();
export type RuntimeRun = z.infer<typeof runtimeRunSchema>;

/**
 * How many folders one chat may narrow itself to. A chat scope is a SUBSET of
 * the agent's own grants, and an agent with more granted folders than this has a
 * settings problem the composer cannot fix; the cap keeps a hostile renderer
 * from handing admission an unbounded path list to canonicalize.
 */
const MAXIMUM_RUN_SCOPE_PATHS = 64;

/**
 * The per-chat folder scope one run is asked to work under (agent-desk plan §1
 * invariant 4: "agent-level defaults plus per-chat on/off overrides in the
 * composer folder chip; 'work with no folder' is legal").
 *
 * The renderer PROPOSES; admission DISPOSES. `subset` names paths the composer
 * showed the user from that agent's own grants, and admission accepts them only
 * when each one is still an exact granted path — a scope can therefore narrow
 * the run's grants and never widen them. An ABSENT field means `inherit`, which
 * is exactly today's behaviour, so every pre-existing caller is unchanged.
 */
export const runFolderScopeSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('inherit') }).strict(),
  z.object({ mode: z.literal('none') }).strict(),
  z
    .object({
      mode: z.literal('subset'),
      paths: z.array(z.string().min(1).max(4_096)).min(1).max(MAXIMUM_RUN_SCOPE_PATHS),
    })
    .strict(),
]);
export type RunFolderScope = z.infer<typeof runFolderScopeSchema>;

export const startRunRequestSchema = withSerializedByteCap(
  z
    .object({
      clientRequestId: runtimeIdSchema,
      taskId: runtimeIdSchema,
      /** Renderer-selected project identity only; roots/paths remain trusted-side data. */
      projectId: runtimeIdSchema.nullable().default(null),
      inputMessageId: runtimeIdSchema,
      content: boundedTextSchema(),
      provider: providerSelectionSchema,
      /**
       * W5 A1: the roster identity this run adopts. Omission defaults to the built-in
       * assistant; the renderer selects identity while trusted-side data stays private.
       */
      agentId: runtimeIdSchema.default(DEFAULT_AGENT_ID),
      threadRootId: runtimeIdSchema.optional(),
      /** Opaque, main-issued selections. Host paths never enter this contract. */
      attachmentHandles: z.array(z.string().min(32).max(128)).min(1).max(4).optional(),
      /**
       * M13b (D-06): the user has been shown the credential warning for THIS
       * message and chose to send it anyway.
       *
       * A credential typed into a chat lands verbatim in nine durable columns
       * and none of them can be masked at rest — the crash-recovery contract
       * fences every model attempt on a canonical hash of `messages`, so masking
       * either kills a resume or makes the resumed run answer a different
       * question. Admission is therefore the last point where those writes can
       * be PREVENTED rather than corrupted, and this flag is the only way past
       * it. Defaults to false, so a caller that has not shown the warning
       * cannot accidentally suppress it; an omitting (pre-M13b) caller behaves
       * exactly as a first attempt.
       *
       * Setting it does not make the message safe. It records that the user was
       * told and proceeded: a speed bump with a receipt, not a wall.
       */
      acknowledgeSensitiveContent: z.boolean().default(false),
      /**
       * B3 (additive; absent = today): the folder scope THIS run works under.
       * Omitted means `inherit` — the agent's own grants, unchanged — so no
       * existing caller changes behaviour by not sending it. See
       * {@link runFolderScopeSchema} for why a subset can only narrow.
       */
      folderScope: runFolderScopeSchema.optional(),
      /**
       * B3 (additive; absent = today): the approval posture THIS run is gated
       * under (agent-desk plan §1 invariant 5 — approval posture is per chat).
       *
       * It is a RUN-SCOPED override, never a write: the agent's stored posture
       * is untouched, a concurrent run of the same agent keeps that posture, and
       * the next run without the field is gated by it again. Per-tool policy and
       * the hardline blocklist still win — a posture cannot unlock either.
       */
      approvalPosture: approvalPostureSchema.optional(),
    })
    .strict(),
  RUNTIME_LIMITS.requestBytes,
  'Start-run request'
);
export type StartRunRequest = z.infer<typeof startRunRequestSchema>;

export const startRunResponseSchema = publicResponseSchema(
  z.object({ run: runtimeRunSchema }).strict()
);
export type StartRunResponse = z.infer<typeof startRunResponseSchema>;

export const getRunRequestSchema = withSerializedByteCap(
  z.object({ runId: runtimeIdSchema }).strict(),
  RUNTIME_LIMITS.requestBytes,
  'Get-run request'
);
export type GetRunRequest = z.infer<typeof getRunRequestSchema>;

export const getRunResponseSchema = publicResponseSchema(
  z.object({ run: runtimeRunSchema }).strict()
);
export type GetRunResponse = z.infer<typeof getRunResponseSchema>;

export const stopRunRequestSchema = withSerializedByteCap(
  z.object({ runId: runtimeIdSchema, clientRequestId: runtimeIdSchema }).strict(),
  RUNTIME_LIMITS.requestBytes,
  'Stop-run request'
);
export type StopRunRequest = z.infer<typeof stopRunRequestSchema>;

export const stopRunResponseSchema = publicResponseSchema(
  z
    .object({
      runId: runtimeIdSchema,
      status: runStatusSchema,
      cancelRequested: z.boolean(),
    })
    .strict()
);
export type StopRunResponse = z.infer<typeof stopRunResponseSchema>;

export const subscribeRunRequestSchema = withSerializedByteCap(
  z.object({ runId: runtimeIdSchema, afterSequence: uiSequenceSchema.nullable() }).strict(),
  RUNTIME_LIMITS.requestBytes,
  'Subscribe-run request'
);
export type SubscribeRunRequest = z.infer<typeof subscribeRunRequestSchema>;

const subscriptionSetupSchema = z
  .object({
    subscriptionId: runtimeIdSchema,
    runId: runtimeIdSchema,
    afterSequence: uiSequenceSchema.nullable(),
    replayFromSequence: uiSequenceSchema.nullable(),
    latestSequence: uiSequenceSchema.nullable(),
    status: runStatusSchema,
    transport: z.literal('message-port'),
    protocolVersion: z.literal(1),
  })
  .strict()
  .superRefine(({ afterSequence, latestSequence, replayFromSequence }, context) => {
    if (afterSequence !== null && latestSequence === null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['latestSequence'],
        message: 'A non-null acknowledgement requires a persisted latest sequence',
      });
    }
    if (afterSequence !== null && latestSequence !== null && afterSequence > latestSequence) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['afterSequence'],
        message: 'Acknowledged sequence cannot exceed the latest persisted sequence',
      });
    }
    const expectedReplay =
      latestSequence === null || afterSequence === latestSequence
        ? null
        : afterSequence === null
          ? 0
          : afterSequence + 1;
    if (
      (expectedReplay !== null && !Number.isSafeInteger(expectedReplay)) ||
      replayFromSequence !== expectedReplay
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['replayFromSequence'],
        message: 'Replay must begin immediately after the acknowledged sequence',
      });
    }
  });

export const subscribeRunResponseSchema = publicResponseSchema(subscriptionSetupSchema);
export type SubscribeRunResponse = z.infer<typeof subscribeRunResponseSchema>;

export const subscribeRunExchangeSchema = z
  .object({
    request: subscribeRunRequestSchema,
    response: subscribeRunResponseSchema,
  })
  .strict()
  .superRefine(({ request, response }, context) => {
    if (!response.ok) return;
    if (response.value.runId !== request.runId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['response', 'value', 'runId'],
        message: 'Subscribe response run ID does not match its request',
      });
    }
    if (response.value.afterSequence !== request.afterSequence) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['response', 'value', 'afterSequence'],
        message: 'Subscribe response acknowledgement does not match its request',
      });
    }
  });

export const ackRunRequestSchema = withSerializedByteCap(
  z
    .object({
      runId: runtimeIdSchema,
      subscriptionId: runtimeIdSchema,
      throughSequence: uiSequenceSchema,
    })
    .strict(),
  RUNTIME_LIMITS.requestBytes,
  'Acknowledge-run request'
);
export type AckRunRequest = z.infer<typeof ackRunRequestSchema>;

export const ackRunResponseSchema = publicResponseSchema(
  z
    .object({
      runId: runtimeIdSchema,
      subscriptionId: runtimeIdSchema,
      acknowledgedThroughSequence: uiSequenceSchema,
    })
    .strict()
);
export type AckRunResponse = z.infer<typeof ackRunResponseSchema>;

export const streamResetReasonSchema = z.enum([
  'lease_expired',
  'provider_retry',
  'reconciliation',
  'stream_rebuild',
]);

const appendEnvelopeSchema = z
  .object({
    runId: runtimeIdSchema,
    sequence: uiSequenceSchema,
    generation: generationSchema,
    op: z.literal('append'),
    chunk: uiMessageChunkSchema,
  })
  .strict();
const resetEnvelopeSchema = z
  .object({
    runId: runtimeIdSchema,
    sequence: uiSequenceSchema,
    generation: generationSchema,
    op: z.literal('reset'),
    reason: streamResetReasonSchema,
  })
  .strict();
const statusEnvelopeSchema = z
  .object({
    runId: runtimeIdSchema,
    sequence: uiSequenceSchema,
    generation: generationSchema,
    op: z.literal('status'),
    status: resumableRunStatusSchema,
    error: publicErrorSchema.optional(),
  })
  .strict();
const terminalEnvelopeSchema = z
  .object({
    runId: runtimeIdSchema,
    sequence: uiSequenceSchema,
    generation: generationSchema,
    op: z.literal('terminal'),
    status: terminalRunStatusSchema,
    error: publicErrorSchema.optional(),
  })
  .strict();

export const runStreamEnvelopeSchema = withSerializedByteCap(
  z
    .discriminatedUnion('op', [
      appendEnvelopeSchema,
      resetEnvelopeSchema,
      statusEnvelopeSchema,
      terminalEnvelopeSchema,
    ])
    .superRefine((envelope, context) => {
      if (envelope.op === 'status') {
        if (envelope.status === 'outcome_unknown' && envelope.error?.code !== 'outcome_unknown') {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['error'],
            message: 'Unknown outcomes require the canonical outcome_unknown public error',
          });
        }
        if (envelope.status !== 'outcome_unknown' && envelope.error) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['error'],
            message: `${envelope.status} status envelopes cannot contain an error`,
          });
        }
      }
      if (envelope.op === 'terminal') {
        if (envelope.status === 'failed' && !envelope.error) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['error'],
            message: 'Failed terminal envelopes require a public error',
          });
        }
        if (envelope.status === 'completed' && envelope.error) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['error'],
            message: 'Completed terminal envelopes cannot contain an error',
          });
        }
        if (
          envelope.status === 'cancelled' &&
          envelope.error &&
          envelope.error.code !== 'cancelled'
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['error', 'code'],
            message: 'Cancelled terminal errors must use the cancelled code',
          });
        }
      }
    }),
  RUNTIME_LIMITS.envelopeBytes,
  'Run stream envelope'
);
export type RunStreamEnvelope = z.infer<typeof runStreamEnvelopeSchema>;

/** A bounded replay/delivery batch; live publication may send single envelopes. */
export const runStreamEnvelopeBatchSchema = z
  .array(runStreamEnvelopeSchema)
  .min(1)
  .max(RUNTIME_LIMITS.replayBatchEnvelopes)
  .superRefine((envelopes, context) => {
    if (serializedByteLength(envelopes) > RUNTIME_LIMITS.replayBatchBytes) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Envelope batch exceeds the replay batch byte limit',
      });
    }
    envelopes.forEach((envelope, index) => {
      const previous = envelopes[index - 1];
      if (!previous) return;
      if (envelope.runId !== previous.runId) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'runId'],
          message: 'Envelope batch cannot mix runs',
        });
      }
      if (envelope.sequence !== previous.sequence + 1) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'sequence'],
          message: 'Envelope batch sequences must be contiguous',
        });
      }
      const expectedGeneration =
        envelope.op === 'reset' ? previous.generation + 1 : previous.generation;
      if (!Number.isSafeInteger(expectedGeneration) || envelope.generation !== expectedGeneration) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'generation'],
          message: 'Generation changes only once on reset',
        });
      }
    });
  });
export type RunStreamEnvelopeBatch = z.infer<typeof runStreamEnvelopeBatchSchema>;

/**
 * Retained UI chunks per run generation. This is a runaway guard, NOT the real
 * resource bound — `RUNTIME_LIMITS.unacknowledgedBytes` (4 MiB) is, and it is
 * checked alongside this count on every append.
 *
 * Sized so that bytes, not count, decide. A measured live Bedrock run emits
 * ~10 characters per `text-delta` (a 620-word answer produced 409 chunks), so
 * one retained chunk serializes to ~78 bytes and 4 MiB buys ~53,000 of them.
 * The old value of 4,096 sat far below that and became the effective governor:
 * it tripped at roughly a 6,000-word answer, and sooner across a multi-step
 * agentic run, because the count accumulates over the WHOLE generation rather
 * than per message. That was unreachable while a step could only emit 2,048
 * output tokens, but the catalog now allows up to 64,000 per step and up to
 * 120 steps, which puts it well inside normal use.
 *
 * Breaching is not a soft failure: `RunStreamEnvelopeLifecycleValidator` returns
 * a failed transition, and the renderer turns that into `session.markError` plus
 * a detach — the transcript freezes and the task reads as errored while the
 * model is still happily generating. Keeping this above the byte cap means the
 * byte cap is what fires, which is the bound we actually intend to enforce.
 */
const RUN_STREAM_UI_CHUNK_LIMIT = 65_536;

export const runStreamLifecycleCheckpointSchema = z
  .object({
    runId: z.union([z.literal(''), runtimeIdSchema]),
    lastSequence: uiSequenceSchema.nullable(),
    generation: generationSchema,
    uiChunks: z.array(uiMessageChunkSchema).max(RUN_STREAM_UI_CHUNK_LIMIT),
    status: runStatusSchema,
    runTerminal: z.boolean(),
  })
  .strict()
  .superRefine(({ lastSequence, runId, runTerminal, status, uiChunks }, context) => {
    if (lastSequence !== null && runId === '') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['runId'],
        message: 'A sequenced checkpoint requires a run ID',
      });
    }
    const lifecycle = runTerminal
      ? uiMessageChunkSequenceSchema.safeParse(uiChunks)
      : uiChunks.length === 0
        ? { success: true }
        : uiMessageChunkLifecyclePrefixSchema.safeParse(uiChunks);
    if (!lifecycle.success) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['uiChunks'],
        message: 'Checkpoint contains an invalid AI message lifecycle',
      });
    }
    if (terminalRunStatusSchema.safeParse(status).success !== runTerminal) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'Checkpoint terminality must match its public status',
      });
    }
    if (
      status === 'waiting_for_approval' &&
      !uiMessageChunkApprovalSuspensionSchema.safeParse(uiChunks).success
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'Approval suspension requires a typed outstanding approval request',
      });
    }
  });
export type RunStreamLifecycleCheckpoint = z.infer<typeof runStreamLifecycleCheckpointSchema>;

export type RunStreamTransitionResult =
  | {
      readonly success: true;
      readonly disposition: 'applied' | 'ignored_duplicate';
      readonly checkpoint: RunStreamLifecycleCheckpoint;
    }
  | { readonly success: false; readonly reason: string };

export type RunStreamEnvelopeTransitionResult =
  | (Extract<RunStreamTransitionResult, { readonly success: true }> & {
      readonly envelope: RunStreamEnvelope;
    })
  | Extract<RunStreamTransitionResult, { readonly success: false }>;

export type RunStreamEnvelopeApplyResult =
  | {
      readonly success: true;
      readonly disposition: 'applied' | 'ignored_duplicate';
      readonly envelope: RunStreamEnvelope;
    }
  | Extract<RunStreamTransitionResult, { readonly success: false }>;

export type RunStreamBatchApplyResult =
  | {
      readonly success: true;
      readonly disposition: 'applied' | 'ignored_duplicate';
    }
  | Extract<RunStreamTransitionResult, { readonly success: false }>;

export interface RunStreamLifecycleValidatorInstrumentation {
  readonly onUIMessageLifecycleTransition?: () => void;
  readonly onCheckpointMaterialized?: () => void;
}

const failedTransition = (
  reason: string
): Extract<RunStreamTransitionResult, { readonly success: false }> => ({
  success: false,
  reason,
});

/**
 * Stateful validator used by every live MessagePort receiver and replay batch.
 * Callers retain the checkpoint across delivery batches; reset clears only the
 * partial AI message lifecycle, never the global UI sequence.
 */
export class RunStreamEnvelopeLifecycleValidator {
  private checkpoint: RunStreamLifecycleCheckpoint;
  private uiState: UIMessageLifecycleState;
  private uiChunksBytes: number;

  constructor(
    checkpoint: RunStreamLifecycleCheckpoint = {
      runId: '',
      lastSequence: null,
      generation: 0,
      uiChunks: [],
      status: 'queued',
      runTerminal: false,
    },
    private readonly instrumentation?: RunStreamLifecycleValidatorInstrumentation
  ) {
    const validated = runStreamLifecycleCheckpointSchema.parse(checkpoint);
    this.checkpoint = {
      ...validated,
      uiChunks: [...validated.uiChunks],
    };
    this.uiChunksBytes = serializedByteLength(validated.uiChunks);
    this.uiState = initialUIMessageLifecycleState();
    for (const chunk of validated.uiChunks) {
      const transition = this.transitionUI(chunk);
      if (!transition.success) {
        throw new TypeError('Checkpoint contains an invalid AI message lifecycle');
      }
      this.uiState = transition.state;
    }
  }

  snapshot(): RunStreamLifecycleCheckpoint {
    try {
      this.instrumentation?.onCheckpointMaterialized?.();
    } catch {
      // Diagnostics cannot influence boundary validation.
    }
    return { ...this.checkpoint, uiChunks: [...this.checkpoint.uiChunks] };
  }

  get lastSequence(): z.infer<typeof uiSequenceSchema> | null {
    return this.checkpoint.lastSequence;
  }

  get runTerminal(): boolean {
    return this.checkpoint.runTerminal;
  }

  /** Validates and applies one envelope without copying retained UI history. */
  acceptIncremental(input: unknown): RunStreamEnvelopeApplyResult {
    const parsed = runStreamEnvelopeSchema.safeParse(input);
    if (!parsed.success) return failedTransition('Envelope shape is invalid');
    return this.applyEnvelope(parsed.data);
  }

  /** Backward-compatible single-envelope API with a defensive checkpoint. */
  accept(input: unknown): RunStreamEnvelopeTransitionResult {
    const transition = this.acceptIncremental(input);
    if (!transition.success) return transition;
    return { ...transition, checkpoint: this.snapshot() };
  }

  /** Atomically validates a batch, materializing no checkpoint on success. */
  acceptBatchIncremental(input: unknown): RunStreamBatchApplyResult {
    const parsed = runStreamEnvelopeBatchSchema.safeParse(input);
    if (!parsed.success) return failedTransition('Envelope batch shape is invalid');
    const candidate = this.fork();
    let disposition: 'applied' | 'ignored_duplicate' = 'ignored_duplicate';
    for (const envelope of parsed.data) {
      const result = candidate.applyEnvelope(envelope);
      if (!result.success) return result;
      if (result.disposition === 'applied') disposition = 'applied';
    }
    this.checkpoint = candidate.checkpoint;
    this.uiState = candidate.uiState;
    this.uiChunksBytes = candidate.uiChunksBytes;
    return { success: true, disposition };
  }

  /** Backward-compatible batch API with one boundary checkpoint. */
  acceptBatch(input: unknown): RunStreamTransitionResult {
    const transition = this.acceptBatchIncremental(input);
    if (!transition.success) return transition;
    return { ...transition, checkpoint: this.snapshot() };
  }

  /** One history copy for atomic batch candidates; no history revalidation. */
  fork(): RunStreamEnvelopeLifecycleValidator {
    const candidate = Object.create(
      RunStreamEnvelopeLifecycleValidator.prototype
    ) as RunStreamEnvelopeLifecycleValidator;
    candidate.checkpoint = {
      ...this.checkpoint,
      uiChunks: [...this.checkpoint.uiChunks],
    };
    candidate.uiState = uiMessageLifecycleStateSchema.parse(this.uiState);
    candidate.uiChunksBytes = this.uiChunksBytes;
    Object.defineProperty(candidate, 'instrumentation', {
      configurable: true,
      enumerable: false,
      value: this.instrumentation,
      writable: false,
    });
    return candidate;
  }

  private applyEnvelope(envelope: RunStreamEnvelope): RunStreamEnvelopeApplyResult {
    const current = this.checkpoint;
    if (current.runId !== '' && envelope.runId !== current.runId) {
      return failedTransition('Envelope run ID changed');
    }
    if (current.lastSequence !== null && envelope.sequence <= current.lastSequence) {
      return {
        success: true,
        disposition: 'ignored_duplicate',
        envelope,
      };
    }
    if (current.runTerminal) return failedTransition('Envelope appears after durable terminal');
    const expectedSequence = current.lastSequence === null ? 0 : current.lastSequence + 1;
    if (!Number.isSafeInteger(expectedSequence) || envelope.sequence > expectedSequence) {
      return failedTransition('Envelope sequence has a forward gap');
    }

    if (envelope.op === 'reset') {
      if (current.lastSequence === null) {
        return failedTransition('Reset requires an earlier persisted envelope');
      }
      const expectedGeneration = current.generation + 1;
      if (!Number.isSafeInteger(expectedGeneration) || envelope.generation !== expectedGeneration) {
        return failedTransition('Reset did not increment generation exactly once');
      }
      this.checkpoint = {
        runId: envelope.runId,
        lastSequence: envelope.sequence,
        generation: envelope.generation,
        uiChunks: [],
        status: 'running',
        runTerminal: false,
      };
      this.uiState = initialUIMessageLifecycleState();
      this.uiChunksBytes = 2;
      return { success: true, disposition: 'applied', envelope };
    }

    if (envelope.generation !== current.generation) {
      return failedTransition('Generation changed without reset');
    }

    if (envelope.op === 'append') {
      const nextUIChunksBytes =
        this.uiChunksBytes +
        (current.uiChunks.length === 0 ? 0 : 1) +
        serializedByteLength(envelope.chunk);
      if (
        current.uiChunks.length >= RUN_STREAM_UI_CHUNK_LIMIT ||
        nextUIChunksBytes > RUNTIME_LIMITS.unacknowledgedBytes
      ) {
        return failedTransition('AI message chunk lifecycle exceeds its retained limits');
      }
      const ui = this.transitionUI(envelope.chunk);
      if (!ui.success) return failedTransition('AI message chunk lifecycle is invalid');
      current.uiChunks.push(envelope.chunk);
      this.uiState = ui.state;
      this.uiChunksBytes = nextUIChunksBytes;
      this.checkpoint = {
        runId: envelope.runId,
        lastSequence: envelope.sequence,
        generation: envelope.generation,
        uiChunks: current.uiChunks,
        status:
          current.status === 'queued' ||
          (current.status === 'waiting_for_approval' &&
            envelope.chunk.type === 'tool-approval-response')
            ? 'running'
            : current.status,
        runTerminal: false,
      };
      return { success: true, disposition: 'applied', envelope };
    }

    if (envelope.op === 'status') {
      if (envelope.status === 'waiting_for_approval' && !hasPendingToolApproval(this.uiState)) {
        return failedTransition('Approval status requires a typed outstanding approval request');
      }
      this.checkpoint = {
        ...current,
        runId: envelope.runId,
        lastSequence: envelope.sequence,
        status: envelope.status,
      };
      return { success: true, disposition: 'applied', envelope };
    }

    if (!this.uiState.terminal) {
      return failedTransition('Durable terminal arrived before the AI message lifecycle completed');
    }
    this.checkpoint = {
      ...current,
      runId: envelope.runId,
      lastSequence: envelope.sequence,
      status: envelope.status,
      runTerminal: true,
    };
    return { success: true, disposition: 'applied', envelope };
  }

  private transitionUI(chunk: UIMessageChunk) {
    try {
      this.instrumentation?.onUIMessageLifecycleTransition?.();
    } catch {
      // Diagnostics cannot influence boundary validation.
    }
    return transitionUIMessageLifecycle(this.uiState, chunk);
  }
}

export const createRunStreamEnvelopeLifecycleValidator = (
  checkpoint?: RunStreamLifecycleCheckpoint
): RunStreamEnvelopeLifecycleValidator => new RunStreamEnvelopeLifecycleValidator(checkpoint);

export const streamDetachReasonSchema = z.enum([
  'client_close',
  'navigation',
  'shutdown',
  'backpressure',
]);

export const runStreamDeliveryBatchSchema = withSerializedByteCap(
  z
    .object({
      type: z.literal('batch'),
      subscriptionId: runtimeIdSchema,
      envelopes: runStreamEnvelopeBatchSchema,
    })
    .strict(),
  RUNTIME_LIMITS.replayBatchBytes,
  'Run stream delivery batch'
);

export const runStreamBackpressureSchema = z
  .object({
    type: z.literal('backpressure'),
    subscriptionId: runtimeIdSchema,
    queuedEnvelopes: z.number().int().nonnegative().max(RUNTIME_LIMITS.unacknowledgedEnvelopes),
    queuedBytes: z.number().int().nonnegative().max(RUNTIME_LIMITS.queuedSubscriberBytes),
    acknowledgedThroughSequence: uiSequenceSchema.nullable(),
    retryAfterMs: z.number().int().positive().max(30_000),
  })
  .strict();

export const runStreamClosedSchema = z
  .object({
    type: z.literal('closed'),
    subscriptionId: runtimeIdSchema,
    reason: z.enum(['detached', 'backpressure', 'runtime_unavailable', 'terminal']),
    error: publicErrorSchema.optional(),
  })
  .strict()
  .superRefine(({ error, reason }, context) => {
    const expectedErrorCode =
      reason === 'runtime_unavailable'
        ? 'runtime_unavailable'
        : reason === 'backpressure'
          ? 'stream_gap'
          : undefined;
    if (expectedErrorCode === undefined && error) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['error'],
        message: `${reason} close cannot contain an error`,
      });
    }
    if (expectedErrorCode !== undefined && error?.code !== expectedErrorCode) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['error'],
        message: `${reason} close requires a ${expectedErrorCode} error`,
      });
    }
  });

export const runStreamDeliverySchema = withSerializedByteCap(
  z.union([runStreamDeliveryBatchSchema, runStreamBackpressureSchema, runStreamClosedSchema]),
  RUNTIME_LIMITS.replayBatchBytes,
  'Run stream delivery'
);
export type RunStreamDelivery = z.infer<typeof runStreamDeliverySchema>;

export type RunStreamDeliveryValidationResult =
  | {
      readonly success: true;
      readonly delivery: RunStreamDelivery;
      readonly checkpoint: RunStreamLifecycleCheckpoint;
    }
  | { readonly success: false; readonly reason: string };

/** Shape-parses a live port message and applies every enclosed envelope atomically. */
export function validateRunStreamDelivery(
  validator: RunStreamEnvelopeLifecycleValidator,
  input: unknown
): RunStreamDeliveryValidationResult {
  const parsed = runStreamDeliverySchema.safeParse(input);
  if (!parsed.success) return { success: false, reason: 'Run stream delivery shape is invalid' };
  if (parsed.data.type === 'batch') {
    const transition = validator.acceptBatchIncremental(parsed.data.envelopes);
    if (!transition.success) return transition;
  }
  return {
    success: true,
    delivery: parsed.data,
    checkpoint: validator.snapshot(),
  };
}

export const runStreamAckControlSchema = z
  .object({
    type: z.literal('ack'),
    subscriptionId: runtimeIdSchema,
    runId: runtimeIdSchema,
    throughSequence: uiSequenceSchema,
  })
  .strict();

export const runStreamDetachControlSchema = z
  .object({
    type: z.literal('detach'),
    subscriptionId: runtimeIdSchema,
    runId: runtimeIdSchema,
    reason: streamDetachReasonSchema,
  })
  .strict();

export const runStreamControlSchema = withSerializedByteCap(
  z.union([runStreamAckControlSchema, runStreamDetachControlSchema]),
  RUNTIME_LIMITS.requestBytes,
  'Run stream control'
);
export type RunStreamControl = z.infer<typeof runStreamControlSchema>;

export const runStreamSubscriptionCheckpointSchema = z
  .object({
    subscriptionId: runtimeIdSchema,
    runId: runtimeIdSchema,
    highestOfferedSequence: uiSequenceSchema.nullable(),
    acknowledgedThroughSequence: uiSequenceSchema.nullable(),
    unacknowledgedEnvelopes: z
      .number()
      .int()
      .nonnegative()
      .max(RUNTIME_LIMITS.unacknowledgedEnvelopes),
    unacknowledgedBytes: z.number().int().nonnegative().max(RUNTIME_LIMITS.unacknowledgedBytes),
    backpressured: z.boolean(),
    closed: z.boolean(),
    lifecycle: runStreamLifecycleCheckpointSchema,
  })
  .strict();
export type RunStreamSubscriptionCheckpoint = z.infer<typeof runStreamSubscriptionCheckpointSchema>;

export type RunStreamSubscriptionTransitionResult =
  | {
      readonly success: true;
      readonly disposition: 'applied' | 'ignored_duplicate';
      readonly checkpoint: RunStreamSubscriptionCheckpoint;
    }
  | { readonly success: false; readonly reason: string };

const failedSubscriptionTransition = (reason: string): RunStreamSubscriptionTransitionResult => ({
  success: false,
  reason,
});

/**
 * Correlates one successful subscribe setup with all later port traffic. It
 * composes envelope lifecycle validation with offered/acknowledged windows and
 * makes close/detach final for that transferred port.
 */
export class RunStreamSubscriptionValidator {
  private readonly subscriptionId: string;
  private readonly runId: string;
  private lifecycle: RunStreamEnvelopeLifecycleValidator;
  private highestOfferedSequence: z.infer<typeof uiSequenceSchema> | null;
  private acknowledgedThroughSequence: z.infer<typeof uiSequenceSchema> | null;
  private readonly unacknowledgedByteLengths = new Map<number, number>();
  private backpressured = false;
  private closed = false;

  constructor(exchange: unknown, lifecycleCheckpoint?: unknown) {
    const parsed = subscribeRunExchangeSchema.parse(exchange);
    if (!parsed.response.ok) {
      throw new Error('A failed subscribe exchange cannot create a stream validator');
    }
    const setup = parsed.response.value;
    this.subscriptionId = setup.subscriptionId;
    this.runId = setup.runId;
    this.highestOfferedSequence = setup.afterSequence;
    this.acknowledgedThroughSequence = setup.afterSequence;
    this.lifecycle =
      lifecycleCheckpoint === undefined
        ? new RunStreamEnvelopeLifecycleValidator()
        : new RunStreamEnvelopeLifecycleValidator(
            runStreamLifecycleCheckpointSchema.parse(lifecycleCheckpoint)
          );
    const lifecycle = this.lifecycle.snapshot();
    if (lifecycle.lastSequence !== setup.afterSequence) {
      throw new Error('Subscribe acknowledgement does not match the retained lifecycle checkpoint');
    }
    if (lifecycle.runId !== '' && lifecycle.runId !== setup.runId) {
      throw new Error('Subscribe run ID does not match the retained lifecycle checkpoint');
    }
    if (
      lifecycleCheckpoint !== undefined &&
      setup.replayFromSequence === null &&
      lifecycle.status !== setup.status
    ) {
      throw new Error('Completed replay setup does not match the retained lifecycle status');
    }
    if (
      lifecycleCheckpoint !== undefined &&
      lifecycle.runTerminal &&
      setup.replayFromSequence !== null
    ) {
      throw new Error('A terminal retained lifecycle cannot have pending replay');
    }
  }

  snapshot(): RunStreamSubscriptionCheckpoint {
    let unacknowledgedBytes = 0;
    for (const byteLength of this.unacknowledgedByteLengths.values()) {
      unacknowledgedBytes += byteLength;
    }
    return runStreamSubscriptionCheckpointSchema.parse({
      subscriptionId: this.subscriptionId,
      runId: this.runId,
      highestOfferedSequence: this.highestOfferedSequence,
      acknowledgedThroughSequence: this.acknowledgedThroughSequence,
      unacknowledgedEnvelopes: this.unacknowledgedByteLengths.size,
      unacknowledgedBytes,
      backpressured: this.backpressured,
      closed: this.closed,
      lifecycle: this.lifecycle.snapshot(),
    });
  }

  acceptDelivery(input: unknown): RunStreamSubscriptionTransitionResult {
    const parsed = runStreamDeliverySchema.safeParse(input);
    if (!parsed.success)
      return failedSubscriptionTransition('Run stream delivery shape is invalid');
    if (this.closed) return failedSubscriptionTransition('Delivery appears after stream close');
    const delivery = parsed.data;
    if (delivery.subscriptionId !== this.subscriptionId) {
      return failedSubscriptionTransition('Delivery subscription ID changed');
    }

    if (delivery.type === 'backpressure') {
      if (delivery.acknowledgedThroughSequence !== this.acknowledgedThroughSequence) {
        return failedSubscriptionTransition(
          'Backpressure acknowledgement does not match client state'
        );
      }
      this.backpressured = true;
      return { success: true, disposition: 'applied', checkpoint: this.snapshot() };
    }

    if (delivery.type === 'closed') {
      if (delivery.reason === 'backpressure' && !this.backpressured) {
        return failedSubscriptionTransition('Backpressure close requires an earlier warning');
      }
      if (delivery.reason === 'terminal' && !this.lifecycle.runTerminal) {
        return failedSubscriptionTransition('Terminal close requires a durable terminal envelope');
      }
      this.closed = true;
      return { success: true, disposition: 'applied', checkpoint: this.snapshot() };
    }

    for (const envelope of delivery.envelopes) {
      if (envelope.runId !== this.runId) {
        return failedSubscriptionTransition('Delivered envelope run ID changed');
      }
    }
    const candidate = this.lifecycle.fork();
    const transition = candidate.acceptBatchIncremental(delivery.envelopes);
    if (!transition.success) return transition;

    const newlyOffered = delivery.envelopes.filter(
      ({ sequence }: RunStreamEnvelope) =>
        this.highestOfferedSequence === null || sequence > this.highestOfferedSequence
    );
    let nextBytes = 0;
    for (const byteLength of this.unacknowledgedByteLengths.values()) {
      nextBytes += byteLength;
    }
    for (const envelope of newlyOffered) {
      nextBytes += serializedByteLength(envelope);
    }
    if (
      this.unacknowledgedByteLengths.size + newlyOffered.length >
      RUNTIME_LIMITS.unacknowledgedEnvelopes
    ) {
      return failedSubscriptionTransition('Offered envelope window exceeds its count limit');
    }
    if (nextBytes > RUNTIME_LIMITS.unacknowledgedBytes) {
      return failedSubscriptionTransition('Offered envelope window exceeds its byte limit');
    }

    this.lifecycle = candidate;
    for (const envelope of newlyOffered) {
      this.unacknowledgedByteLengths.set(envelope.sequence, serializedByteLength(envelope));
      this.highestOfferedSequence = envelope.sequence;
    }
    this.backpressured = false;
    return {
      success: true,
      disposition: transition.disposition,
      checkpoint: this.snapshot(),
    };
  }

  acceptControl(input: unknown): RunStreamSubscriptionTransitionResult {
    const parsed = runStreamControlSchema.safeParse(input);
    if (!parsed.success) return failedSubscriptionTransition('Run stream control shape is invalid');
    if (this.closed) return failedSubscriptionTransition('Control appears after stream close');
    const control = parsed.data;
    if (control.subscriptionId !== this.subscriptionId || control.runId !== this.runId) {
      return failedSubscriptionTransition('Control identifiers do not match stream setup');
    }
    if (control.type === 'detach') {
      this.closed = true;
      return { success: true, disposition: 'applied', checkpoint: this.snapshot() };
    }
    if (
      this.highestOfferedSequence === null ||
      control.throughSequence > this.highestOfferedSequence
    ) {
      return failedSubscriptionTransition('Acknowledgement exceeds the highest offered sequence');
    }
    if (
      this.acknowledgedThroughSequence !== null &&
      control.throughSequence <= this.acknowledgedThroughSequence
    ) {
      return {
        success: true,
        disposition: 'ignored_duplicate',
        checkpoint: this.snapshot(),
      };
    }
    this.acknowledgedThroughSequence = control.throughSequence;
    for (const sequence of this.unacknowledgedByteLengths.keys()) {
      if (sequence <= control.throughSequence) this.unacknowledgedByteLengths.delete(sequence);
    }
    this.backpressured = false;
    return { success: true, disposition: 'applied', checkpoint: this.snapshot() };
  }
}

export const createRunStreamSubscriptionValidator = (
  exchange: unknown,
  lifecycleCheckpoint?: unknown
): RunStreamSubscriptionValidator =>
  new RunStreamSubscriptionValidator(exchange, lifecycleCheckpoint);
