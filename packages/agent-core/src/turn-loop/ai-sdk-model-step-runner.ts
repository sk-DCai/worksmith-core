import {
  type LanguageModel,
  type LanguageModelMiddleware,
  type ModelMessage,
  readUIMessageStream,
  streamText,
  type Tool,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
  wrapLanguageModel,
} from 'ai';

import {
  type RuntimeIdentityContext,
  RuntimeIdentityContextSchema,
} from '../agents/identity-context.js';
import {
  approvalResetLifecyclePrefix,
  approvalSuspensionFromSdkStep,
  mergeTrailingToolMessages,
  nextUnansweredApproval,
} from './approval-resume-chunks.js';
import { assistantMessageIdFor, postResumeAssistantMessageId } from './assistant-message-id.js';
import {
  type AttemptSpendCheckpointPort,
  openAttemptReservation,
  settlementForFailure,
  settlementForResult,
} from './attempt-spend-checkpoint.js';
import { trustedToolLifecycleError } from './in-memory-tool-lifecycle.js';
import { createMessageBreakChunkTransform } from './message-break-stream.js';
import {
  dispatchError,
  type ModelDispatchError,
  ModelStreamStallError,
} from './model-dispatch-error.js';
import { sanitizeModelStepResult, sanitizePublicModelValue } from './model-step-sanitizer.js';
import { isModelContentChunk } from './pre-acceptance-rejection.js';
import {
  createRateLimitObservationMiddleware,
  type RateLimitObservation,
} from './rate-limit-observation.js';
import {
  initialRunLifecycleState,
  normalizeRunLifecycleChunk,
  postResumeMessageOpening,
  type RunLifecycleState,
} from './run-lifecycle-normalizer.js';
import {
  modelStepCount,
  settleReplayedToolSteps,
  toolFailureLimitReached,
} from './tool-step-outcome.js';
import { liveToolStepHasFailure } from './turn-checkpoint.js';
import { liveStepYieldsTurnToUser, resumeYieldsTurnToUser } from './turn-yield.js';
import type {
  ModelStepInput,
  ModelStepResult,
  ModelStepRunner,
  ProviderDescriptor,
} from './types.js';
import { vendorChunkFromMirror } from './vendor-chunk.js';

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
    readonly attempt: {
      readonly runId: string;
      readonly attemptId: string;
      readonly stepIndex: number;
    };
    /** The conversation the step belongs to, when the run has one. */
    readonly conversationId?: string;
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
  /**
   * The attempt-boundary spend checkpoint. Reserved before the credential lease
   * and settled once, on every exit path, by {@link openAttemptReservation}.
   * Omitted (tests, ledger-less compositions) means no spend control, never a
   * blocked dispatch.
   */
  readonly spendCheckpoint?: AttemptSpendCheckpointPort;
  /**
   * Observes the rate-limit headers of each provider response. Called for
   * failed dispatches too — a 429's headers are the ones that matter. The
   * observation is also attached to the returned step snapshot, which is what
   * carries it into the durable attempt row.
   */
  readonly onRateLimitObservation?: (
    observation: RateLimitObservation,
    context: { readonly runId: string; readonly attemptId: string }
  ) => void;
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

/** What a RESET generation replays before the SDK's resumed output, and what it owes after it. */
interface ApprovalResumeReplay {
  /** The suspended message's tool/approval state, rebuilt for a stream that was reset. */
  readonly resetPrefix: readonly UIMessageChunk[];
  /**
   * D-63's post-resume message opening, armed once the prefix has landed, or
   * `null` outside an approval resume — an EMPTY opening would read as "armed"
   * to the normalizer and silently swallow the next step's message start.
   */
  readonly postResumeOpening: readonly UIMessageChunk[] | null;
}

function persistBeforeCollection(
  stream: ReadableStream<UIMessageChunk>,
  input: ModelStepInput,
  options: CreateAiSdkModelStepRunnerOptions,
  lifecycle: RunLifecycleState,
  abortController: AbortController,
  onDurableFailure: (cause: unknown) => void,
  approvalResume: ApprovalResumeReplay,
  onChunkActivity?: (rawChunk: UIMessageChunk) => void
): {
  readonly stream: ReadableStream<UIMessageChunk>;
  /**
   * The same durable/public write path the stream's chunks take, for a chunk
   * the runner owes the run AFTER the SDK stream has closed (the yield seal in
   * `dispatchModelStep`). Same normalization, same publication, same failure.
   */
  readonly persist: (chunk: UIMessageChunk) => Promise<UIMessageChunk | null>;
} {
  let resetApprovalPrefixPersisted = false;
  const resetApprovalPrefix = approvalResume.resetPrefix;
  const openPublicToolInputs = new Set<string>();
  // A tool call the SDK could not validate is reported TWICE: an invalid
  // `tool-call` part that reaches the UI stream as `tool-input-error`, and a
  // `tool-error` part for the SAME call that reaches it as `tool-output-error`.
  // The protocol lifecycle CLOSES the tool on the input error
  // (`ui-message-lifecycle.ts`, `tool-input-error` → `removeTool`) and then
  // refuses the output error, because no tool is awaiting output any more
  // ("Tool output has no available tool input"). That refusal aborted the whole
  // attempt as a durable write failure and parked the run `outcome_unknown` —
  // for a bad argument the SDK had already handed back to the model. The second
  // chunk carries nothing the first has not recorded, so the durable and public
  // streams drop it; the SDK collector below still receives the raw chunk, so
  // the checkpoint's UI message keeps its `output-error` part.
  const toolInputErrored = new Set<string>();
  // A refusal the ruleset decided INSIDE this step gets its approval request and
  // its `approved:false` response from the SDK — and no output chunk at all, so
  // the tool part never closes: the step cannot finish, the terminal checkpoint
  // fails `uiMessageChunkSequenceSchema`, and the user is shown no refusal (the
  // second half of F-62). The SDK only emits `tool-output-denied` for a refusal
  // it collects from HISTORY on a resume. Synthesize the missing closure from
  // the same fact the model message already records as `execution-denied`.
  const approvalToolCallIds = new Map<string, string>();
  const deniedAwaitingOutput = new Set<string>();
  // D-63: one raw chunk can normalize into SEVERAL — the post-resume message's
  // opening flushes immediately before the chunk that triggered it — so the
  // whole group is written in order and the LAST one is what the caller reasons
  // about (the chunk it handed in, when it survived normalization at all).
  //
  // F2: after normalization, `<next-message>` lines in the step's text become
  // real message boundaries (`message-break-stream.ts`). Only the durable and
  // public streams split — the collector below keeps the raw generation, and
  // the turn loop applies the matching collected-side split at finalization.
  const messageBreaks = createMessageBreakChunkTransform();
  const persistPrepared = async (chunk: UIMessageChunk): Promise<UIMessageChunk | null> => {
    let last: UIMessageChunk | null = null;
    for (const normalized of normalizeRunLifecycleChunk(chunk, lifecycle)) {
      for (const emitted of messageBreaks(normalized)) {
        try {
          await input.persistChunk?.(emitted);
        } catch (cause) {
          const failure = new DurableChunkPersistenceError(cause);
          onDurableFailure(failure);
          abortController.abort(failure);
          throw failure;
        }
        publishDetached(emitted, input, options);
        last = emitted;
      }
    }
    return last;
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
    if (projected.type === 'tool-output-error' && toolInputErrored.has(projected.toolCallId)) {
      toolInputErrored.delete(projected.toolCallId);
      return null;
    }
    const persisted = await persistPrepared(projected);
    if (projected.type === 'tool-input-error') {
      openPublicToolInputs.delete(projected.toolCallId);
      toolInputErrored.add(projected.toolCallId);
    }
    return persisted;
  };
  const piped = stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      async transform(rawChunk, controller) {
        onChunkActivity?.(rawChunk);
        if (rawChunk.type === 'tool-approval-request') {
          approvalToolCallIds.set(rawChunk.approvalId, rawChunk.toolCallId);
        }
        if (
          rawChunk.type === 'tool-output-available' ||
          rawChunk.type === 'tool-output-error' ||
          rawChunk.type === 'tool-output-denied'
        ) {
          deniedAwaitingOutput.delete(rawChunk.toolCallId);
        }
        if (rawChunk.type === 'finish-step' && deniedAwaitingOutput.size > 0) {
          for (const toolCallId of deniedAwaitingOutput) {
            const closure: UIMessageChunk = { type: 'tool-output-denied', toolCallId };
            // The collector needs it too, or the checkpoint's UI message would
            // keep a part the durable stream has already closed.
            if (await persist(closure)) controller.enqueue(closure);
          }
          deniedAwaitingOutput.clear();
        }
        const normalized = await persist(rawChunk);
        if (rawChunk.type === 'tool-approval-response' && !rawChunk.approved) {
          const toolCallId = approvalToolCallIds.get(rawChunk.approvalId);
          if (toolCallId !== undefined && !lifecycle.deniedClosed.has(toolCallId)) {
            deniedAwaitingOutput.add(toolCallId);
          }
        }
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
          // D-63, armed HERE rather than at generation setup: the prefix above
          // rebuilds the SUSPENDED message's own tool part, and arming earlier
          // would have made that replay open the post-resume message.
          lifecycle.pendingMessageOpening = approvalResume.postResumeOpening;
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
  return { stream: piped, persist };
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
      // F-62: one model step can raise SEVERAL approvals, and the run can only
      // ask ONE question at a time. A resume that still has an unanswered
      // sibling must ASK IT — never dispatch, because the provider prompt would
      // then carry a tool call with neither a result nor an approval response
      // (the SDK refuses it with MissingToolResults, the attempt is recorded
      // interrupted, and the run settles outcome_unknown with the already
      // approved sibling's effect executed and reported to nobody).
      const deferred = nextUnansweredApproval(input.messages);
      if (deferred) {
        return {
          uiMessages: [],
          responseMessages: [],
          step: {},
          finishReason: 'tool-calls',
          suspension: deferred,
          usage: {},
        };
      }
      // Approval replay is committed before a further generation: the
      // approved call still replays through the SDK below, but the provider
      // generation on top of it is SUPPRESSED (see dispatchModelStep). No
      // provider is contacted, so — like the deferred-approval return above —
      // it takes no spend reservation: a bracket around it would settle the
      // reserved estimate against a request that never left the process.
      const suppressGeneration = input.resumeUiMessage !== undefined;
      if (suppressGeneration) {
        return dispatchModelStep(options, input, lifecycleByGeneration, () => {}, {
          suppressGeneration,
        });
      }
      // The spend checkpoint brackets the DISPATCH and nothing else, so one
      // dispatch is one liability row on every exit path — including the
      // throwing ones. The deferred-approval return above never reaches it,
      // because a question for the user is not a provider call.
      const agentId = agentIdFromRuntimeContext(input.runtimeContext);
      const reservation = await openAttemptReservation(options.spendCheckpoint, {
        attemptId: input.attemptId,
        runId: input.runId,
        providerId: input.provider.providerId,
        modelId: input.provider.modelId,
        ...(agentId === undefined ? {} : { agentId }),
      });
      // Whether the provider streamed anything the model actually generated.
      // It decides whether a failure is a whole-request refusal (release the
      // reservation) or a mid-stream interrupt (keep it, counted as unknown).
      let modelContentStreamed = false;
      try {
        const result = await dispatchModelStep(options, input, lifecycleByGeneration, () => {
          modelContentStreamed = true;
        });
        await reservation.settle(settlementForResult(result));
        return result;
      } catch (cause) {
        await reservation.settle(settlementForFailure(cause, modelContentStreamed));
        throw cause;
      }
    },
  };
}

/**
 * One provider generation, from credential lease to collected step.
 *
 * Split out of {@link createAiSdkModelStepRunner} so the spend reservation can
 * BRACKET it: every exit from this function, normal or thrown, is a settlement
 * in the caller. Nothing in here knows the ledger exists.
 */
async function dispatchModelStep(
  options: CreateAiSdkModelStepRunnerOptions,
  input: ModelStepInput,
  lifecycleByGeneration: Map<string, RunLifecycleState>,
  onModelContent: () => void,
  dispatchOptions: { readonly suppressGeneration?: boolean } = {}
): Promise<ModelStepResult> {
  const attemptAbortController = new AbortController();
  const dispatchSignal = AbortSignal.any([input.abortSignal, attemptAbortController.signal]);
  // Provider clients and key material are reconstructed only at dispatch.
  let model: LanguageModel;
  try {
    dispatchSignal.throwIfAborted();
    model = await options.resolveModel({
      descriptor: input.provider,
      abortSignal: dispatchSignal,
      attempt: { runId: input.runId, attemptId: input.attemptId, stepIndex: input.stepIndex },
      ...(input.runtimeContext.conversationId === undefined
        ? {}
        : { conversationId: input.runtimeContext.conversationId }),
    });
    dispatchSignal.throwIfAborted();
  } catch (cause) {
    throw dispatchError(cause, 'pre_acceptance');
  }
  // OBSERVE BELOW, DECIDE ABOVE. The middleware reads the response's
  // rate-limit headers and does nothing about them; `maxRetries: 0` below is
  // untouched, so a 429 is still exactly one HTTP request and one durable
  // attempt. What to do about it is the recovery policy's call, at the attempt
  // boundary, where a retry can be a new durable attempt with its own
  // liability row.
  let rateLimit: RateLimitObservation | undefined;
  // A `LanguageModel` may also be a bare model-id string resolved through a
  // global provider registry. There is no model object to wrap in that case;
  // our composition always hands back a client, so this is a type guard rather
  // than a supported mode.
  if (typeof model !== 'string') {
    model = wrapLanguageModel({
      model,
      middleware: createRateLimitObservationMiddleware((observation) => {
        rateLimit = observation;
        options.onRateLimitObservation?.(observation, {
          runId: input.runId,
          attemptId: input.attemptId,
        });
      }),
    });
  }
  // Approval replay is its own durable boundary. The SDK still validates and
  // executes only the approved calls, but a provider cannot act on their result
  // until the loop commits it and checks the same failure budget as a live step.
  if (typeof model !== 'string' && dispatchOptions.suppressGeneration) {
    model = wrapLanguageModel({ model, middleware: suppressedGenerationMiddleware() });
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
  // D-63: the resumed dispatch continues the suspended message under the id
  // above, and anything it writes of its own belongs to the NEXT message. Both
  // seams derive that id from `(runId, stepIndex)`, so the chunk stream and the
  // turn loop's split (`resumedAssistantMessages`) agree without passing it.
  const postResumeOpening = input.resumeUiMessage
    ? postResumeMessageOpening(
        await postResumeAssistantMessageId({ runId: input.runId, stepIndex: input.stepIndex })
      )
    : null;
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
    // Sequential cards append ONE tool message per answer (the durable
    // resolution transaction advances the checkpoint by exactly one
    // message). The SDK's resume collector reads approval responses from
    // the LAST message only, so a step answered over two cards would
    // execute the second call and silently drop the first. Merging the
    // trailing tool messages is the same normalization the SDK itself
    // applies when it builds the provider prompt.
    messages: mergeTrailingToolMessages(input.messages) as ModelMessage[],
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
      trustedLifecycleFailure ??= trustedToolLifecycleError(toolOutput.error);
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
  const lifecycle = lifecycleByGeneration.get(lifecycleKey) ?? initialRunLifecycleState();
  if (input.resumeUiMessage && input.resumeStreamMode !== 'reset') {
    // An approval resume dispatches against a durable stream that already
    // holds the run's `start`, an unclosed `start-step`, and the resolved
    // approval response (appended by the resolution transaction, never
    // through this runner). Seed the normalization state with that durable
    // truth — for BOTH a same-process resume (whose in-memory state still
    // says the approval is pending) and a restarted process (whose fresh
    // state would otherwise re-emit `start` into the run's stream).
    lifecycle.started = true;
    lifecycle.pendingApprovalIds.clear();
    lifecycle.stepAlreadyOpen = true;
    // D-63: what the model writes AFTER the gate is its own message. The
    // opening waits here until the resumed generation adds a part of its own —
    // a RESET generation arms it later, once its replayed prefix has finished
    // rebuilding the suspended message.
    lifecycle.pendingMessageOpening = postResumeOpening;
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
  const { stream: collectStream, persist: persistOwedChunk } = persistBeforeCollection(
    rawUiStream,
    input,
    options,
    lifecycle,
    attemptAbortController,
    (cause) => {
      durableFailure = cause;
    },
    { resetPrefix: resetApprovalPrefix, postResumeOpening },
    (rawChunk) => {
      if (stallFailure !== null) return;
      // Only MODEL OUTPUT ends the pre-first-chunk phase. Stream scaffolding
      // does not: the SDK enqueues `{type:'start'}` in the UI stream's own
      // `start()`, before the provider request even resolves, so treating
      // any chunk as "tokens are flowing" discarded the entire pre-first-
      // token allowance at t≈0 and ran a minutes-long thinking phase on the
      // between-chunk window (STREAMING-FEEL §7).
      if (isModelContentChunk(rawChunk)) {
        sawChunk = true;
        onModelContent();
      }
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
    throw new Error(`ModelStepRunner expected exactly one generation, received ${steps.length}`);
  }
  const sdkStep = steps[0];
  const replayedSteps = settleReplayedToolSteps(input.priorSteps ?? [], [
    ...input.messages,
    ...responseMessages,
  ]);
  const settledLiveStep =
    settleReplayedToolSteps(
      [
        {
          content: sdkStep.content,
          toolCalls: sdkStep.toolCalls,
          toolResults: sdkStep.toolResults,
        },
      ],
      responseMessages
    )[0] ?? sdkStep;
  const replayStep = replayedSteps.findLast((snapshot) => (snapshot.toolCalls?.length ?? 0) > 0);
  const step = dispatchOptions.suppressGeneration
    ? {
        ...sdkStep,
        content: replayStep?.content ?? sdkStep.content,
        toolCalls: replayStep?.toolCalls ?? [],
        toolResults: replayStep?.toolResults ?? [],
        finishReason: 'tool-calls' as const,
      }
    : sdkStep;
  const lifecycleFailure = trustedLifecycleFailure as Error | null;
  if (lifecycleFailure) {
    lifecycleByGeneration.delete(lifecycleKey);
    throw lifecycleFailure;
  }
  const approvalSuspension = dispatchOptions.suppressGeneration
    ? undefined
    : approvalSuspensionFromSdkStep(sdkStep.content);
  const observedSteps = dispatchOptions.suppressGeneration
    ? replayedSteps
    : [...replayedSteps, settledLiveStep];
  const yieldedToUser = dispatchOptions.suppressGeneration
    ? resumeYieldsTurnToUser([...input.messages, ...responseMessages])
    : liveStepYieldsTurnToUser({
        finishReason: step.finishReason,
        step: settledLiveStep,
        ...(approvalSuspension ? { suspension: approvalSuspension } : {}),
      });
  const terminalToolFailure =
    !approvalSuspension &&
    (liveToolStepHasFailure({
      finishReason: step.finishReason,
      step: dispatchOptions.suppressGeneration ? step : settledLiveStep,
    }) ||
      toolFailureLimitReached(observedSteps) ||
      (!yieldedToUser &&
        step.finishReason === 'tool-calls' &&
        input.maxSteps !== undefined &&
        modelStepCount(observedSteps) >= input.maxSteps));
  // The loop terminates yields, unresolved calls and exhausted step/failure
  // budgets. Seal the same disposition before its terminal checkpoint commits;
  // pending approvals stay open and unknown dispatch still throws.
  if (
    !lifecycle.terminal &&
    lifecycle.pendingApprovalIds.size === 0 &&
    (terminalToolFailure || yieldedToUser)
  ) {
    try {
      await persistOwedChunk(
        vendorChunkFromMirror({
          type: 'finish',
          finishReason: terminalToolFailure ? 'error' : 'stop',
        })
      );
    } catch (cause) {
      lifecycleByGeneration.delete(lifecycleKey);
      // Only a refusal from the durable lifecycle may claim `partial` — that is
      // the one failure that leaves a half-written durable stream. Anything else
      // escaping the seal keeps its own certainty (`unknown`), rather than
      // borrowing `partial` from `durableFailure`, which by this point is either
      // undefined or this very cause: an earlier durable refusal aborts the
      // stream and is thrown from the collection catch above, never here.
      throw dispatchError(
        cause,
        cause instanceof DurableChunkPersistenceError ? 'partial' : 'unknown'
      );
    }
  }
  // Replay emitted no new message. Its deferred opening must not survive into
  // the next real generation, whose durable coordinate gives it a different id.
  if (dispatchOptions.suppressGeneration) lifecycle.pendingMessageOpening = null;
  if (lifecycle.terminal) lifecycleByGeneration.delete(lifecycleKey);
  return sanitizeModelStepResult({
    ...(dispatchOptions.suppressGeneration ? { approvalReplay: true } : {}),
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
      toolResults: dispatchOptions.suppressGeneration
        ? step.toolResults
        : settledLiveStep.toolResults,
      staticToolResults: step.staticToolResults,
      dynamicToolResults: step.dynamicToolResults,
      finishReason: step.finishReason,
      rawFinishReason: step.rawFinishReason,
      usage: step.usage,
      performance: step.performance,
      warnings: step.warnings,
      response: step.response,
      providerMetadata: step.providerMetadata,
      // The observation rides the step snapshot because that snapshot IS the
      // attempt row's durable metadata (`outputSnapshotJson`). Only parsed
      // NUMBERS travel: the durable sanitizer drops keys named `headers` /
      // `responseHeaders` precisely because a raw header map carries cookies,
      // request ids and authorization echoes.
      ...(rateLimit ? { rateLimit } : {}),
    },
    finishReason: step.finishReason,
    ...(approvalSuspension ? { suspension: approvalSuspension } : {}),
    usage: {
      inputTokens: totalTokenCount(step.usage.inputTokens),
      outputTokens: totalTokenCount(step.usage.outputTokens),
    },
  });
}

/**
 * The generation an approval replay gets instead of the provider: an immediate,
 * empty, zero-usage `tool-calls`. `wrapStream` deliberately never invokes `doStream`,
 * so no request leaves the process — the turn's remaining work (executing the
 * approved call, settling the suspended message's card part) all happens in the
 * SDK's pre-generation resume phase, which this middleware does not touch. The
 * usage object reports `undefined` rather than zero because nothing was
 * measured: the empty-response guard's evidence rule reads absent usage as
 * "cannot classify", which is the honest reading of a step no provider saw.
 */
function suppressedGenerationMiddleware(): LanguageModelMiddleware {
  return {
    wrapStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: undefined },
            usage: {
              inputTokens: {
                total: undefined,
                noCache: undefined,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: undefined, text: undefined, reasoning: undefined },
            },
          });
          controller.close();
        },
      }),
    }),
  };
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
