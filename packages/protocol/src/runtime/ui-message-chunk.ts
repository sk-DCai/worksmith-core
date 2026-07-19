import { z } from 'zod';
import {
  boundedPayloadSchema,
  boundedTextSchema,
  jsonObjectSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  serializedByteLength,
  withSerializedByteCap,
} from './limits.js';

/** Stream lifecycle semantics are LOCKED in docs/contracts/w1-runtime.md §3. */

/**
 * Reviewed Zod 3 mirror of the AI SDK 7.0.18 UIMessageChunk subset used by W1.
 * This package intentionally does not import the AI SDK or its Zod 4 runtime.
 */
const providerMetadataSchema = jsonObjectSchema;
const toolMetadataSchema = jsonObjectSchema;
const optionalProviderMetadata = { providerMetadata: providerMetadataSchema.optional() };

export const AI_SDK_7_UI_MESSAGE_CHUNK_TYPES = [
  'text-start',
  'text-delta',
  'text-end',
  'error',
  'tool-input-start',
  'tool-input-delta',
  'tool-input-available',
  'tool-input-error',
  'tool-approval-request',
  'tool-approval-response',
  'tool-output-available',
  'tool-output-error',
  'tool-output-denied',
  'reasoning-start',
  'reasoning-delta',
  'reasoning-end',
  'custom',
  'source-url',
  'source-document',
  'file',
  'reasoning-file',
  'data-*',
  'start-step',
  'finish-step',
  'start',
  'finish',
  'abort',
  'message-metadata',
] as const;

export const SAFE_CHUNK_ERROR_TEXT = {
  model: 'The model stream did not complete.',
  toolInput: 'The tool input could not be prepared.',
  toolOutput: 'The tool did not complete.',
  abort: 'The run was stopped.',
} as const;

export type SafeChunkErrorKind = keyof typeof SAFE_CHUNK_ERROR_TEXT;

/** Maps arbitrary provider/tool failures without inspecting or reflecting them. */
export function mapToSafeChunkErrorText(kind: SafeChunkErrorKind, _cause: unknown): string {
  return SAFE_CHUNK_ERROR_TEXT[kind];
}

const chunkStringSchema = (maximumBytes = RUNTIME_LIMITS.textBytes) =>
  z.union([z.literal(''), boundedTextSchema(maximumBytes)]);

const mediaTypeSchema = z
  .string()
  .min(3)
  .max(255)
  .regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u, 'Invalid media type');

const safeHttpsUrlSchema = z
  .string()
  .min(9)
  .max(2_048)
  .regex(/^https:\/\/[^\s/?#@]+(?::\d+)?(?:[/?#][^\s]*)?$/u, 'Expected credential-free HTTPS URL');
const safeResourceUrlSchema = z.union([
  safeHttpsUrlSchema,
  z
    .string()
    .min(1)
    .max(2_048)
    .regex(/^worksmith-artifact:\/\/[A-Za-z0-9][A-Za-z0-9._~!$&'()*+,;=:@/-]*$/u),
  z
    .string()
    .min(1)
    .max(RUNTIME_LIMITS.payloadBytes)
    .regex(/^data:[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+;base64,[A-Za-z0-9+/=]*$/u),
]);

const textStartSchema = z
  .object({ type: z.literal('text-start'), id: runtimeIdSchema, ...optionalProviderMetadata })
  .strict();
const textDeltaSchema = z
  .object({
    type: z.literal('text-delta'),
    id: runtimeIdSchema,
    delta: chunkStringSchema(),
    ...optionalProviderMetadata,
  })
  .strict();
const textEndSchema = z
  .object({ type: z.literal('text-end'), id: runtimeIdSchema, ...optionalProviderMetadata })
  .strict();
const reasoningStartSchema = z
  .object({ type: z.literal('reasoning-start'), id: runtimeIdSchema, ...optionalProviderMetadata })
  .strict();
const reasoningDeltaSchema = z
  .object({
    type: z.literal('reasoning-delta'),
    id: runtimeIdSchema,
    delta: chunkStringSchema(),
    ...optionalProviderMetadata,
  })
  .strict();
const reasoningEndSchema = z
  .object({ type: z.literal('reasoning-end'), id: runtimeIdSchema, ...optionalProviderMetadata })
  .strict();

const toolInputCommon = {
  toolCallId: runtimeIdSchema,
  toolName: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u),
  providerExecuted: z.boolean().optional(),
  providerMetadata: providerMetadataSchema.optional(),
  toolMetadata: toolMetadataSchema.optional(),
  dynamic: z.boolean().optional(),
  title: boundedTextSchema(1_024).optional(),
};

const toolInputStartSchema = z
  .object({ type: z.literal('tool-input-start'), ...toolInputCommon })
  .strict();
const toolInputDeltaSchema = z
  .object({
    type: z.literal('tool-input-delta'),
    toolCallId: runtimeIdSchema,
    inputTextDelta: chunkStringSchema(),
  })
  .strict();
const toolInputAvailableSchema = z
  .object({
    type: z.literal('tool-input-available'),
    ...toolInputCommon,
    input: boundedPayloadSchema,
  })
  .strict();
export const toolInputErrorChunkSchema = z
  .object({
    type: z.literal('tool-input-error'),
    ...toolInputCommon,
    input: boundedPayloadSchema,
    errorText: z.literal(SAFE_CHUNK_ERROR_TEXT.toolInput),
  })
  .strict();

const toolOutputCommon = {
  toolCallId: runtimeIdSchema,
  providerExecuted: z.boolean().optional(),
  providerMetadata: providerMetadataSchema.optional(),
  toolMetadata: toolMetadataSchema.optional(),
  dynamic: z.boolean().optional(),
};
const toolOutputAvailableSchema = z
  .object({
    type: z.literal('tool-output-available'),
    ...toolOutputCommon,
    output: boundedPayloadSchema,
    preliminary: z.boolean().optional(),
  })
  .strict();
export const toolOutputErrorChunkSchema = z
  .object({
    type: z.literal('tool-output-error'),
    ...toolOutputCommon,
    errorText: z.literal(SAFE_CHUNK_ERROR_TEXT.toolOutput),
  })
  .strict();
const toolOutputDeniedSchema = z
  .object({ type: z.literal('tool-output-denied'), toolCallId: runtimeIdSchema })
  .strict();

const finishReasonSchema = z.enum([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'other',
]);

const toolApprovalRequestSchema = z
  .object({
    type: z.literal('tool-approval-request'),
    approvalId: runtimeIdSchema,
    toolCallId: runtimeIdSchema,
    isAutomatic: z.boolean().optional(),
    signature: chunkStringSchema(1_024).optional(),
  })
  .strict();
const toolApprovalResponseSchema = z
  .object({
    type: z.literal('tool-approval-response'),
    approvalId: runtimeIdSchema,
    approved: z.boolean(),
    reason: boundedTextSchema(1_024).optional(),
    providerExecuted: z.boolean().optional(),
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const customSchema = z
  .object({
    type: z.literal('custom'),
    kind: z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/u),
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const sourceUrlSchema = z
  .object({
    type: z.literal('source-url'),
    sourceId: runtimeIdSchema,
    url: safeHttpsUrlSchema,
    title: boundedTextSchema(1_024).optional(),
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const sourceDocumentSchema = z
  .object({
    type: z.literal('source-document'),
    sourceId: runtimeIdSchema,
    mediaType: mediaTypeSchema,
    title: boundedTextSchema(1_024),
    filename: boundedTextSchema(1_024).optional(),
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const fileSchema = z
  .object({
    type: z.literal('file'),
    url: safeResourceUrlSchema,
    mediaType: mediaTypeSchema,
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const reasoningFileSchema = z
  .object({
    type: z.literal('reasoning-file'),
    url: safeResourceUrlSchema,
    mediaType: mediaTypeSchema,
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const dataSchema = z
  .object({
    type: z.string().regex(/^data-[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u),
    id: runtimeIdSchema.optional(),
    data: boundedPayloadSchema,
    transient: z.boolean().optional(),
  })
  .strict();

export const modelErrorChunkSchema = z
  .object({
    type: z.literal('error'),
    errorText: z.literal(SAFE_CHUNK_ERROR_TEXT.model),
  })
  .strict();
export type ModelErrorChunk = z.infer<typeof modelErrorChunkSchema>;

export const abortChunkSchema = z
  .object({
    type: z.literal('abort'),
    reason: z.literal(SAFE_CHUNK_ERROR_TEXT.abort).optional(),
  })
  .strict();
export type AbortChunk = z.infer<typeof abortChunkSchema>;

export const uiMessageChunkSchema = withSerializedByteCap(
  z.union([
    z
      .object({
        type: z.literal('start'),
        messageId: runtimeIdSchema.optional(),
        messageMetadata: boundedPayloadSchema.optional(),
      })
      .strict(),
    z.object({ type: z.literal('start-step') }).strict(),
    z.object({ type: z.literal('finish-step') }).strict(),
    textStartSchema,
    textDeltaSchema,
    textEndSchema,
    reasoningStartSchema,
    reasoningDeltaSchema,
    reasoningEndSchema,
    toolInputStartSchema,
    toolInputDeltaSchema,
    toolInputAvailableSchema,
    toolInputErrorChunkSchema,
    toolApprovalRequestSchema,
    toolApprovalResponseSchema,
    toolOutputAvailableSchema,
    toolOutputErrorChunkSchema,
    toolOutputDeniedSchema,
    customSchema,
    sourceUrlSchema,
    sourceDocumentSchema,
    fileSchema,
    reasoningFileSchema,
    dataSchema,
    modelErrorChunkSchema,
    abortChunkSchema,
    z
      .object({
        type: z.literal('finish'),
        finishReason: finishReasonSchema.optional(),
        messageMetadata: boundedPayloadSchema.optional(),
      })
      .strict(),
    z
      .object({ type: z.literal('message-metadata'), messageMetadata: boundedPayloadSchema })
      .strict(),
  ]),
  RUNTIME_LIMITS.chunkBytes,
  'UI message chunk'
);
export type UIMessageChunk = z.infer<typeof uiMessageChunkSchema>;

export type ToolInputErrorChunk = z.infer<typeof toolInputErrorChunkSchema>;
export type ToolOutputErrorChunk = z.infer<typeof toolOutputErrorChunkSchema>;

/** Exact union of error-bearing chunks allowed to cross the W1 UI boundary. */
export const safeChunkErrorSchema = z.union([
  modelErrorChunkSchema,
  toolInputErrorChunkSchema,
  toolOutputErrorChunkSchema,
  abortChunkSchema,
]);

/** Canonical constructors ignore arbitrary causes and validate all caller fields. */
export function createSafeModelErrorChunk(_cause: unknown): ModelErrorChunk {
  return modelErrorChunkSchema.parse({
    type: 'error',
    errorText: SAFE_CHUNK_ERROR_TEXT.model,
  });
}

export function createSafeToolInputErrorChunk(
  fields: Omit<ToolInputErrorChunk, 'type' | 'errorText'>,
  _cause: unknown
): ToolInputErrorChunk {
  return toolInputErrorChunkSchema.parse({
    ...fields,
    type: 'tool-input-error',
    errorText: SAFE_CHUNK_ERROR_TEXT.toolInput,
  });
}

export function createSafeToolOutputErrorChunk(
  fields: Omit<ToolOutputErrorChunk, 'type' | 'errorText'>,
  _cause: unknown
): ToolOutputErrorChunk {
  return toolOutputErrorChunkSchema.parse({
    ...fields,
    type: 'tool-output-error',
    errorText: SAFE_CHUNK_ERROR_TEXT.toolOutput,
  });
}

export function createSafeAbortChunk(_cause: unknown): AbortChunk {
  return abortChunkSchema.parse({ type: 'abort', reason: SAFE_CHUNK_ERROR_TEXT.abort });
}

type LifecyclePart = 'text' | 'reasoning';
type ToolLifecycleState =
  | 'streaming-input'
  | 'input-error'
  | 'awaiting-output'
  | 'preliminary-output'
  | 'final-output';
type ToolApprovalState = {
  readonly toolCallId: string;
  decision: 'pending' | 'approved' | 'denied';
};
type LifecycleState = {
  readonly parts: Map<string, LifecyclePart>;
  readonly completedParts: Set<string>;
  readonly tools: Map<string, ToolLifecycleState>;
  readonly approvals: Map<string, ToolApprovalState>;
  readonly approvalByTool: Map<string, string>;
  stepOpen: boolean;
  terminal: boolean;
};

function addLifecycleIssue(context: z.RefinementCtx, index: number, message: string): void {
  context.addIssue({ code: z.ZodIssueCode.custom, path: [index], message });
}

function validatePartChunk(
  state: LifecycleState,
  context: z.RefinementCtx,
  index: number,
  kind: LifecyclePart,
  phase: 'start' | 'delta' | 'end',
  id: string
): void {
  const active = state.parts.get(id);
  if (phase === 'start') {
    if (active || state.completedParts.has(id)) {
      addLifecycleIssue(context, index, `Duplicate ${kind} start for ${id}`);
      return;
    }
    state.parts.set(id, kind);
    return;
  }
  if (active !== kind) {
    addLifecycleIssue(context, index, `${kind} ${phase} has no matching start for ${id}`);
    return;
  }
  if (phase === 'end') {
    state.parts.delete(id);
    state.completedParts.add(id);
  }
}

function requireOpenStep(
  state: LifecycleState,
  context: z.RefinementCtx,
  index: number,
  kind: string
): boolean {
  if (state.stepOpen) return true;
  addLifecycleIssue(context, index, `${kind} appears outside an open step`);
  return false;
}

function hasUnclosedToolState(state: LifecycleState): boolean {
  for (const toolState of state.tools.values()) {
    if (
      toolState === 'streaming-input' ||
      toolState === 'awaiting-output' ||
      toolState === 'preliminary-output'
    ) {
      return true;
    }
  }
  for (const approval of state.approvals.values()) {
    if (
      approval.decision === 'pending' ||
      state.tools.get(approval.toolCallId) !== 'final-output'
    ) {
      return true;
    }
  }
  return false;
}

function validateChunkLifecycle(
  chunks: readonly UIMessageChunk[],
  context: z.RefinementCtx,
  requireTerminal: boolean
): void {
  if (serializedByteLength(chunks) > RUNTIME_LIMITS.unacknowledgedBytes) {
    addLifecycleIssue(context, 0, 'Chunk sequence exceeds the lifecycle validation byte limit');
    return;
  }
  const state: LifecycleState = {
    parts: new Map(),
    completedParts: new Set(),
    tools: new Map(),
    approvals: new Map(),
    approvalByTool: new Map(),
    stepOpen: false,
    terminal: false,
  };

  chunks.forEach((chunk, index) => {
    if (state.terminal) {
      addLifecycleIssue(context, index, 'Chunk appears after terminal chunk');
      return;
    }
    if (index === 0 && chunk.type !== 'start') {
      addLifecycleIssue(context, index, 'Chunk sequence must begin with start');
    }
    switch (chunk.type) {
      case 'start':
        if (index !== 0) addLifecycleIssue(context, index, 'Duplicate message start');
        break;
      case 'start-step':
        if (state.stepOpen) addLifecycleIssue(context, index, 'Step already open');
        state.stepOpen = true;
        break;
      case 'finish-step':
        if (!state.stepOpen) addLifecycleIssue(context, index, 'No step is open');
        if (state.parts.size > 0) addLifecycleIssue(context, index, 'Step ended with open parts');
        if (hasUnclosedToolState(state)) {
          addLifecycleIssue(context, index, 'Step ended with unclosed tool or approval state');
        }
        state.stepOpen = false;
        break;
      case 'text-start':
        requireOpenStep(state, context, index, 'Text part');
        validatePartChunk(state, context, index, 'text', 'start', chunk.id);
        break;
      case 'text-delta':
        requireOpenStep(state, context, index, 'Text part');
        validatePartChunk(state, context, index, 'text', 'delta', chunk.id);
        break;
      case 'text-end':
        requireOpenStep(state, context, index, 'Text part');
        validatePartChunk(state, context, index, 'text', 'end', chunk.id);
        break;
      case 'reasoning-start':
        requireOpenStep(state, context, index, 'Reasoning part');
        validatePartChunk(state, context, index, 'reasoning', 'start', chunk.id);
        break;
      case 'reasoning-delta':
        requireOpenStep(state, context, index, 'Reasoning part');
        validatePartChunk(state, context, index, 'reasoning', 'delta', chunk.id);
        break;
      case 'reasoning-end':
        requireOpenStep(state, context, index, 'Reasoning part');
        validatePartChunk(state, context, index, 'reasoning', 'end', chunk.id);
        break;
      case 'tool-input-start':
        requireOpenStep(state, context, index, 'Tool input');
        if (state.tools.has(chunk.toolCallId)) {
          addLifecycleIssue(context, index, 'Duplicate tool input start');
        } else {
          state.tools.set(chunk.toolCallId, 'streaming-input');
        }
        break;
      case 'tool-input-delta':
        requireOpenStep(state, context, index, 'Tool input');
        if (state.tools.get(chunk.toolCallId) !== 'streaming-input') {
          addLifecycleIssue(context, index, 'Tool input delta has no matching start');
        }
        break;
      case 'tool-input-available': {
        requireOpenStep(state, context, index, 'Tool input');
        const prior = state.tools.get(chunk.toolCallId);
        if (prior && prior !== 'streaming-input') {
          addLifecycleIssue(context, index, 'Tool input is already closed');
        } else {
          state.tools.set(chunk.toolCallId, 'awaiting-output');
        }
        break;
      }
      case 'tool-input-error': {
        requireOpenStep(state, context, index, 'Tool input');
        const prior = state.tools.get(chunk.toolCallId);
        if (prior && prior !== 'streaming-input') {
          addLifecycleIssue(context, index, 'Tool input is already closed');
        } else {
          state.tools.set(chunk.toolCallId, 'input-error');
        }
        break;
      }
      case 'tool-approval-request':
        requireOpenStep(state, context, index, 'Tool approval');
        if (state.tools.get(chunk.toolCallId) !== 'awaiting-output') {
          addLifecycleIssue(context, index, 'Approval has no available tool input');
        }
        if (state.approvals.has(chunk.approvalId) || state.approvalByTool.has(chunk.toolCallId)) {
          addLifecycleIssue(context, index, 'Duplicate tool approval request');
        } else {
          state.approvals.set(chunk.approvalId, {
            toolCallId: chunk.toolCallId,
            decision: 'pending',
          });
          state.approvalByTool.set(chunk.toolCallId, chunk.approvalId);
        }
        break;
      case 'tool-approval-response': {
        requireOpenStep(state, context, index, 'Tool approval');
        const approval = state.approvals.get(chunk.approvalId);
        if (approval?.decision !== 'pending') {
          addLifecycleIssue(context, index, 'Approval response has no matching request');
        } else {
          approval.decision = chunk.approved ? 'approved' : 'denied';
        }
        break;
      }
      case 'tool-output-available': {
        requireOpenStep(state, context, index, 'Tool output');
        const toolState = state.tools.get(chunk.toolCallId);
        const approvalId = state.approvalByTool.get(chunk.toolCallId);
        const approval = approvalId ? state.approvals.get(approvalId) : undefined;
        if (toolState !== 'awaiting-output' && toolState !== 'preliminary-output') {
          addLifecycleIssue(context, index, 'Tool output has no available tool input');
        } else if (approval?.decision === 'pending') {
          addLifecycleIssue(context, index, 'Tool output appeared before approval response');
        } else if (approval?.decision === 'denied') {
          addLifecycleIssue(context, index, 'Denied tool cannot produce an output');
        } else {
          state.tools.set(
            chunk.toolCallId,
            chunk.preliminary === true ? 'preliminary-output' : 'final-output'
          );
        }
        break;
      }
      case 'tool-output-error': {
        requireOpenStep(state, context, index, 'Tool output');
        const toolState = state.tools.get(chunk.toolCallId);
        const approvalId = state.approvalByTool.get(chunk.toolCallId);
        const approval = approvalId ? state.approvals.get(approvalId) : undefined;
        if (toolState !== 'awaiting-output' && toolState !== 'preliminary-output') {
          addLifecycleIssue(context, index, 'Tool error has no open tool output');
        } else if (approval?.decision === 'pending' || approval?.decision === 'denied') {
          addLifecycleIssue(context, index, 'Tool error contradicts its approval state');
        } else {
          state.tools.set(chunk.toolCallId, 'final-output');
        }
        break;
      }
      case 'tool-output-denied': {
        requireOpenStep(state, context, index, 'Tool output');
        const approvalId = state.approvalByTool.get(chunk.toolCallId);
        const approval = approvalId ? state.approvals.get(approvalId) : undefined;
        if (
          state.tools.get(chunk.toolCallId) !== 'awaiting-output' ||
          approval?.decision !== 'denied'
        ) {
          addLifecycleIssue(context, index, 'Denied output has no matching denied approval');
        } else {
          state.tools.set(chunk.toolCallId, 'final-output');
        }
        break;
      }
      case 'finish':
        if (state.parts.size > 0 || state.stepOpen || hasUnclosedToolState(state)) {
          addLifecycleIssue(
            context,
            index,
            'Terminal chunk has an open part, step, tool, or approval'
          );
        }
        if (chunk.finishReason === 'tool-calls') {
          addLifecycleIssue(
            context,
            index,
            'Intermediate tool-call finish must be normalized away'
          );
        }
        state.terminal = true;
        break;
      case 'abort':
      case 'error':
        // Abort/error explicitly truncate an in-flight part or step.
        state.terminal = true;
        break;
      case 'custom':
      case 'source-url':
      case 'source-document':
      case 'file':
      case 'reasoning-file':
      case 'message-metadata':
        break;
      default:
        if (!chunk.type.startsWith('data-')) {
          addLifecycleIssue(context, index, 'Unsupported chunk lifecycle type');
        }
    }
  });

  if (requireTerminal && !state.terminal) {
    addLifecycleIssue(context, chunks.length - 1, 'Chunk sequence has no terminal chunk');
  }
}

/** Prefix validation supports a live stream that has not terminalized yet. */
export const uiMessageChunkLifecyclePrefixSchema = z
  .array(uiMessageChunkSchema)
  .min(1)
  .max(4_096)
  .superRefine((chunks, context) => {
    validateChunkLifecycle(chunks, context, false);
  });

/** A resumable prefix whose last durable chunk is a typed approval request. */
export const uiMessageChunkApprovalSuspensionSchema =
  uiMessageChunkLifecyclePrefixSchema.superRefine((chunks, context) => {
    if (chunks.at(-1)?.type !== 'tool-approval-request') {
      addLifecycleIssue(
        context,
        Math.max(0, chunks.length - 1),
        'Approval suspension must end with a request'
      );
    }
  });

/** Complete/replayed AI SDK message lifecycle. */
export const uiMessageChunkSequenceSchema = z
  .array(uiMessageChunkSchema)
  .min(1)
  .max(4_096)
  .superRefine((chunks, context) => {
    validateChunkLifecycle(chunks, context, true);
  });
