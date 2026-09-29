import type { ModelMessage } from 'ai';

import { err, ok, type Result } from '../shared/result.js';
import { postResumeAssistantMessageId } from './assistant-message-id.js';
import {
  ATTEMPT_SPEND_REFUSAL_TURN_ERROR,
  isAttemptSpendRefusedError,
} from './attempt-spend-checkpoint.js';
import { createTurnCompaction } from './boundary-compaction.js';
import { type CapabilityEpoch, capabilityEpochTracker } from './capability-epoch.js';
import { compactionOptionsFor, resolveCompactionBudget } from './compaction-budget.js';
import { compactionTasks } from './compaction-task.js';
import { classifyFailedDispatch, stallTurnErrorKind } from './failed-dispatch.js';
import {
  AmbiguousToolEffectError,
  InterruptedToolDeliveryError,
  ToolLifecycleFailureError,
  ToolOperationConflictError,
} from './in-memory-tool-lifecycle.js';
import {
  durableChunkRefusalDetail,
  isModelStreamStallError,
  isSafeToRetry,
} from './model-dispatch-error.js';
import { reportModelInterruption, reportProviderStreamFailure } from './model-failure-log.js';
import { resolveMaxOutputTokens } from './model-output-limits.js';
import { sanitizeModelStepResult } from './model-step-sanitizer.js';
import { ModelUsageFragmentLimitError } from './model-usage-observation.js';
import { isModelContentChunk } from './pre-acceptance-rejection.js';
import { selectTaskActiveToolNames } from './prepare-task-step.js';
import { classifyRecovery } from './recovery-policy.js';
import { takeRelayedMessages } from './relayed-messages.js';
import { adoptResumeTools } from './resume-tool-drift.js';
import { resumedAssistantMessages } from './resumed-assistant-messages.js';
import { routedDispatch, sealedMessages } from './routing-directive.js';
import {
  DEFAULT_DIGEST_LIMIT,
  DEFAULT_MAX_MODEL_ATTEMPTS,
  DEFAULT_MAX_OVERFLOW_RETRIES,
  DEFAULT_MAX_STEPS,
  type RunAgentTurnOptions,
} from './run-agent-turn-options.js';
import { invalidTurn, safeLogContext, safeTurnError } from './safe-errors.js';
import {
  appendDispatchRef,
  consultSourceFailover,
  sourceFailoverLogReason,
} from './source-failover.js';
import { modelStepCount, settleReplayedToolSteps } from './tool-step-outcome.js';
import { ATTENDED_TRANSPORT_RETRY_BUDGET_MS, createTransportRetry } from './transport-retry.js';
import { approvalResumeUiMessage, resumeApprovalIfResolved } from './turn-approval-resume.js';
import {
  buildCheckpoint,
  describeProvider,
  fingerprintTools,
  positiveOption,
} from './turn-checkpoint.js';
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
import { classifyCompletedStep } from './turn-step-outcome.js';
import { resumeYieldsTurnToUser } from './turn-yield.js';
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

export async function runAgentTurn(
  rawInput: RunAgentTurnInput,
  ports: RunAgentTurnPorts,
  options: RunAgentTurnOptions = {}
): Promise<Result<RunAgentTurnResult, RunAgentTurnError>> {
  const parsed = RunAgentTurnInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return err(invalidTurn(ports.logger, 'turn_input_invalid'));
  }
  const turn = parsed.data;
  const now = options.now ?? Date.now;
  const maxSteps = positiveOption(options.maxSteps, DEFAULT_MAX_STEPS, ports.logger);
  if (!maxSteps.ok) return maxSteps;
  const maxAttempts = positiveOption(
    options.maxModelAttempts,
    DEFAULT_MAX_MODEL_ATTEMPTS,
    ports.logger
  );
  if (!maxAttempts.ok) return maxAttempts;
  const maxOverflowRetries = positiveOption(
    options.maxOverflowRetries,
    DEFAULT_MAX_OVERFLOW_RETRIES,
    ports.logger
  );
  if (!maxOverflowRetries.ok) return maxOverflowRetries;
  const transportBudgetMs = options.transportRetryBudgetMs ?? ATTENDED_TRANSPORT_RETRY_BUDGET_MS;
  const runId = ports.runtimeMetadata.getRunId();
  if (turn.agentRunId !== runId) {
    return err(invalidTurn(ports.logger, 'run_id_mismatch'));
  }

  // Durable state is loaded and running attempts are recovered before any
  // mutable history, memory, prompt, model-routing, or tool preparation.
  const resumed = await ports.turnDurability.resumeRun(runId);
  let checkpoint = resumed.checkpoint;
  if (checkpoint && checkpoint.inputMessageId !== turn.inputMessageId) {
    return err(invalidTurn(ports.logger, 'input_message_mismatch'));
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
  // RESUME-TOOLS-1: a changed tool set is adopted only when no step is open;
  // from here on this process's tools, names and fingerprint are the ones used.
  const drift = adoptResumeTools(checkpoint, toolDefinitionHash, availableToolNames, ports.logger);
  if (!drift.ok) return drift;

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
  const compaction = createTurnCompaction({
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
    // L2-5: a step compacts only at a sub-task boundary (`atStep`), forced when
    // the next request would not fit, or on a provider overflow; never per step.
    scheduler: options.compactionScheduler ?? compactionTasks,
    ...(ports.taskState ? { taskState: ports.taskState } : {}),
    ...(ports.compactionLog ? { compactionLog: ports.compactionLog } : {}),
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
      capabilityEpoch,
    });
    if (!built.ok) return built;
    checkpoint = built.value;
    await ports.turnDurability.saveInitialCheckpoint(checkpoint);
  }

  const stepLimit = checkpoint.maxSteps * (1 + (options.stepAllowanceGrants ?? 0));
  const turnGuards = createTurnGuards({ judge: options.progressJudge, stepLimit, now });
  let currentCheckpoint: TurnCheckpoint = checkpoint;
  let overflowRetries = 0;
  while (true) {
    const cancelled = await checkCancellation(ports);
    if (cancelled) return ok(cancelled);
    currentCheckpoint = await takeRelayedMessages(ports.turnDurability, currentCheckpoint);
    const resumeUiMessage = approvalResumeUiMessage(currentCheckpoint);
    // Approval replay settles existing calls without spending a model step.
    if (!resumeUiMessage && modelStepCount(currentCheckpoint.steps) >= stepLimit) {
      return err(safeTurnError('step_limit_exceeded'));
    }

    let stepResult: ModelStepResult | undefined;
    let completedAttempt: ModelAttempt | undefined;
    // Set when a provider-confirmed context overflow was recovered by a
    // compaction that PROVABLY shrank the surface, so this step is dispatched
    // again from the smaller checkpoint with a fresh attempt budget.
    let overflowRecovered = false;
    const approvalResumeGeneration = resumeUiMessage ? currentCheckpoint.generation : null;
    // L1-7d: the stream generation already showing this step's settled prefix.
    const streamGeneration = currentCheckpoint.generation;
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
    const transportRetry = createTransportRetry({ budgetMs: transportBudgetMs, now });
    // L1-7c: set once a dispatch of this step was cut mid-reply and re-sent.
    let connectionDropNotice = false;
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
      let toolCallDispatched = false;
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
            toolDefinitionHash,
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
            ...routedDispatch(turn, currentCheckpoint, resumeUiMessage !== undefined),
            priorSteps: currentCheckpoint.steps,
            maxSteps: stepLimit,
            tools,
            activeTools: selectTaskActiveToolNames({ availableToolNames }),
            maxOutputTokens: currentCheckpoint.maxOutputTokens,
            runtimeContext: currentCheckpoint.runtimeContext,
            toolsContext: Object.fromEntries(
              Object.keys(tools).map((toolName) => [toolName, currentCheckpoint.runtimeContext])
            ),
            abortSignal: ports.cancellation.abortSignal,
            onToolExecutionStart: () => {
              toolCallDispatched = true;
            },
            ...(connectionDropNotice ? { connectionDropNotice: true as const } : {}),
            ...(currentCheckpoint.generation === streamGeneration
              ? {}
              : { settledUiMessages: currentCheckpoint.uiMessages }),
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
                  persistChunk: (chunk, written) => {
                    if (!written && isModelContentChunk(chunk)) modelContentStreamed = true;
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
        const { modelFailure, preAcceptanceRejection, interruptionCause } = classifyFailedDispatch({
          cause,
          delivered: interruptedDelivery || lifecycleFailure,
          dispatchRecorded,
          streamStalled,
          cancelled: duringCallCancellation !== null,
          modelContentStreamed,
        });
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
        const stallKind = streamStalled
          ? stallTurnErrorKind(dispatchProvider.providerId, toolCallDispatched)
          : undefined;
        if (stallKind === 'model_stream_failed' && !duringCallCancellation) {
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
        // RT-3: a watchdog fire is recovered from the checkpoint, never re-sent
        // here (`stallTurnErrorKind`); off a resend-safe route it fails the turn.
        if (stallKind) return err(safeTurnError(stallKind));
        // A refused reservation is a workspace DECISION, and nothing about it
        // changes inside this run: a retry would only mint a second refused
        // attempt and a second identical row. Stop here, under the kind that
        // names the remedy — the ceiling, the stop switch, or the price.
        if (spendRefusal !== undefined) {
          return err(safeTurnError(ATTEMPT_SPEND_REFUSAL_TURN_ERROR[spendRefusal]));
        }
        // L1-7b: an own-key or local dispatch cut in its transport is re-sent
        // after a wait, on its own time budget rather than the step's attempts
        // (`transport-retry.ts`). THE ONE DECISION POINT for L1-7c: a cut after
        // the reply started is resend-safe only while no tool call of this step
        // was dispatched (no tool execute started, so no effect intent exists).
        const transport = transportRetry.next({
          cause,
          providerId: dispatchProvider.providerId,
          modelContentStreamed,
          toolCallDispatched,
        });
        if (transport.kind === 'exhausted') return err(safeTurnError('model_unreachable'));
        if (transport.kind === 'retry') {
          connectionDropNotice ||= modelContentStreamed;
          await waitForBackoff(transport.delayMs, ports.cancellation.abortSignal);
          currentCheckpoint = await ports.turnDurability.advanceGenerationAndReset({
            checkpoint: currentCheckpoint,
            reason: 'retry',
          });
          dispatch -= 1;
          continue;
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
    const messages = sealedMessages(turn, currentCheckpoint, stepResult, resumeUiMessage);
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
    const { yieldedToUser, guardTrip, durableStepError } = await classifyCompletedStep({
      stepResult,
      steps,
      pendingSuspension,
      resumeYieldSettled,
      modelId: dispatchProvider.modelId,
      turnGuards,
    });
    if (guardTrip) {
      ports.logger.warn('turn guard tripped', {
        runId,
        stepIndex: currentCheckpoint.stepIndex,
        ...safeLogContext(guardTrip.reasonCode),
      });
    }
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
      toolDefinitionHash,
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
      hooks: compaction.atStep(stepResult, currentCheckpoint.stepIndex),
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
    await compaction.recordCommitted();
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
