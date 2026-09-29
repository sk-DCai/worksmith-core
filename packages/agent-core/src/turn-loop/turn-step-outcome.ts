import { safeTurnError } from './safe-errors.js';
import { finishReasonError, liveToolStepHasFailure } from './turn-checkpoint.js';
import type { TurnGuards } from './turn-guards.js';
import { liveStepYieldsTurnToUser } from './turn-yield.js';
import type { ModelStepResult, RunAgentTurnError, StepSnapshot, SuspensionInfo } from './types.js';

/** Classify a completed step before its outcome is committed. */
export async function classifyCompletedStep({
  stepResult,
  steps,
  pendingSuspension,
  resumeYieldSettled,
  modelId,
  turnGuards,
}: {
  readonly stepResult: ModelStepResult;
  readonly steps: readonly StepSnapshot[];
  readonly pendingSuspension: SuspensionInfo | null;
  readonly resumeYieldSettled: boolean;
  readonly modelId: string;
  readonly turnGuards: TurnGuards;
}) {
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
  // Not consulted for a step that is already terminal for another reason: a
  // suspended approval reports no text and calls nothing, and reading it as
  // "the model said nothing" would log the wrong cause for a healthy pause.
  // A yielded step is exempt the same way: the turn is deliberately over, so
  // there is no continuation for the guards to protect — and a yielding
  // RESUME is empty BY DESIGN (the runner suppressed the generation), which
  // the empty-response guard must not misread as a stuck model.
  const terminalAnyway = pendingSuspension || unresolvedToolFailure || yieldedToUser;
  const observedTrip = terminalAnyway
    ? null
    : turnGuards.observe(stepResult, `${modelId}|${stepResult.finishReason}`, steps);
  // JEV-DECIDE-1: only a step that would CONTINUE the turn is judged, and only
  // when no guard already stopped it. The judge can end the turn; it can never
  // keep a stopped one going.
  const guardTrip =
    observedTrip ??
    (!terminalAnyway && stepResult.finishReason === 'tool-calls'
      ? ((await turnGuards.judgeProgress?.(stepResult, steps)) ?? null)
      : null);
  // Every reason this step is terminal-and-bad, decided BEFORE the commit.
  // A suspension is not a failure, so it wins over the finish reason; the two
  // tool-calls shapes keep their more specific kinds. What must never happen
  // again is a failing finish reason reaching the commit as a plain terminal
  // finish, because that writes the run `completed` (F-22).
  //
  // RT-3: reaching the step limit is NOT one of them. The limit's last step
  // commits like any other, so its tool results are durable, and the loop's
  // step-limit check then ends the run segment, which the runtime parks
  // resumable (`step_limit_reached`) instead of failing it.
  const durableStepError: RunAgentTurnError | undefined = unresolvedToolFailure
    ? safeTurnError('tool_calls_unresolved')
    : pendingSuspension
      ? undefined
      : guardTrip
        ? safeTurnError(guardTrip.kind)
        : (finishReasonError(stepResult.finishReason) ?? undefined);
  return { yieldedToUser, guardTrip, durableStepError };
}
