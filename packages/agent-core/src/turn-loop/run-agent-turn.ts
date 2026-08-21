import type { ModelMessage, ToolSet } from 'ai';

import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import { err, ok, type Result } from '../shared/result.js';
import {
  type CapabilityEpoch,
  type CapabilityEpochTracker,
  createCapabilityEpochTracker,
} from './capability-epoch.js';
import {
  ATTEMPT_SPEND_REFUSAL_REASON,
  ATTEMPT_SPEND_REFUSAL_TURN_ERROR,
  type AttemptSpendRefusal,
  isAttemptSpendRefusedError,
} from './attempt-spend-checkpoint.js';
import {
  AmbiguousToolEffectError,
  InterruptedToolDeliveryError,
  ToolLifecycleFailureError,
  ToolOperationConflictError,
} from './in-memory-tool-lifecycle.js';
import {
  dispatchError,
  isModelStreamStallError,
  isSafeToRetry,
  ModelDispatchError,
} from './model-dispatch-error.js';
import { resolveMaxOutputTokens } from './model-output-limits.js';
import { sanitizeModelStepResult } from './model-step-sanitizer.js';
import {
  classifyPreAcceptanceRejection,
  isModelContentChunk,
  PRE_ACCEPTANCE_REJECTION_REASON,
  type PreAcceptanceRejection,
} from './pre-acceptance-rejection.js';
import { classifyRecovery } from './recovery-policy.js';
import { safeLogContext, safeTurnError } from './safe-errors.js';
import { createSpawnSubagentTool, createSubagentRunner } from './subagent-runner.js';
import { approvalResumeUiMessage, resumeApprovalIfResolved } from './turn-approval-resume.js';
import {
  buildCheckpoint,
  describeProvider,
  fingerprintTools,
  finishReasonError,
  hasErroredToolCalls,
  hasResolvedToolCalls,
  positiveOption,
  terminalError,
} from './turn-checkpoint.js';
import { finalizeAgentTurn, settleModelAttemptUsage } from './turn-finalization.js';
import { createTurnGuards } from './turn-guards.js';
import { checkCancellation, stepToolNames, waitForBackoff } from './turn-helpers.js';
import { createTurnCompactionHooks } from './turn-compaction.js';
import { captureUserEvidence, prepareAgentTurn } from './turn-preparation.js';
import type {
  ModelAttempt,
  ModelAttemptBilling,
  ModelStepResult,
  RunAgentTurnError,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  RunAgentTurnResult,
  SuspensionInfo,
  TurnCheckpoint,
  TurnExecutionResult,
} from './types.js';
import { RunAgentTurnInputSchema } from './types.js';

/**
 * Step ceiling for one turn. A step is one provider generation plus that
 * generation's tool batch, so this bounds how many times a run may loop through
 * the model — the runaway-cost guard. Raised from 50 for genuinely long agentic
 * work: hitting it is a HARD failure (`step_limit_exceeded` terminalizes the
 * turn and discards the work), so a ceiling low enough to be reached by real
 * multi-file work is a bug, not a safety net. Cost is bounded by three other
 * controls that fire long before this one — per-step `maxOutputTokens`, the
 * inactivity watchdog, and user cancellation — and typical turns settle in well
 * under twenty steps, so raising the ceiling changes worst-case spend only for
 * runs that are already pathological.
 */
const DEFAULT_MAX_STEPS = 120;
/**
 * Dispatch attempts per step. One retry only, and only for failures classified
 * safe to retry (`isSafeToRetry`): a retry replays the ENTIRE step against the
 * provider and is billed again, and a mid-stream failure discards the partial
 * generation. Watchdog stalls and outcome-unknown failures are deliberately not
 * retried at all. Two is the right number for a long run: it absorbs a single
 * transient connect failure without turning a flapping provider into an
 * unbounded, billed retry loop.
 */
const DEFAULT_MAX_MODEL_ATTEMPTS = 2;
const DEFAULT_DIGEST_LIMIT = 5;
/**
 * How many times ONE turn may recover from a provider-confirmed context
 * overflow. Each attempt is authorized only by a moved `replaceGeneration`
 * (plan §3.2-6b), so this is a belt on a brace: the shrink signal already makes
 * a non-shrinking compaction unable to retry at all, and this bounds the case
 * where every pass DOES shrink and the request still will not fit.
 */
const DEFAULT_MAX_OVERFLOW_RETRIES = 2;

/**
 * The process's capability-epoch memory (plan §3.2-5).
 *
 * Module-scoped and bounded, because "rebuilt ONCE on change" is a claim about
 * a sequence of turns and there is nothing else in this runtime that outlives
 * one. Its only observable effect is `rebuilt`; the epoch VALUE is a pure
 * function of the capability surface, so a cold or evicted tracker changes
 * nothing durable.
 */
const capabilityEpochTracker = createCapabilityEpochTracker();

export interface RunAgentTurnOptions {
  readonly maxOutputTokens?: number;
  readonly maxSteps?: number;
  readonly maxModelAttempts?: number;
  readonly digestLimit?: number;
  readonly now?: () => number;
  readonly onToolStepFinish?: (toolNames: readonly string[]) => Promise<void>;
  readonly enableSubagents?: boolean;
  readonly maxOverflowRetries?: number;
  /** Test seam. Production shares the module tracker so rebuilds are countable across turns. */
  readonly capabilityEpochTracker?: CapabilityEpochTracker;
  /** Named for the compaction summary's `(source, model)` key (RFC C-37). */
  readonly inferenceSourceId?: string;
}

export async function runAgentTurn(
  rawInput: RunAgentTurnInput,
  ports: RunAgentTurnPorts,
  options: RunAgentTurnOptions = {}
): Promise<Result<RunAgentTurnResult, RunAgentTurnError>> {
  const parsed = RunAgentTurnInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return err(safeTurnError('validation'));
  }
  const turn = parsed.data;
  const now = options.now ?? Date.now;
  const maxSteps = positiveOption(options.maxSteps, DEFAULT_MAX_STEPS, 'maxSteps');
  if (!maxSteps.ok) return maxSteps;
  const maxAttempts = positiveOption(
    options.maxModelAttempts,
    DEFAULT_MAX_MODEL_ATTEMPTS,
    'maxModelAttempts'
  );
  if (!maxAttempts.ok) return maxAttempts;
  const maxOverflowRetries = positiveOption(
    options.maxOverflowRetries,
    DEFAULT_MAX_OVERFLOW_RETRIES,
    'maxOverflowRetries'
  );
  if (!maxOverflowRetries.ok) return maxOverflowRetries;
  const runId = ports.runtimeMetadata.getRunId();
  if (turn.agentRunId !== runId) {
    return err(safeTurnError('validation'));
  }

  // Durable state is loaded and running attempts are recovered before any
  // mutable history, memory, prompt, model-routing, or tool preparation.
  const resumed = await ports.turnDurability.resumeRun(runId);
  let checkpoint = resumed.checkpoint;
  if (checkpoint && checkpoint.inputMessageId !== turn.inputMessageId) {
    return err(safeTurnError('validation'));
  }
  if (resumed.outcomeUnknownAttemptIds.length > 0) {
    return err(safeTurnError('model_outcome_unknown'));
  }
  if (checkpoint?.terminalSuspension?.kind === 'approval') {
    const approvalResume = await resumeApprovalIfResolved(checkpoint, ports);
    if (!approvalResume.ok) return approvalResume;
    checkpoint = approvalResume.value;
  }
  const completedResume = checkpointResult(checkpoint, turn, ports, runId);
  if (completedResume) return completedResume;

  if (!checkpoint) await captureUserEvidence({ turn, ports, runId, now: now() });
  const earlyCancellation = await checkCancellation(ports);
  if (earlyCancellation) return ok(earlyCancellation);

  const preparationTurn = checkpoint ? { ...turn, modelId: checkpoint.provider.modelId } : turn;
  const extendTools = options.enableSubagents
    ? (tools: ToolSet, modelId: string): ToolSet => ({
        ...tools,
        ...createSpawnSubagentTool({
          runner: createSubagentRunner({
            parentPorts: ports,
            runTurn: (childInput, childPorts) =>
              runAgentTurn(childInput, childPorts, { now, enableSubagents: false }),
            base: {
              agentId: turn.agentId,
              conversationId: turn.conversationId,
              ...(turn.userId ? { userId: turn.userId } : {}),
              ...(turn.projectId ? { projectId: turn.projectId } : {}),
              modelId,
            },
            now,
          }),
          parentAgentRunId: runId,
        }),
      })
    : undefined;
  const prepared = await prepareAgentTurn({
    turn: preparationTurn,
    ports,
    digestLimit: options.digestLimit ?? DEFAULT_DIGEST_LIMIT,
    runId,
    now,
    ...(extendTools ? { extendTools } : {}),
  });
  if (!prepared.ok) return err(prepared.error);

  const tools = prepared.value.tools;
  const availableToolNames = Object.keys(tools);
  const toolDefinitionHash = await fingerprintTools(tools);
  if (checkpoint && checkpoint.toolDefinitionHash !== toolDefinitionHash) {
    return err(safeTurnError('validation'));
  }

  // THE CAPABILITY EPOCH (plan §3.2-5, RFC C-38), composed from the two
  // fingerprints that already exist: `fingerprintTools` above and the
  // prompt-rendered surface `prepareAgentTurn` resolved. Compared per turn;
  // `rebuilt` is true only on the turn it actually moved.
  const epochResolution = await (
    options.capabilityEpochTracker ?? capabilityEpochTracker
  ).resolve(`agent:${turn.agentId}`, {
    ...prepared.value.capabilitySurface,
    toolRoster: availableToolNames,
    toolDefinitionHash,
  });
  const capabilityEpoch: CapabilityEpoch = {
    epoch: epochResolution.epoch,
    epochAlgo: epochResolution.epochAlgo,
  };
  if (epochResolution.rebuilt) {
    ports.logger.info('capability epoch rebuilt', {
      runId,
      epochAlgo: capabilityEpoch.epochAlgo,
    });
  }

  // Compaction, wired (plan §3.2-6). Built here because every input is
  // turn-scoped: the conversation's own system prompt and tools (the prefix the
  // summary call must reuse), the `(source, model)` summary key, and the epoch a
  // cached summary has to match.
  const compaction = createTurnCompactionHooks({
    logger: ports.logger,
    instructions: prepared.value.instructions,
    tools,
    modelId: prepared.value.modelId,
    summaryKey: {
      agentId: turn.agentId,
      ...(turn.taskId ? { taskId: turn.taskId } : {}),
      // Until W4 names the source on the turn, the model IS the source: two
      // models are already two keys, so a fallback cannot serve the primary's
      // summary. Naming the field now is what makes W4's real source id a value
      // change rather than a schema one.
      source: options.inferenceSourceId ?? prepared.value.modelId,
      model: prepared.value.modelId,
    },
    ...(ports.transcriptSummaries ? { summaries: ports.transcriptSummaries } : {}),
    ...(ports.historySummarizer ? { summarizer: ports.historySummarizer } : {}),
    epoch: capabilityEpoch,
    ...(ports.cancellation.abortSignal ? { abortSignal: ports.cancellation.abortSignal } : {}),
  });

  if (!checkpoint) {
    const provider = await describeProvider(ports, turn.agentId, prepared.value.modelId);
    if (!provider.ok) return provider;
    const initialMessages: readonly ModelMessage[] = [
      ...prepared.value.history,
      { role: 'user', content: prepared.value.userContent },
    ];
    const built = await buildCheckpoint({
      ports,
      runId,
      inputMessageId: turn.inputMessageId,
      revision: 0,
      generation: 0,
      stepIndex: 0,
      provider: provider.value,
      instructions: prepared.value.instructions,
      runtimeContext: prepared.value.identity,
      toolDefinitionHash,
      // Per-model, resolved once and frozen into the checkpoint so a resumed run
      // keeps the ceiling it started with even if the catalog later changes.
      maxOutputTokens: options.maxOutputTokens ?? resolveMaxOutputTokens(provider.value),
      maxSteps: maxSteps.value,
      messages: initialMessages,
      steps: [],
      uiMessages: [],
      availableToolNames,
      hooks: compaction.hooks,
      capabilityEpoch,
    });
    if (!built.ok) return built;
    checkpoint = built.value;
    await ports.turnDurability.saveInitialCheckpoint(checkpoint);
  }

  const turnGuards = createTurnGuards();
  let currentCheckpoint: TurnCheckpoint = checkpoint;
  let overflowRetries = 0;
  while (true) {
    const cancelled = await checkCancellation(ports);
    if (cancelled) return ok(cancelled);
    if (currentCheckpoint.stepIndex >= currentCheckpoint.maxSteps) {
      return err(safeTurnError('step_limit_exceeded'));
    }

    let stepResult: ModelStepResult | undefined;
    let completedAttempt: ModelAttempt | undefined;
    // Set when a provider-confirmed context overflow was recovered by a
    // compaction that PROVABLY shrank the surface, so this step is dispatched
    // again from the smaller checkpoint with a fresh attempt budget.
    let overflowRecovered = false;
    const resumeUiMessage = approvalResumeUiMessage(currentCheckpoint);
    const approvalResumeGeneration = resumeUiMessage ? currentCheckpoint.generation : null;
    for (let dispatch = 0; dispatch < maxAttempts.value; dispatch += 1) {
      const beforeDispatch = await checkCancellation(ports);
      if (beforeDispatch) return ok(beforeDispatch);
      const attempt = await ports.turnDurability.beginModelAttempt({
        runId,
        generation: currentCheckpoint.generation,
        stepIndex: currentCheckpoint.stepIndex,
        inputHash: currentCheckpoint.inputHash,
      });
      let dispatchRecorded = false;
      // Whether the provider streamed anything the model actually generated.
      // A failure that arrives before this flips can still be a whole-request
      // refusal; one that arrives after it is a mid-stream interrupt.
      let modelContentStreamed = false;
      try {
        await ports.turnDurability.recordModelDispatch(attempt.attemptId, {
          stage: 'dispatched',
          certainty: 'unknown',
        });
        dispatchRecorded = true;
        stepResult = sanitizeModelStepResult(
          await ports.modelStepRunner.runModelStep({
            runId,
            generation: currentCheckpoint.generation,
            stepIndex: currentCheckpoint.stepIndex,
            attemptId: attempt.attemptId,
            provider: currentCheckpoint.provider,
            instructions: currentCheckpoint.instructions,
            messages: currentCheckpoint.messages,
            tools,
            activeTools: currentCheckpoint.activeTools,
            maxOutputTokens: currentCheckpoint.maxOutputTokens,
            runtimeContext: currentCheckpoint.runtimeContext,
            toolsContext: Object.fromEntries(
              Object.keys(tools).map((toolName) => [toolName, currentCheckpoint.runtimeContext])
            ),
            abortSignal: ports.cancellation.abortSignal,
            ...(resumeUiMessage
              ? {
                  resumeUiMessage,
                  resumeStreamMode:
                    currentCheckpoint.generation === approvalResumeGeneration
                      ? ('continue' as const)
                      : ('reset' as const),
                }
              : {}),
            ...(ports.turnDurability.writeChunk
              ? {
                  persistChunk: (chunk) => {
                    if (isModelContentChunk(chunk)) modelContentStreamed = true;
                    return (
                      ports.turnDurability.writeChunk?.({
                        runId,
                        generation: currentCheckpoint.generation,
                        attemptId: attempt.attemptId,
                        chunk,
                      }) ?? Promise.resolve()
                    );
                  },
                }
              : {}),
          })
        );
        completedAttempt = attempt;
        break;
      } catch (cause) {
        const duringCallCancellation = await checkCancellation(ports);
        const interruptedDelivery = cause instanceof InterruptedToolDeliveryError;
        const lifecycleFailure =
          cause instanceof AmbiguousToolEffectError ||
          cause instanceof ToolLifecycleFailureError ||
          cause instanceof ToolOperationConflictError;
        const streamStalled = isModelStreamStallError(cause);
        const reportedFailure = dispatchError(
          cause,
          interruptedDelivery || lifecycleFailure
            ? 'accepted'
            : dispatchRecorded
              ? 'unknown'
              : 'pre_acceptance'
        );
        // The dispatch marker is stamped `unknown` BEFORE the provider is called
        // and is never revised, so a deterministic pre-generation refusal used to
        // terminalize the run as outcome_unknown — a dead end in the UI for a
        // failure that provably generated and billed nothing. Downgrade it here:
        // the attempt becomes a no-spend pre-acceptance failure, so the run ends
        // FAILED and the task stays retryable.
        const preAcceptanceRejection =
          reportedFailure.certainty === 'unknown' &&
          !streamStalled &&
          !duringCallCancellation &&
          !modelContentStreamed
            ? classifyPreAcceptanceRejection(cause)
            : undefined;
        const modelFailure = preAcceptanceRejection
          ? new ModelDispatchError('pre_acceptance', reportedFailure.message, cause)
          : reportedFailure;
        // W0b checkpoint (b): the ledger refused this dispatch before the
        // credential lease. It is a `ModelDispatchError` like any other, so
        // everything below records it correctly — but the REASON is the point,
        // and without it the run reports the generic interruption for a control
        // that fired exactly as designed.
        const spendRefusal = isAttemptSpendRefusedError(cause) ? cause.refused : undefined;
        const interruption = {
          attemptId: attempt.attemptId,
          reason: interruptionReason({
            interruptedDelivery,
            lifecycleFailure,
            dispatchRecorded,
            duringCallCancellation: duringCallCancellation !== null,
            spendRefusal,
            preAcceptanceRejection,
            streamStalled,
          }),
          certainty: modelFailure.certainty,
          billing: modelFailure.billing,
        };
        if (streamStalled && !duringCallCancellation) {
          await ports.turnDurability.failModelAttemptAndRun({
            ...interruption,
            error: safeTurnError('model_stream_failed'),
          });
        } else {
          await ports.turnDurability.interruptModelAttempt(interruption);
        }
        await settleModelAttemptUsage({
          turn,
          ports,
          runId,
          modelId: currentCheckpoint.provider.modelId,
          stepIndex: currentCheckpoint.stepIndex,
          attemptId: attempt.attemptId,
          attemptNumber: attempt.attemptNumber,
          billing: modelFailure.billing,
        });
        if (duringCallCancellation) return ok(duringCallCancellation);
        if (interruptedDelivery) return err(safeTurnError('model_outcome_unknown'));
        if (cause instanceof AmbiguousToolEffectError) {
          return finalizeSuspension({
            turn,
            ports,
            runId,
            modelId: currentCheckpoint.provider.modelId,
            checkpoint: currentCheckpoint,
            suspension: {
              kind: 'ambiguous_effect',
              toolName: cause.operation.toolName,
              toolCallId: cause.operation.toolCallId,
            },
          });
        }
        if (
          cause instanceof ToolLifecycleFailureError ||
          cause instanceof ToolOperationConflictError
        ) {
          return err(safeTurnError('tool_lifecycle_failed'));
        }
        // A watchdog fire is not an outcome that needs human reconciliation:
        // the stream provably never completed, so the turn has failed. Keep its
        // billing unknown without parking the whole run in outcome_unknown
        // (which would leave the task UI non-terminal).
        if (streamStalled) {
          return err(safeTurnError('model_stream_failed'));
        }
        // A refused reservation is a workspace DECISION, and nothing about it
        // changes inside this run: a retry would only mint a second refused
        // attempt and a second identical row. Stop here, under the kind that
        // names the remedy — the ceiling, the stop switch, or the price.
        if (spendRefusal !== undefined) {
          return err(safeTurnError(ATTEMPT_SPEND_REFUSAL_TURN_ERROR[spendRefusal]));
        }
        if (!isSafeToRetry(modelFailure.certainty)) {
          return err(safeTurnError('model_outcome_unknown'));
        }
        // §3.2-3: the recovery classifier decides WITHIN what `isSafeToRetry`
        // has already admitted — it narrows and never widens, so nothing that
        // was unsafe to redispatch becomes retryable here. What it adds is the
        // two things a bare `isSafeToRetry` loop had no way to know: that a
        // deterministic refusal (a malformed request, a rejected credential)
        // will be refused identically a millisecond later, and that a transient
        // one deserves a jittered wait rather than an immediate hammer.
        //
        // The provider's own `Retry-After` is NOT read here: the observation
        // rides the attempt row's snapshot (the middleware is under the runner,
        // which the loop cannot see into), so the backoff is pure jitter over
        // the capped exponential curve. That is the conservative half — a
        // provider-stated wait can only make the delay LONGER.
        const recovery = classifyRecovery({
          cause,
          attemptNumber: dispatch + 1,
          maxAttempts: maxAttempts.value,
          modelContentStreamed,
        });
        // §3.2-6b — THE OVERFLOW ARM, and the ONE signal that authorizes it.
        //
        // `classifyRecovery` has classified `context_overflow` as `compress`
        // since W0b, and this is the wiring its own comment said was deferred to
        // W1. The remedy for "the request does not fit" is never "send it
        // again": it is to make it smaller and then send it. So the recovery
        // runs the compaction pass with the threshold bypassed, and the retry is
        // authorized IF AND ONLY IF the monotonic `replaceGeneration` moved —
        // that is, the context really did shrink. A compaction that changed
        // nothing cannot loop, which is exactly what the donor's generation
        // counter is for; it fails visibly here instead of billing the same
        // oversized request until an attempt budget runs out.
        //
        // Its budget is its OWN (`maxOverflowRetries`), because a compressed
        // retry is a different request rather than another try at this one —
        // which is also why the attempt-exhaustion check above lets a
        // context-overflow failure through to reach this branch.
        if (recovery.action === 'compress') {
          if (overflowRetries >= maxOverflowRetries.value) {
            ports.logger.warn('context overflow recovery exhausted its retries', {
              runId,
              ...safeLogContext('context_overflow_retries_exhausted'),
            });
            return err(safeTurnError('model_stream_failed'));
          }
          const before = compaction.surface.replaceGeneration;
          const compressed = await compactForOverflow({
            ports,
            turn,
            checkpoint: currentCheckpoint,
            hooks: compaction.overflowHooks,
            capabilityEpoch,
            availableToolNames,
          });
          if (compressed === null || compaction.surface.replaceGeneration <= before) {
            ports.logger.warn('context overflow compaction did not shrink the surface', {
              runId,
              ...safeLogContext('context_overflow_not_shrunk'),
            });
            return err(safeTurnError('model_stream_failed'));
          }
          currentCheckpoint = compressed;
          overflowRetries += 1;
          overflowRecovered = true;
          break;
        }
        if (dispatch + 1 >= maxAttempts.value) {
          return err(safeTurnError('model_stream_failed'));
        }
        if (recovery.action !== 'backoff-with-jitter') {
          // Visible rather than silent: the category is a closed vocabulary, so
          // it can be recorded without carrying a word the provider wrote.
          ports.logger.warn('model recovery refused a retry', {
            runId,
            ...safeLogContext(recovery.refusedRetryBecause ?? recovery.category),
          });
          return err(safeTurnError('model_stream_failed'));
        }
        await waitForBackoff(recovery.delayMs, ports.cancellation.abortSignal);
        currentCheckpoint = await ports.turnDurability.advanceGenerationAndReset({
          checkpoint: currentCheckpoint,
          reason: 'retry',
        });
      }
    }
    if (overflowRecovered) continue;
    if (!stepResult || !completedAttempt) {
      return err(safeTurnError('model_stream_failed'));
    }

    const steps = [...currentCheckpoint.steps, stepResult.step];
    // A resumed approval CONTINUED the suspended assistant message (see
    // ModelStepInput.resumeUiMessage): its completed snapshot REPLACES the
    // suspended one instead of appending a second copy of the same message.
    const uiMessages =
      resumeUiMessage && stepResult.uiMessages.length > 0
        ? [...currentCheckpoint.uiMessages.slice(0, -1), ...stepResult.uiMessages]
        : [...currentCheckpoint.uiMessages, ...stepResult.uiMessages];
    const messages = [...currentCheckpoint.messages, ...stepResult.responseMessages];
    const execution: TurnExecutionResult = {
      uiMessages,
      steps,
      finishReason: stepResult.finishReason,
    };
    const pendingSuspension =
      (await ports.suspension?.getSuspension()) ?? stepResult.suspension ?? null;
    const unresolvedToolFailure =
      stepResult.finishReason === 'tool-calls' &&
      !pendingSuspension &&
      (!hasResolvedToolCalls(stepResult.step) || hasErroredToolCalls(stepResult.step));
    const reachedStepLimit =
      stepResult.finishReason === 'tool-calls' &&
      !pendingSuspension &&
      !unresolvedToolFailure &&
      currentCheckpoint.stepIndex + 1 >= currentCheckpoint.maxSteps;
    // Not consulted for a step that is already terminal for another reason: a
    // suspended approval reports no text and calls nothing, and reading it as
    // "the model said nothing" would log the wrong cause for a healthy pause.
    const guardTrip =
      pendingSuspension || unresolvedToolFailure
        ? null
        : turnGuards.observe(
            stepResult,
            `${currentCheckpoint.provider.modelId}|${stepResult.finishReason}`
          );
    if (guardTrip) {
      ports.logger.warn('turn guard tripped', {
        runId,
        stepIndex: currentCheckpoint.stepIndex,
        ...safeLogContext(guardTrip.reasonCode),
      });
    }
    // Every reason this step is terminal-and-bad, decided BEFORE the commit.
    // A suspension is not a failure, so it wins over the finish reason; the two
    // tool-calls shapes keep their more specific kinds. What must never happen
    // again is a failing finish reason reaching the commit as a plain terminal
    // finish, because that writes the run `completed` (F-22).
    const durableStepError: RunAgentTurnError | undefined = unresolvedToolFailure
      ? safeTurnError('model_stream_failed')
      : reachedStepLimit
        ? safeTurnError('step_limit_exceeded')
        : pendingSuspension
          ? undefined
          : guardTrip
            ? safeTurnError(guardTrip.kind)
            : (finishReasonError(stepResult.finishReason) ?? undefined);
    const next = await buildCheckpoint({
      ports,
      runId,
      inputMessageId: turn.inputMessageId,
      revision: currentCheckpoint.revision + 1,
      generation: currentCheckpoint.generation,
      stepIndex: currentCheckpoint.stepIndex + 1,
      provider: currentCheckpoint.provider,
      instructions: currentCheckpoint.instructions,
      runtimeContext: currentCheckpoint.runtimeContext,
      toolDefinitionHash: currentCheckpoint.toolDefinitionHash,
      maxOutputTokens: currentCheckpoint.maxOutputTokens,
      maxSteps: currentCheckpoint.maxSteps,
      messages,
      steps,
      uiMessages,
      ...(stepResult.privateUiMessage
        ? { privateUiMessage: stepResult.privateUiMessage }
        : currentCheckpoint.privateUiMessage
          ? { privateUiMessage: currentCheckpoint.privateUiMessage }
          : {}),
      availableToolNames,
      hooks: compaction.hooks,
      capabilityEpoch,
      ...(durableStepError ? { terminalError: durableStepError } : {}),
      ...(pendingSuspension ? { terminalSuspension: pendingSuspension } : {}),
      ...(!durableStepError && !pendingSuspension && stepResult.finishReason !== 'tool-calls'
        ? { terminalFinishReason: stepResult.finishReason }
        : {}),
    });
    const nextCheckpoint = next.ok
      ? next.value
      : await fallbackCompletedCheckpoint({
          checkpoint: currentCheckpoint,
          turn,
          ports,
          messages,
          steps,
          uiMessages,
          availableToolNames,
          capabilityEpoch,
          error: next.error,
        });
    const billing: ModelAttemptBilling = {
      status: 'reported',
      usage: stepResult.usage ?? {},
    };
    try {
      await ports.turnDurability.commitModelAttempt({
        attemptId: completedAttempt.attemptId,
        result: stepResult,
        billing,
        nextCheckpoint,
      });
    } catch {
      return err(safeTurnError('model_outcome_unknown'));
    }
    await settleModelAttemptUsage({
      turn,
      ports,
      runId,
      modelId: currentCheckpoint.provider.modelId,
      stepIndex: currentCheckpoint.stepIndex,
      attemptId: completedAttempt.attemptId,
      attemptNumber: completedAttempt.attemptNumber,
      billing,
    });
    if (!next.ok) return next;

    const names = stepToolNames(stepResult.step);
    if (names.length > 0) await options.onToolStepFinish?.(names);
    if (durableStepError) return err(durableStepError);
    const postStepCancellation = await checkCancellation(ports);
    if (postStepCancellation) return ok(postStepCancellation);
    if (pendingSuspension) {
      return finalizeAgentTurn({
        turn,
        ports,
        runId,
        modelId: currentCheckpoint.provider.modelId,
        stream: execution,
        suspension: pendingSuspension,
        capabilityEpoch,
      });
    }

    // Only the two non-failing finish reasons can reach here: `durableStepError`
    // returned above for every other one, from the SAME classification the
    // commit above already made durable.
    if (stepResult.finishReason === 'tool-calls') {
      currentCheckpoint = nextCheckpoint;
      continue;
    }
    return finalizeAgentTurn({
      turn,
      ports,
      runId,
      modelId: currentCheckpoint.provider.modelId,
      stream: execution,
      capabilityEpoch,
    });
  }
}

/**
 * The durable interruption reason for a failed model attempt. Every branch is a
 * fixed string from a closed vocabulary — the durable record and the audit trail
 * must never carry provider or adapter detail.
 */
function interruptionReason(input: {
  readonly interruptedDelivery: boolean;
  readonly lifecycleFailure: boolean;
  readonly dispatchRecorded: boolean;
  readonly duringCallCancellation: boolean;
  readonly spendRefusal: AttemptSpendRefusal | undefined;
  readonly preAcceptanceRejection: PreAcceptanceRejection | undefined;
  readonly streamStalled: boolean;
}): string {
  if (input.interruptedDelivery) return 'tool delivery ownership ended before effect execution';
  if (input.lifecycleFailure) return 'mandatory tool lifecycle interrupted';
  if (!input.dispatchRecorded) return 'model dispatch marker failed';
  if (input.duringCallCancellation) return 'model attempt cancelled';
  // Ahead of the pre-acceptance branch because a spend refusal IS a
  // pre-acceptance failure and would otherwise be described as one — accurate
  // about the certainty, silent about the cause. Nothing here is provider
  // prose: the strings are ours, fixed, and shared with the refusal itself.
  if (input.spendRefusal) return ATTEMPT_SPEND_REFUSAL_REASON[input.spendRefusal];
  if (input.preAcceptanceRejection) {
    return PRE_ACCEPTANCE_REJECTION_REASON[input.preAcceptanceRejection.kind];
  }
  if (input.streamStalled) return 'model stream inactivity watchdog fired';
  return 'model generation interrupted';
}

function checkpointResult(
  checkpoint: TurnCheckpoint | null,
  turn: RunAgentTurnInput,
  ports: RunAgentTurnPorts,
  runId: string
): Promise<Result<RunAgentTurnResult, RunAgentTurnError>> | null {
  if (!checkpoint) return null;
  if (checkpoint.terminalError) {
    return Promise.resolve(err(safeTurnError(checkpoint.terminalError.kind)));
  }
  if (checkpoint.terminalSuspension) {
    return finalizeSuspension({
      turn,
      ports,
      runId,
      modelId: checkpoint.provider.modelId,
      checkpoint,
      suspension: checkpoint.terminalSuspension,
    });
  }
  if (!checkpoint.terminalFinishReason) return null;
  const terminal: TurnExecutionResult = {
    uiMessages: checkpoint.uiMessages,
    steps: checkpoint.steps,
    finishReason: checkpoint.terminalFinishReason,
  };
  if (checkpoint.terminalFinishReason !== 'stop') {
    return Promise.resolve(terminalError(checkpoint.terminalFinishReason, checkpoint.maxSteps));
  }
  return finalizeAgentTurn({
    turn,
    ports,
    runId,
    modelId: checkpoint.provider.modelId,
    stream: terminal,
    // A resumed terminal checkpoint stamps the epoch it RAN under, never the
    // one this process would compute now: the message being recorded was
    // produced by that capability surface, and re-stamping it with today's
    // would assert a provenance that never existed.
    ...(checkpoint.capabilityEpoch ? { capabilityEpoch: checkpoint.capabilityEpoch } : {}),
  });
}

/**
 * Recompact one step's surface after a provider-confirmed context overflow.
 *
 * The generation is advanced FIRST, exactly as the backoff arm does: the retry
 * is a new durable attempt against a reset stream, not a second try at the one
 * that failed. The rebuild then runs the overflow hooks, which bypass the
 * threshold (the provider has already said the request does not fit) and drop
 * the retained tail to the floor so the pass can force one useful reduction.
 *
 * Returns the smaller checkpoint, or `null` when the rebuild itself failed.
 * WHETHER IT ACTUALLY SHRANK IS NOT DECIDED HERE — the caller reads
 * `replaceGeneration`, because "the rebuild succeeded" and "the context got
 * smaller" are different claims and only the second one authorizes a retry.
 */
async function compactForOverflow(input: {
  readonly ports: RunAgentTurnPorts;
  readonly turn: RunAgentTurnInput;
  readonly checkpoint: TurnCheckpoint;
  readonly hooks: AssembleContextHooks;
  readonly capabilityEpoch: CapabilityEpoch;
  readonly availableToolNames: readonly string[];
}): Promise<TurnCheckpoint | null> {
  const advanced = await input.ports.turnDurability.advanceGenerationAndReset({
    checkpoint: input.checkpoint,
    reason: 'retry',
  });
  const rebuilt = await buildCheckpoint({
    ports: input.ports,
    runId: advanced.runId,
    inputMessageId: input.turn.inputMessageId,
    revision: advanced.revision + 1,
    generation: advanced.generation,
    stepIndex: advanced.stepIndex,
    provider: advanced.provider,
    instructions: advanced.instructions,
    runtimeContext: advanced.runtimeContext,
    toolDefinitionHash: advanced.toolDefinitionHash,
    maxOutputTokens: advanced.maxOutputTokens,
    maxSteps: advanced.maxSteps,
    messages: advanced.messages,
    steps: advanced.steps,
    uiMessages: advanced.uiMessages,
    availableToolNames: input.availableToolNames,
    hooks: input.hooks,
    capabilityEpoch: input.capabilityEpoch,
  });
  return rebuilt.ok ? rebuilt.value : null;
}

async function fallbackCompletedCheckpoint(input: {
  readonly checkpoint: TurnCheckpoint;
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly messages: readonly ModelMessage[];
  readonly steps: TurnCheckpoint['steps'];
  readonly uiMessages: TurnCheckpoint['uiMessages'];
  readonly availableToolNames: readonly string[];
  readonly capabilityEpoch: CapabilityEpoch;
  readonly error: RunAgentTurnError;
}): Promise<TurnCheckpoint> {
  const fallback = await buildCheckpoint({
    ports: input.ports,
    runId: input.checkpoint.runId,
    inputMessageId: input.turn.inputMessageId,
    revision: input.checkpoint.revision + 1,
    generation: input.checkpoint.generation,
    stepIndex: input.checkpoint.stepIndex + 1,
    provider: input.checkpoint.provider,
    instructions: input.checkpoint.instructions,
    runtimeContext: input.checkpoint.runtimeContext,
    toolDefinitionHash: input.checkpoint.toolDefinitionHash,
    maxOutputTokens: input.checkpoint.maxOutputTokens,
    maxSteps: input.checkpoint.maxSteps,
    messages: input.messages,
    steps: input.steps,
    uiMessages: input.uiMessages,
    availableToolNames: input.availableToolNames,
    capabilityEpoch: input.capabilityEpoch,
    terminalError: input.error,
    skipAssembly: true,
  });
  if (!fallback.ok) throw fallback.error;
  return fallback.value;
}

function finalizeSuspension(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly runId: string;
  readonly modelId: string;
  readonly checkpoint: TurnCheckpoint;
  readonly suspension: SuspensionInfo;
}) {
  return finalizeAgentTurn({
    turn: input.turn,
    ports: input.ports,
    runId: input.runId,
    modelId: input.modelId,
    stream: {
      uiMessages: input.checkpoint.uiMessages,
      steps: input.checkpoint.steps,
      finishReason: 'tool-calls',
    },
    suspension: input.suspension,
    ...(input.checkpoint.capabilityEpoch
      ? { capabilityEpoch: input.checkpoint.capabilityEpoch }
      : {}),
  });
}
