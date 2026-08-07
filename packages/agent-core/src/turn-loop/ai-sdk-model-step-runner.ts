import { uiMessageChunkSchema } from '@worksmith/protocol';
import {
  type LanguageModel,
  type ModelMessage,
  readUIMessageStream,
  streamText,
  type Tool,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
} from 'ai';

import {
  type RuntimeIdentityContext,
  RuntimeIdentityContextSchema,
} from '../agents/identity-context.js';
import { assistantMessageIdFor } from './assistant-message-id.js';
import { trustedToolLifecycleError } from './in-memory-tool-lifecycle.js';
import {
  dispatchError,
  type ModelDispatchError,
  ModelStreamStallError,
} from './model-dispatch-error.js';
import { sanitizeModelStepResult, sanitizePublicModelValue } from './model-step-sanitizer.js';
import { isModelContentChunk } from './pre-acceptance-rejection.js';
import type {
  ModelStepInput,
  ModelStepResult,
  ModelStepRunner,
  ProviderDescriptor,
} from './types.js';

/** The closed status set the SDK's tool-approval seam understands. */
export type ToolApprovalStatusValue = 'not-applicable' | 'approved' | 'denied' | 'user-approval';

/**
 * A per-call approval query (W3 §D4). The runner threads the runtime `runId`
 * from the step input so a per-run permission gate (the desktop composition's
 * gate runtime) can decide allow/ask/deny for the EXACT tool call the SDK is
 * about to execute — before any execution or effect reservation.
 */
export interface ToolApprovalQuery {
  readonly runId: string;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly input: unknown;
  /** The run's agent, when the runtime identity context carries one. */
  readonly agentId?: string;
}

export type ToolApprovalResolver = (
  query: ToolApprovalQuery
) => ToolApprovalStatusValue | Promise<ToolApprovalStatusValue>;

export interface CreateAiSdkModelStepRunnerOptions {
  /** Reconstructs an ephemeral client; key resolution belongs inside this callback. */
  readonly resolveModel: (input: {
    readonly descriptor: ProviderDescriptor;
    readonly abortSignal: AbortSignal;
  }) => LanguageModel | Promise<LanguageModel>;
  /** Detached subscriber publication. Rejections are observed but never fail the model attempt. */
  readonly publishChunk?: (
    chunk: UIMessageChunk,
    context: {
      readonly runId: string;
      readonly generation: number;
      readonly stepIndex: number;
      readonly attemptId: string;
    }
  ) => void | Promise<void>;
  readonly onPublishError?: (cause: unknown) => void;
  /**
   * Overrides the derived assistant message identity ({@link
   * assistantMessageIdFor}). Composing this away was F-61: it was the ONLY
   * thing that put a `messageId` on the SDK's `start` chunk, production never
   * set it, and every assistant message shipped with an empty id. It stays as
   * an override for scenarios that need a scripted id, and an override that
   * varies per attempt reintroduces the duplicate-on-resume hazard the
   * derivation exists to avoid.
   */
  readonly generateMessageId?: () => string;
  /**
   * Tool-approval seam. The static record form maps tool names to a fixed
   * status (the W1 shape). The function form (W3) is consulted per tool call
   * with the run identity, so a permission gate can return `user-approval`
   * (SDK emits a `tool-approval-request` part → the runner surfaces
   * `SuspensionInfo{kind:'approval'}`), `denied` (SDK synthesizes a typed
   * denied output and the run ADVANCES), or `not-applicable` (execute).
   */
  readonly toolApproval?: Readonly<Record<string, ToolApprovalStatusValue>> | ToolApprovalResolver;
  /**
   * Inactivity watchdog: when the provider stream produces no chunk for this
   * long, the attempt is aborted and surfaced as a ModelDispatchError instead
   * of waiting forever on a dead connection (observed live: a local provider
   * closed mid-stream and the run sat "working" indefinitely).
   *
   * This is a SILENCE window, re-armed on every chunk — it is never a cap on
   * total generation time. A run that keeps producing chunks for ten minutes is
   * never killed by it.
   */
  readonly stallTimeoutMs?: number;
  /**
   * The silence window that applies BEFORE the first chunk of a generation. It
   * covers provider connect, cold local-model load, and — the reason it is
   * separate — a long pre-first-token reasoning phase: a frontier model at high
   * effort can think for minutes and emit nothing, and reasoning summaries are
   * off by default, so there is genuinely no chunk to re-arm on. Once tokens
   * are flowing a much shorter gap is already conclusive evidence of a dead
   * connection, which is why the two windows differ.
   */
  readonly firstChunkTimeoutMs?: number;
}

/** Generous default: any live generation emits chunks far more often. */
export const DEFAULT_STALL_TIMEOUT_MS = 120_000;

/**
 * Pre-first-chunk default. Deliberately much larger than the between-chunk
 * window: nothing has been observed yet, so silence here is expected rather
 * than diagnostic, while a dead socket is still bounded instead of hanging the
 * run forever.
 */
export const DEFAULT_FIRST_CHUNK_TIMEOUT_MS = 300_000;

/** Locked to the protocol's canonical, non-reflective UI error strings. */
export const SAFE_UI_CHUNK_ERROR_TEXT = {
  model: 'The model stream did not complete.',
  toolInput: 'The tool input could not be prepared.',
  toolOutput: 'The tool did not complete.',
  abort: 'The run was stopped.',
} as const;

interface RunLifecycleState {
  started: boolean;
  terminal: boolean;
  approvalPending: boolean;
  /**
   * The durable stream already holds an unclosed `start-step` from the
   * suspended generation (approval resume). The resumed generation CONTINUES
   * that step: its own `start-step` is dropped once, while its `finish-step`
   * must go through to close the durable step before the terminal chunk.
   */
  stepAlreadyOpen: boolean;
}

function totalTokenCount(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (value === null || typeof value !== 'object') return undefined;
  const total = (value as { total?: unknown }).total;
  return typeof total === 'number' ? total : undefined;
}

type IdentityAwareTool = Tool<never, never, RuntimeIdentityContext>;
type IdentityAwareToolSet = Record<string, IdentityAwareTool>;

function attachIdentityContext(tools: ToolSet, abortSignal: AbortSignal): IdentityAwareToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      const execute = (definition as { readonly execute?: unknown }).execute;
      return [
        name,
        {
          ...definition,
          contextSchema: RuntimeIdentityContextSchema,
          ...(typeof execute === 'function'
            ? {
                async execute(toolInput: unknown, toolOptions: unknown) {
                  if (abortSignal.aborted) {
                    throw abortSignal.reason ?? new Error('model attempt aborted');
                  }
                  return execute(toolInput, toolOptions);
                },
              }
            : {}),
        },
      ];
    })
  ) as IdentityAwareToolSet;
}

function persistBeforeCollection(
  stream: ReadableStream<UIMessageChunk>,
  input: ModelStepInput,
  options: CreateAiSdkModelStepRunnerOptions,
  lifecycle: RunLifecycleState,
  abortController: AbortController,
  onDurableFailure: (cause: unknown) => void,
  resetApprovalPrefix: readonly UIMessageChunk[],
  onChunkActivity?: (rawChunk: UIMessageChunk) => void
): ReadableStream<UIMessageChunk> {
  let resetApprovalPrefixPersisted = false;
  const openPublicToolInputs = new Set<string>();
  const persistPrepared = async (chunk: UIMessageChunk): Promise<UIMessageChunk | null> => {
    const normalized = normalizeRunLifecycleChunk(chunk, lifecycle);
    if (!normalized) return null;
    try {
      await input.persistChunk?.(normalized);
    } catch (cause) {
      const failure = new DurableChunkPersistenceError(cause);
      onDurableFailure(failure);
      abortController.abort(failure);
      throw failure;
    }
    publishDetached(normalized, input, options);
    return normalized;
  };
  const persist = async (chunk: UIMessageChunk): Promise<UIMessageChunk | null> => {
    // Raw provider deltas are private collector input. Replaying empty deltas
    // happens to satisfy the structural lifecycle schema but does not provide a
    // reconstructable JSON argument to every UI replay path. Suppress them and,
    // once validation has produced tool-input-available, publish one complete
    // JSON delta synthesized from that already-redacted public input.
    if (chunk.type === 'tool-input-delta') return null;
    const projected = sanitizePublicChunk(chunk);
    if (projected.type === 'tool-input-start') {
      const persisted = await persistPrepared(projected);
      if (persisted) openPublicToolInputs.add(projected.toolCallId);
      return persisted;
    }
    if (projected.type === 'tool-input-available') {
      if (!openPublicToolInputs.has(projected.toolCallId)) {
        await persistPrepared({
          type: 'tool-input-start',
          toolCallId: projected.toolCallId,
          toolName: projected.toolName,
        });
      }
      await persistPrepared({
        type: 'tool-input-delta',
        toolCallId: projected.toolCallId,
        inputTextDelta: JSON.stringify(projected.input),
      });
      const persisted = await persistPrepared(projected);
      openPublicToolInputs.delete(projected.toolCallId);
      return persisted;
    }
    const persisted = await persistPrepared(projected);
    if (projected.type === 'tool-input-error') openPublicToolInputs.delete(projected.toolCallId);
    return persisted;
  };
  return stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      async transform(rawChunk, controller) {
        onChunkActivity?.(rawChunk);
        const normalized = await persist(rawChunk);
        if (
          normalized?.type === 'start' &&
          !resetApprovalPrefixPersisted &&
          resetApprovalPrefix.length > 0
        ) {
          // The SDK collector continues a seeded assistant message and emits
          // only the resumed call's output. A reset durable generation has no
          // such seed, so replay the already-resolved call state privately to
          // the durable/public chunk stream before that output arrives.
          resetApprovalPrefixPersisted = true;
          for (const prefixChunk of resetApprovalPrefix) await persist(prefixChunk);
          // The SDK may emit its generation-local start-step after the resumed
          // tool output. The synthetic prefix already opened the durable step,
          // so suppress that one later duplicate without suppressing finish-step.
          lifecycle.stepAlreadyOpen = true;
        }
        // The collector needs the SDK's complete per-step lifecycle. It only
        // sees a chunk after its durable run-level representation succeeds.
        // The SDK collector is an internal replay surface, not a renderer
        // projection. It must receive the original tool-input deltas so it can
        // assemble a valid suspended UI message. Only error prose is replaced
        // here; persistence/publication above receives the stricter sanitizer.
        controller.enqueue(sanitizeCollectorChunkError(rawChunk));
      },
    }),
    // A watchdog or durable-write abort must cancel the pipe itself, not only
    // the provider request. Some dead adapters ignore request abort while a
    // read is pending; cancelling the pipe releases that reader deterministically.
    { signal: abortController.signal }
  );
}

/**
 * AI SDK emits a complete message lifecycle for every provider generation.
 * W1 persists one lifecycle for the whole run: later generation starts and
 * non-terminal tool-call finishes are removed, while step boundaries remain.
 * A durability reset changes `generation` and therefore starts a fresh state.
 */
function normalizeRunLifecycleChunk(
  chunk: UIMessageChunk,
  state: RunLifecycleState
): UIMessageChunk | null {
  if (chunk.type === 'start') {
    if (state.started) return null;
    state.started = true;
    return chunk;
  }
  if (chunk.type === 'start-step') {
    if (state.approvalPending) return null;
    if (state.stepAlreadyOpen) {
      // The resumed generation continues the durable open step exactly once.
      state.stepAlreadyOpen = false;
      return null;
    }
    return chunk;
  }
  if (chunk.type === 'tool-approval-request') state.approvalPending = true;
  if (chunk.type === 'tool-approval-response') state.approvalPending = false;
  if (chunk.type === 'finish-step' && state.approvalPending) return null;
  if (chunk.type === 'finish' && chunk.finishReason === 'tool-calls') return null;
  if (chunk.type === 'finish' || chunk.type === 'error' || chunk.type === 'abort') {
    state.terminal = true;
  }
  return chunk;
}

class DurableChunkPersistenceError extends Error {
  override readonly cause: unknown;

  constructor(cause: unknown) {
    super('durable UI chunk persistence failed');
    this.name = 'DurableChunkPersistenceError';
    this.cause = cause;
  }
}

function sanitizePublicChunk(chunk: UIMessageChunk): UIMessageChunk {
  const safeChunk = sanitizePublicModelValue(chunk) as UIMessageChunk;
  switch (safeChunk.type) {
    case 'error':
      return { ...safeChunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.model };
    case 'tool-input-error':
      return { ...safeChunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolInput };
    case 'tool-output-error':
      return { ...safeChunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolOutput };
    case 'abort':
      return { ...safeChunk, reason: SAFE_UI_CHUNK_ERROR_TEXT.abort };
    default:
      return safeChunk;
  }
}

function sanitizeCollectorChunkError(chunk: UIMessageChunk): UIMessageChunk {
  switch (chunk.type) {
    case 'error':
      return { ...chunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.model };
    case 'tool-input-error':
      return { ...chunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolInput };
    case 'tool-output-error':
      return { ...chunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolOutput };
    case 'abort':
      return { ...chunk, reason: SAFE_UI_CHUNK_ERROR_TEXT.abort };
    default:
      return chunk;
  }
}

function publishDetached(
  chunk: UIMessageChunk,
  input: ModelStepInput,
  options: CreateAiSdkModelStepRunnerOptions
): void {
  if (!options.publishChunk) return;
  try {
    const publication = options.publishChunk(chunk, {
      runId: input.runId,
      generation: input.generation,
      stepIndex: input.stepIndex,
      attemptId: input.attemptId,
    });
    void Promise.resolve(publication).catch((cause: unknown) => {
      try {
        options.onPublishError?.(cause);
      } catch {
        // Subscriber/error-observer failures are deliberately detached.
      }
    });
  } catch (cause) {
    try {
      options.onPublishError?.(cause);
    } catch {
      // Subscriber/error-observer failures are deliberately detached.
    }
  }
}

export function createAiSdkModelStepRunner(
  options: CreateAiSdkModelStepRunnerOptions
): ModelStepRunner {
  const lifecycleByGeneration = new Map<string, RunLifecycleState>();
  return {
    async runModelStep(input): Promise<ModelStepResult> {
      const attemptAbortController = new AbortController();
      const dispatchSignal = AbortSignal.any([input.abortSignal, attemptAbortController.signal]);
      // Provider clients and key material are reconstructed only at dispatch.
      let model: LanguageModel;
      try {
        model = await options.resolveModel({
          descriptor: input.provider,
          abortSignal: dispatchSignal,
        });
      } catch (cause) {
        throw dispatchError(cause, 'pre_acceptance');
      }
      const tools = attachIdentityContext(input.tools, dispatchSignal);
      let resetApprovalPrefix: readonly UIMessageChunk[] = [];
      if (input.resumeUiMessage && input.resumeStreamMode === 'reset') {
        try {
          resetApprovalPrefix = approvalResetLifecyclePrefix(input);
        } catch (cause) {
          throw dispatchError(cause, 'pre_acceptance');
        }
      }
      // Derived before dispatch so the whole generation — durable chunk, public
      // chunk, collected message — agrees on one identity (F-61).
      const derivedMessageId = await assistantMessageIdFor({
        runId: input.runId,
        stepIndex: input.stepIndex,
        ...(input.resumeUiMessage ? { resumeUiMessage: input.resumeUiMessage } : {}),
      });
      let trustedLifecycleFailure: Error | null = null;
      const toolApproval = buildToolApprovalOption(options.toolApproval, input);
      const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
      const firstChunkTimeoutMs = options.firstChunkTimeoutMs ?? DEFAULT_FIRST_CHUNK_TIMEOUT_MS;
      let stallFailure: ModelDispatchError | null = null;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      let rejectOnStall: ((failure: ModelDispatchError) => void) | null = null;
      let activeToolExecutions = 0;
      let sawChunk = false;
      const stalled = new Promise<never>((_, reject) => {
        rejectOnStall = (failure) => reject(failure);
      });
      const armStallTimer = () => {
        if (stallFailure !== null || activeToolExecutions > 0) return;
        if (stallTimer !== null) clearTimeout(stallTimer);
        // Every arm re-reads the window. `sawChunk` is a one-way latch set by
        // the first chunk of real model output, so the long allowance covers
        // the pre-first-token phase and can never extend a mid-stream gap.
        const windowMs = sawChunk ? stallTimeoutMs : firstChunkTimeoutMs;
        stallTimer = setTimeout(() => {
          stallTimer = null;
          const failure = new ModelStreamStallError(windowMs);
          stallFailure = failure;
          attemptAbortController.abort(failure);
          rejectOnStall?.(failure);
        }, windowMs);
      };
      const pauseStallTimerForTool = () => {
        activeToolExecutions += 1;
        if (stallTimer !== null) clearTimeout(stallTimer);
        stallTimer = null;
      };
      const resumeStallTimerAfterTool = () => {
        activeToolExecutions = Math.max(0, activeToolExecutions - 1);
        if (activeToolExecutions === 0) armStallTimer();
      };
      const result = streamText<IdentityAwareToolSet, RuntimeIdentityContext>({
        model,
        instructions: input.instructions,
        messages: [...input.messages] as ModelMessage[],
        tools,
        activeTools: [...input.activeTools],
        ...(toolApproval ? { toolApproval } : {}),
        toolsContext: Object.fromEntries(
          Object.keys(tools).map((toolName) => [
            toolName,
            RuntimeIdentityContextSchema.parse(input.toolsContext[toolName]),
          ])
        ),
        maxOutputTokens: input.maxOutputTokens,
        // Provider retries must be visible as separate durable attempts.
        maxRetries: 0,
        runtimeContext: input.runtimeContext,
        abortSignal: dispatchSignal,
        onToolExecutionStart: pauseStallTimerForTool,
        onToolExecutionEnd: ({ toolOutput }) => {
          resumeStallTimerAfterTool();
          if (toolOutput.type !== 'tool-error') return;
          trustedLifecycleFailure = trustedToolLifecycleError(toolOutput.error);
        },
        onError: () => {},
      });

      let responseMessage: UIMessage | undefined;
      let streamError: unknown;
      let durableFailure: unknown;
      const rawUiStream = result.toUIMessageStream({
        // Without this the SDK omits `messageId` from its `start` chunk and the
        // collector keeps the empty id it seeds with (F-61).
        generateMessageId: options.generateMessageId ?? (() => derivedMessageId),
        onError: (error) => {
          streamError = error;
          return SAFE_UI_CHUNK_ERROR_TEXT.model;
        },
      });
      const lifecycleKey = `${input.runId}:${input.generation}`;
      const lifecycle = lifecycleByGeneration.get(lifecycleKey) ?? {
        started: false,
        terminal: false,
        approvalPending: false,
        stepAlreadyOpen: false,
      };
      if (input.resumeUiMessage && input.resumeStreamMode !== 'reset') {
        // An approval resume dispatches against a durable stream that already
        // holds the run's `start`, an unclosed `start-step`, and the resolved
        // approval response (appended by the resolution transaction, never
        // through this runner). Seed the normalization state with that durable
        // truth — for BOTH a same-process resume (whose in-memory state still
        // says the approval is pending) and a restarted process (whose fresh
        // state would otherwise re-emit `start` into the run's stream).
        lifecycle.started = true;
        lifecycle.approvalPending = false;
        lifecycle.stepAlreadyOpen = true;
      }
      lifecycleByGeneration.set(lifecycleKey, lifecycle);
      // Stall watchdog: armed across provider-facing stream consumption
      // (the pre-first-chunk connect/load/think phase gets its own, longer
      // window), re-armed on every chunk, and paused while one or more SDK
      // tools are executing. It measures SILENCE only — a generation that keeps
      // emitting chunks runs as long as it needs to.
      // A fire aborts the attempt AND rejects the race below — abort alone is
      // not enough, because a dead provider stream's pending read never
      // resolves and abort propagation cannot be assumed for every adapter.
      // (Observed live: a local provider connection died mid-stream and the
      // run sat "working" indefinitely.)
      const collectStream = persistBeforeCollection(
        rawUiStream,
        input,
        options,
        lifecycle,
        attemptAbortController,
        (cause) => {
          durableFailure = cause;
        },
        resetApprovalPrefix,
        (rawChunk) => {
          if (stallFailure !== null) return;
          // Only MODEL OUTPUT ends the pre-first-chunk phase. Stream scaffolding
          // does not: the SDK enqueues `{type:'start'}` in the UI stream's own
          // `start()`, before the provider request even resolves, so treating
          // any chunk as "tokens are flowing" discarded the entire pre-first-
          // token allowance at t≈0 and ran a minutes-long thinking phase on the
          // between-chunk window (STREAMING-FEEL §7).
          if (isModelContentChunk(rawChunk)) sawChunk = true;
          armStallTimer();
        }
      );
      const consume = async () => {
        for await (const message of readUIMessageStream({
          stream: collectStream,
          terminateOnError: true,
          // An approved-resume dispatch CONTINUES the suspended assistant
          // message: its tool part exists only in that prior state, and the
          // stream's tool-output chunk fails with "No tool invocation found"
          // against a fresh message. Cloned because the checkpoint snapshot is
          // immutable and the stream reader mutates its seed in place.
          ...(input.resumeUiMessage
            ? { message: structuredClone(input.resumeUiMessage) as UIMessage }
            : {}),
        })) {
          responseMessage = message;
        }
      };
      armStallTimer();
      try {
        const consumption = consume();
        // A stall abandons the pending read; its eventual settlement must not
        // surface as an unhandled rejection.
        consumption.catch(() => {});
        await Promise.race([consumption, stalled]);
      } catch (cause) {
        lifecycleByGeneration.delete(lifecycleKey);
        if (durableFailure) throw dispatchError(durableFailure, 'partial');
        if (stallFailure) throw stallFailure;
        const trusted = trustedToolLifecycleError(streamError ?? cause);
        if (trusted) throw trusted;
        throw dispatchError(streamError ?? cause, 'unknown');
      } finally {
        if (stallTimer !== null) clearTimeout(stallTimer);
      }

      const [steps, responseMessages] = await Promise.all([result.steps, result.responseMessages]);
      if (steps.length !== 1 || !steps[0]) {
        lifecycleByGeneration.delete(lifecycleKey);
        throw new Error(
          `ModelStepRunner expected exactly one generation, received ${steps.length}`
        );
      }
      const step = steps[0];
      const lifecycleFailure = trustedLifecycleFailure as Error | null;
      if (lifecycleFailure) {
        lifecycleByGeneration.delete(lifecycleKey);
        throw lifecycleFailure;
      }
      if (lifecycle.terminal) lifecycleByGeneration.delete(lifecycleKey);
      const approvalSuspension = approvalSuspensionFromSdkStep(step.content);
      return sanitizeModelStepResult({
        uiMessages: responseMessage ? [responseMessage] : [],
        ...(responseMessage ? { privateUiMessage: responseMessage } : {}),
        responseMessages: responseMessages as ModelMessage[],
        step: {
          callId: step.callId,
          stepNumber: step.stepNumber,
          model: step.model,
          content: step.content,
          text: step.text,
          reasoning: step.reasoning,
          reasoningText: step.reasoningText,
          files: step.files,
          sources: step.sources,
          toolCalls: step.toolCalls,
          staticToolCalls: step.staticToolCalls,
          dynamicToolCalls: step.dynamicToolCalls,
          toolResults: step.toolResults,
          staticToolResults: step.staticToolResults,
          dynamicToolResults: step.dynamicToolResults,
          finishReason: step.finishReason,
          rawFinishReason: step.rawFinishReason,
          usage: step.usage,
          performance: step.performance,
          warnings: step.warnings,
          response: step.response,
          providerMetadata: step.providerMetadata,
        },
        finishReason: step.finishReason,
        ...(approvalSuspension ? { suspension: approvalSuspension } : {}),
        usage: {
          inputTokens: totalTokenCount(step.usage.inputTokens),
          outputTokens: totalTokenCount(step.usage.outputTokens),
        },
      });
    },
  };
}

/**
 * Rebuild the approval/tool prefix a reset stream generation needs before the
 * SDK's resumed tool-output chunk. The collector receives none of these chunks:
 * it already has the suspended UIMessage seed. They exist only to make the new
 * durable/public generation self-contained after a provider retry reset.
 */
function approvalResetLifecyclePrefix(input: ModelStepInput): readonly UIMessageChunk[] {
  const response = [...input.messages]
    .reverse()
    .flatMap((message) =>
      message.role === 'tool' && Array.isArray(message.content) ? message.content : []
    )
    .find(
      (
        part
      ): part is {
        readonly type: 'tool-approval-response';
        readonly approvalId: string;
        readonly approved: boolean;
        readonly reason?: string;
      } =>
        typeof part === 'object' &&
        part !== null &&
        part.type === 'tool-approval-response' &&
        typeof part.approvalId === 'string' &&
        typeof part.approved === 'boolean'
    );
  if (!response) throw new TypeError('Approval resume response is missing');

  const toolPart = input.resumeUiMessage?.parts.find((part) => {
    if (typeof part !== 'object' || part === null) return false;
    const record = part as Record<string, unknown>;
    const approval = record.approval;
    return (
      typeof record.toolCallId === 'string' &&
      typeof approval === 'object' &&
      approval !== null &&
      (approval as { readonly id?: unknown }).id === response.approvalId &&
      Object.hasOwn(record, 'input')
    );
  }) as Record<string, unknown> | undefined;
  if (!toolPart) throw new TypeError('Approval resume tool state is missing');
  const type = toolPart.type;
  const toolName =
    type === 'dynamic-tool'
      ? toolPart.toolName
      : typeof type === 'string' && type.startsWith('tool-')
        ? type.slice('tool-'.length)
        : undefined;
  if (typeof toolName !== 'string' || toolName.length === 0) {
    throw new TypeError('Approval resume tool name is missing');
  }
  const toolCallId = toolPart.toolCallId;
  if (typeof toolCallId !== 'string') throw new TypeError('Approval resume call ID is missing');

  return [
    uiMessageChunkSchema.parse({ type: 'start-step' }),
    uiMessageChunkSchema.parse({
      type: 'tool-input-start',
      toolCallId,
      toolName,
    }),
    uiMessageChunkSchema.parse({
      type: 'tool-input-available',
      toolCallId,
      toolName,
      input: toolPart.input,
    }),
    uiMessageChunkSchema.parse({
      type: 'tool-approval-request',
      approvalId: response.approvalId,
      toolCallId,
    }),
    uiMessageChunkSchema.parse({
      type: 'tool-approval-response',
      approvalId: response.approvalId,
      approved: response.approved,
      ...(response.reason === undefined ? {} : { reason: response.reason }),
    }),
  ];
}

/**
 * Adapt the runner's approval option onto the SDK's `toolApproval` parameter.
 * The record form passes through unchanged; the resolver form closes over the
 * step's run identity and is invoked by the SDK once per tool call (and again
 * at approved-resume revalidation, where only an explicit `denied` overrides
 * the user's answer).
 */
function buildToolApprovalOption(
  option: CreateAiSdkModelStepRunnerOptions['toolApproval'],
  input: ModelStepInput
):
  | Readonly<Record<string, ToolApprovalStatusValue>>
  | ((query: {
      toolCall: { toolName: string; toolCallId: string; input: unknown };
    }) => Promise<ToolApprovalStatusValue>)
  | undefined {
  if (option === undefined) return undefined;
  if (typeof option !== 'function') return option;
  const agentId = agentIdFromRuntimeContext(input.runtimeContext);
  return async ({ toolCall }) =>
    option({
      runId: input.runId,
      toolName: toolCall.toolName,
      toolCallId: toolCall.toolCallId,
      input: toolCall.input,
      ...(agentId === undefined ? {} : { agentId }),
    });
}

function agentIdFromRuntimeContext(runtimeContext: unknown): string | undefined {
  if (runtimeContext === null || typeof runtimeContext !== 'object') return undefined;
  const agentId = (runtimeContext as { readonly agentId?: unknown }).agentId;
  return typeof agentId === 'string' && agentId.length > 0 ? agentId : undefined;
}

function approvalSuspensionFromSdkStep(
  content: readonly unknown[]
): ModelStepResult['suspension'] | undefined {
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue;
    const record = part as Record<string, unknown>;
    if (record.type !== 'tool-approval-request') continue;
    // Automatic requests are the SDK's bookkeeping for `approved`/`denied`
    // statuses that already resolved inside this step — the run must ADVANCE,
    // never suspend, on those (a denied ruleset verdict is a typed denied tool
    // output, not a question for the user).
    if (record.isAutomatic === true) continue;
    if (typeof record.approvalId !== 'string') continue;
    const toolCall = record.toolCall;
    if (toolCall === null || typeof toolCall !== 'object') continue;
    const call = toolCall as Record<string, unknown>;
    if (typeof call.toolName !== 'string' || typeof call.toolCallId !== 'string') continue;
    return {
      kind: 'approval',
      approvalId: record.approvalId,
      toolName: call.toolName,
      toolCallId: call.toolCallId,
    };
  }
  return undefined;
}
