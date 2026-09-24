import type { ModelMessage } from 'ai';

import { err, ok, type Result } from '../shared/result.js';
import { postResumeAssistantMessageId } from './assistant-message-id.js';
import {
  ATTEMPT_SPEND_REFUSAL_TURN_ERROR,
  isAttemptSpendRefusedError,
} from './attempt-spend-checkpoint.js';
import { type CapabilityEpoch, createCapabilityEpochTracker } from './capability-epoch.js';
import { compactionOptionsFor, resolveCompactionBudget } from './compaction-budget.js';
import { compactionTasks } from './compaction-task.js';
import {
  AmbiguousToolEffectError,
  InterruptedToolDeliveryError,
  ToolLifecycleFailureError,
  ToolOperationConflictError,
} from './in-memory-tool-lifecycle.js';
import {
  classifyModelInterruption,
  dispatchError,
  durableChunkRefusalDetail,
  isModelStreamStallError,
  isSafeToRetry,
  ModelDispatchError,
  withInterruption,
} from './model-dispatch-error.js';
import { reportModelInterruption, reportProviderStreamFailure } from './model-failure-log.js';
import { resolveMaxOutputTokens } from './model-output-limits.js';
import { sanitizeModelStepResult } from './model-step-sanitizer.js';
import { ModelUsageFragmentLimitError } from './model-usage-observation.js';
import { classifyPreAcceptanceRejection, isModelContentChunk } from './pre-acceptance-rejection.js';
import { classifyRecovery } from './recovery-policy.js';
import { resumedAssistantMessages } from './resumed-assistant-messages.js';
import {
  DEFAULT_DIGEST_LIMIT,
  DEFAULT_MAX_MODEL_ATTEMPTS,
  DEFAULT_MAX_OVERFLOW_RETRIES,
  DEFAULT_MAX_STEPS,
  type RunAgentTurnOptions,
} from './run-agent-turn-options.js';
import { safeLogContext, safeTurnError } from './safe-errors.js';
import {
  appendDispatchRef,
  consultSourceFailover,
  sourceFailoverLogReason,
} from './source-failover.js';
import { modelStepCount, settleReplayedToolSteps } from './tool-step-outcome.js';
import { approvalResumeUiMessage, resumeApprovalIfResolved } from './turn-approval-resume.js';
import {
  buildCheckpoint,
  describeProvider,
  fingerprintTools,
  finishReasonError,
  liveToolStepHasFailure,
  positiveOption,
} from './turn-checkpoint.js';
import { createTurnCompactionHooks } from './turn-compaction.js';
import { finalizeAgentTurn, settleModelAttemptUsage } from './turn-finalization.js';
import { createTurnGuards } from './turn-guards.js';
import { checkCancellation, stepToolNames, waitForBackoff } from './turn-helpers.js';
import {
  checkpointResult,
  fallbackCompletedCheckpoint,
  finalizeSuspension,
  interruptionReason,
} from './turn-outcomes.js';
import { compactForOverflow } from './turn-overflow-recovery.js';
import { captureUserEvidence, prepareAgentTurn } from './turn-preparation.js';
import { liveStepYieldsTurnToUser, resumeYieldsTurnToUser } from './turn-yield.js';
import type {
  ModelAttempt,
  ModelAttemptBilling,
  ModelStepResult,
  ProviderDescriptor,
  ProviderDispatchRef,
  RunAgentTurnError,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  RunAgentTurnResult,
  TurnCheckpoint,
  TurnExecutionResult,
} from './types.js';
import { RunAgentTurnInputSchema } from './types.js';

export type { RunAgentTurnOptions } from './run-agent-turn-options.js';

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
  const prepared = await prepareAgentTurn({
    turn: preparationTurn,
    ports,
    digestLimit: options.digestLimit ?? DEFAULT_DIGEST_LIMIT,
    runId,
    now,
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
  const epochResolution = await (options.capabilityEpochTracker ?? capabilityEpochTracker).resolve(
    `agent:${turn.agentId}`,
    {
      ...prepared.value.capabilitySurface,
      toolRoster: availableToolNames,
      toolDefinitionHash,
    }
  );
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

  // THE TURN'S PROVIDER, resolved before the compaction hooks rather than
  // inside the fresh-checkpoint branch below.
  //
  // Two things now need it earlier than the checkpoint does. The compaction
  // budget is MEASURED from this model's real context window
  // (`compaction-budget.ts`), and the summarization dispatch has to reach the
  // same provider under the same credentials as the conversation it is
  // summarizing — a summary written by a different provider is not the warm
  // prefix `history-summarizer.ts` exists to preserve. A resumed turn keeps the
  // descriptor frozen onto its checkpoint; only a fresh one asks.
  let describedProvider: ProviderDescriptor;
  if (checkpoint) {
    describedProvider = checkpoint.provider;
  } else {
    const described = await describeProvider(ports, turn.agentId, prepared.value.modelId);
    if (!described.ok) return described;
    describedProvider = described.value;
  }
  const compactionBudget = resolveCompactionBudget({
    providerId: describedProvider.providerId,
    modelId: describedProvider.modelId,
    ...(options.compaction ? { overrides: options.compaction } : {}),
  });
  ports.logger.info('compaction budget resolved', {
    runId,
    contextLimitTokens: compactionBudget.contextLimitTokens,
    triggerTokens: compactionBudget.triggerTokens,
    retainTokens: compactionBudget.retainTokens,
    reservedOutputTokens: compactionBudget.reservedOutputTokens,
    // A closed enum, never free text — this line has to be safe to ship.
    limitSource: compactionBudget.limitSource,
  });

  // Compaction, wired (plan §3.2-6). Built here because every input is
  // turn-scoped: the conversation's own system prompt and tools (the prefix the
  // summary call must reuse), the `(source, model)` summary key, and the epoch a
  // cached summary has to match.
  const compaction = createTurnCompactionHooks({
    logger: ports.logger,
    instructions: prepared.value.instructions,
    tools,
    modelId: prepared.value.modelId,
    runId,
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
    options: {
      ...compactionOptionsFor(compactionBudget),
      ...(options.compaction?.pruner ? { pruner: options.compaction.pruner } : {}),
    },
    provider: () => describedProvider,
    // Summarization runs as a background CompactTask (see `compaction-task.ts`)
    // so the interactive turn never waits on it. The overflow arm still blocks:
    // there, the provider has already refused the request.
    scheduler: options.compactionScheduler ?? compactionTasks,
  });

  if (!checkpoint) {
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
      provider: describedProvider,
      instructions: prepared.value.instructions,
      instructionFragments: prepared.value.instructionFragments,
      runtimeContext: prepared.value.identity,
      toolDefinitionHash,
      // Per-model, resolved once and frozen into the checkpoint so a resumed run
      // keeps the ceiling it started with even if the catalog later changes.
      maxOutputTokens: options.maxOutputTokens ?? resolveMaxOutputTokens(describedProvider),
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
    const resumeUiMessage = approvalResumeUiMessage(currentCheckpoint);
    // Approval replay settles existing calls without spending a model step.
    if (!resumeUiMessage && modelStepCount(currentCheckpoint.steps) >= currentCheckpoint.maxSteps) {
      return err(safeTurnError('step_limit_exceeded'));
    }

    let stepResult: ModelStepResult | undefined;
    let completedAttempt: ModelAttempt | undefined;
    // Set when a provider-confirmed context overflow was recovered by a
    // compaction that PROVABLY shrank the surface, so this step is dispatched
    // again from the smaller checkpoint with a fresh attempt budget.
    let overflowRecovered = false;
    const approvalResumeGeneration = resumeUiMessage ? currentCheckpoint.generation : null;
    // Whether THIS dispatch is the resume EXPECTED to end the turn on a
    // yielding tool (turn-yield.ts): the approved call settles during the SDK's
    // resume replay, attributed to the suspended step in history, so the
    // resumed step's own toolCalls stay empty and the live yield predicate
    // below can never see it. Decided pre-dispatch from the same messages the
    // runner reads to ARM its generation suppression, so the two seams agree;
    // whether the card then actually settled is re-read post-step, below.
    const resumeYieldArmed =
      resumeUiMessage !== undefined && resumeYieldsTurnToUser(currentCheckpoint.messages);
    // W4 §3.2-4: the rung this step is dispatching on. It is the checkpoint's
    // own provider — the pinned source — until a source fallback moves it, and
    // it is a STEP-LOCAL variable rather than a checkpoint edit because the
    // durability adapter validates a retry checkpoint BY HASH: the checkpoint
    // handed to `advanceGenerationAndReset` has to stay byte-identical to the
    // stored one. The rung becomes durable on the next commit, where
    // `buildCheckpoint` writes it as the checkpoint's provider — so the step
    // AFTER a fallback starts where the fallback left off, and a resumed run
    // reads the same rung out of storage.
    let fallbackProvider: ProviderDescriptor | null = null;
    let dispatchProvider: ProviderDescriptor = currentCheckpoint.provider;
    let attemptedProviders: readonly ProviderDispatchRef[] = [];
    for (let dispatch = 0; dispatch < maxAttempts.value; dispatch += 1) {
      const beforeDispatch = await checkCancellation(ports);
      if (beforeDispatch) return ok(beforeDispatch);
      // Re-read every attempt: a generation advance replaces `currentCheckpoint`
      // with a freshly parsed object, so a rung held by reference would go stale.
      dispatchProvider = fallbackProvider ?? currentCheckpoint.provider;
      attemptedProviders = appendDispatchRef(attemptedProviders, dispatchProvider);
      const attempt = await ports.turnDurability.beginModelAttempt({
        runId,
        generation: currentCheckpoint.generation,
        stepIndex: currentCheckpoint.stepIndex,
        inputHash: currentCheckpoint.inputHash,
        // Named only when it DIFFERS from the checkpoint, so an adapter that
        // ignores it is wrong about nothing until a fallback actually happens.
        ...(fallbackProvider === null ? {} : { provider: fallbackProvider }),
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
            provider: dispatchProvider,
            instructions: currentCheckpoint.instructions,
            toolDefinitionHash: currentCheckpoint.toolDefinitionHash,
            ...(ports.turnDurability.observeModelUsage
              ? {
                  observeUsage: ports.turnDurability.observeModelUsage.bind(
                    ports.turnDurability,
                    attempt.attemptId
                  ),
                }
              : {}),
            ...(currentCheckpoint.instructionFragments
              ? { instructionFragments: currentCheckpoint.instructionFragments }
              : {}),
            messages: currentCheckpoint.messages,
            priorSteps: currentCheckpoint.steps,
            maxSteps: currentCheckpoint.maxSteps,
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
        // Only our local guard can take this path. A provider exception with
        // the same name or message must never supply trusted diagnostics.
        if (cause instanceof ModelUsageFragmentLimitError) {
          const error: RunAgentTurnError = {
            ...safeTurnError('model_usage_fragment_limit'),
            fragmentLimit: cause.diagnostics,
          };
          await ports.turnDurability.interruptModelAttempt({
            attemptId: attempt.attemptId,
            reason: error.message,
            certainty: 'pre_acceptance',
            billing: { status: 'none' },
          });
          return err(error);
        }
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
        // Which of the runner's failures this was. The runner throws three
        // genuinely different things into this one catch — a durable chunk the
        // run's own stream refused (`partial`), the inactivity watchdog, and
        // anything else the provider stream did (`unknown`) — and every one of
        // them used to reach the attempt row as the same sentence. The outcome
        // is untouched by the classification: it only records WHY.
        const interruptionCause = classifyModelInterruption({
          cause,
          certainty: reportedFailure.certainty,
          modelOutputStreamed: modelContentStreamed,
        });
        const modelFailure = withInterruption(
          preAcceptanceRejection
            ? new ModelDispatchError('pre_acceptance', reportedFailure.message, cause)
            : reportedFailure,
          interruptionCause
        );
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
            interruption: interruptionCause,
            refusalDetail: durableChunkRefusalDetail(cause),
          }),
          certainty: modelFailure.certainty,
          billing: modelFailure.billing,
        };
        reportModelInterruption(ports.logger, {
          runId,
          attemptId: attempt.attemptId,
          failure: modelFailure,
          duringCallCancellation: duringCallCancellation !== null,
        });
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
          modelId: dispatchProvider.modelId,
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
            modelId: dispatchProvider.modelId,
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
          // R21: the one redacted line that says WHY a run ended unknown.
          reportProviderStreamFailure(ports.logger, {
            runId,
            attemptId: attempt.attemptId,
            provider: dispatchProvider,
            failure: modelFailure,
          });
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
        // which is why this arm sits AHEAD of the attempt-exhaustion check
        // below rather than behind it. A step whose dispatch budget is spent can
        // still be worth sending once more if the request itself got smaller.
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
        // W4 §3.2-4, at the SAME seam and strictly inside it: a rate limit is
        // the one failure whose remedy can be a different source rather than a
        // longer wait. The consultation happens BEFORE the abort branch below
        // on purpose — a provider that answers "come back in four hours"
        // produces `wait_too_long`, and that is precisely the case a fallback
        // exists for. It cannot widen anything: `sourceFailoverEligibility`
        // re-applies `isSafeToRetry` and the unknown-spend refusal, and
        // `fallbackIsLegal` on the far side narrows again to `pre_acceptance`.
        const failover = await consultSourceFailover({
          port: ports.sourceFailover,
          decision: recovery,
          failure: {
            runId,
            agentId: turn.agentId,
            attemptId: attempt.attemptId,
            attemptNumber: attempt.attemptNumber,
            stepIndex: currentCheckpoint.stepIndex,
            generation: currentCheckpoint.generation,
            provider: dispatchProvider,
            attempted: attemptedProviders,
          },
        });
        if (failover.kind !== 'declined') {
          ports.logger.warn('model source failover', {
            runId,
            ...safeLogContext(sourceFailoverLogReason(failover)),
          });
        }
        if (failover.kind === 'fallback') {
          // A fallback is a NEW durable attempt on the FALLBACK source, not a
          // retry of the frozen one — so no backoff: the wait was the frozen
          // source's window, and the rung we are moving to does not share it.
          fallbackProvider = failover.target.provider;
          currentCheckpoint = await ports.turnDurability.advanceGenerationAndReset({
            checkpoint: currentCheckpoint,
            reason: 'retry',
          });
          continue;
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

    const steps = settleReplayedToolSteps(
      stepResult.approvalReplay
        ? currentCheckpoint.steps
        : [...currentCheckpoint.steps, stepResult.step],
      [...currentCheckpoint.messages, ...stepResult.responseMessages]
    );
    // A resumed approval CONTINUED the suspended assistant message (see
    // ModelStepInput.resumeUiMessage), so its completed snapshot supersedes that
    // message instead of appending a second copy of it — and, since D-63,
    // whatever the model wrote AFTER the gate is split off as the next message
    // of the turn rather than merged into the one that asked for permission.
    const resumedMessage = stepResult.uiMessages[0];
    const uiMessages =
      resumeUiMessage !== undefined && resumedMessage !== undefined
        ? resumedAssistantMessages({
            priorMessages: currentCheckpoint.uiMessages,
            seed: resumeUiMessage,
            resumed: resumedMessage,
            postResumeMessageId: await postResumeAssistantMessageId({
              runId,
              stepIndex: currentCheckpoint.stepIndex,
            }),
          })
        : [...currentCheckpoint.uiMessages, ...stepResult.uiMessages];
    const messages = [...currentCheckpoint.messages, ...stepResult.responseMessages];
    const execution: TurnExecutionResult = {
      uiMessages,
      steps,
      finishReason: stepResult.finishReason,
    };
    const pendingSuspension =
      (await ports.suspension?.getSuspension()) ?? stepResult.suspension ?? null;
    // Re-read after replay: only a genuine question result yields. A settled
    // error instead returns to the model after the shared guard and commit.
    const resumeYieldSettled = resumeYieldArmed && resumeYieldsTurnToUser(messages);
    const unresolvedToolFailure = !pendingSuspension && liveToolStepHasFailure(stepResult);
    // A resolved `ask_user` call is a deliberate yield to the user
    // (turn-yield.ts): the turn is COMPLETE, not mid-flight, so it is exempt
    // from the step limit below and its checkpoint records finish reason
    // `stop`. Only a healthy step yields — a suspended or failed call produced
    // no card and keeps its ordinary outcome. The yield arrives one of two
    // ways: LIVE, visible in the step's own resolved calls — the SAME predicate
    // the runner has already sealed the run's message from, so the durable
    // terminal this checkpoint asks for is legal — or on an APPROVAL RESUME,
    // where the approved call settled into prior history during the SDK's
    // replay, the runner suppressed the provider generation, and the step comes
    // back as a replay-only tool step this classification makes terminal.
    const yieldedToUser =
      !pendingSuspension &&
      !unresolvedToolFailure &&
      (stepResult.approvalReplay
        ? resumeYieldSettled
        : stepResult.finishReason === 'tool-calls'
          ? liveStepYieldsTurnToUser(stepResult)
          : stepResult.finishReason === 'stop' && resumeYieldSettled);
    const reachedStepLimit =
      stepResult.finishReason === 'tool-calls' &&
      !pendingSuspension &&
      !unresolvedToolFailure &&
      !yieldedToUser &&
      modelStepCount(steps) >= currentCheckpoint.maxSteps;
    // Not consulted for a step that is already terminal for another reason: a
    // suspended approval reports no text and calls nothing, and reading it as
    // "the model said nothing" would log the wrong cause for a healthy pause.
    // A yielded step is exempt the same way: the turn is deliberately over, so
    // there is no continuation for the guards to protect — and a yielding
    // RESUME is empty BY DESIGN (the runner suppressed the generation), which
    // the empty-response guard must not misread as a stuck model.
    const guardTrip =
      pendingSuspension || unresolvedToolFailure || yieldedToUser
        ? null
        : turnGuards.observe(
            stepResult,
            `${dispatchProvider.modelId}|${stepResult.finishReason}`,
            steps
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
      ? safeTurnError('tool_calls_unresolved')
      : reachedStepLimit && guardTrip?.kind !== 'tool_failures_exceeded'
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
      provider: dispatchProvider,
      instructions: currentCheckpoint.instructions,
      ...(currentCheckpoint.instructionFragments
        ? { instructionFragments: currentCheckpoint.instructionFragments }
        : {}),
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
      // A yielded turn is durably terminal as `stop` — the honest description
      // (complete, nothing failed), and the one a repaired checkpoint settles
      // as completed rather than as the step-limit shape `tool-calls` maps to.
      ...(!durableStepError &&
      !pendingSuspension &&
      (stepResult.finishReason !== 'tool-calls' || yieldedToUser)
        ? { terminalFinishReason: yieldedToUser ? 'stop' : stepResult.finishReason }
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
      // The step ran and may have billed, but its outcome could not be made
      // durable: outcome-unknown is the honest verdict. Named here because a
      // refused commit used to vanish into that verdict with no trace at all —
      // the first landing of the ask_user yield parked every question run this
      // way, and nothing said why.
      ports.logger.error('model attempt commit was refused', {
        runId,
        ...safeLogContext('model_attempt_commit_refused'),
      });
      return err(safeTurnError('model_outcome_unknown'));
    }
    await settleModelAttemptUsage({
      turn,
      ports,
      runId,
      modelId: dispatchProvider.modelId,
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
        modelId: dispatchProvider.modelId,
        stream: execution,
        suspension: pendingSuspension,
        capabilityEpoch,
      });
    }

    // Only the two non-failing finish reasons can reach here: `durableStepError`
    // returned above for every other one, from the SAME classification the
    // commit above already made durable. A yielded step (`tool-calls` whose
    // resolved call was a deliberate question to the user) finalizes instead of
    // continuing — the same terminality its checkpoint above already recorded.
    if (stepResult.finishReason === 'tool-calls' && !yieldedToUser) {
      currentCheckpoint = nextCheckpoint;
      continue;
    }
    return finalizeAgentTurn({
      turn,
      ports,
      runId,
      modelId: dispatchProvider.modelId,
      stream: execution,
      capabilityEpoch,
    });
  }
}
