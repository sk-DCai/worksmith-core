// RD-1's table: the one rule for what follows a model step. Every row names
// the site it came from (file:line, from run-2026-09-24/evidence/RD-1/decision-map.md).
// Shared by next-after-step.test.ts (the rule alone) and
// next-after-step-adoption.test.ts (RD-2: each row through the real runner and
// loop); moved here verbatim from next-after-step.test.ts.
// Citations of turn-step-outcome.ts are to RD-1's map at 720716cc, where that file still existed.

import type {
  ApprovalReplayState,
  DispatchFailure,
  LiveStepState,
  NextAfterStep,
  nextAfterStep,
} from '../next-after-step.js';

export type Mark = 'agrees' | 'ruled' | 'unreachable today';

export const live = (overrides: Partial<LiveStepState> = {}): LiveStepState => ({
  kind: 'live-step',
  finishReason: 'tool-calls',
  suspension: null,
  toolCalls: 'all-succeeded',
  callsYieldingTool: false,
  toolFailureLimitReached: false,
  atStepLimit: false,
  contentGuard: null,
  judgedNoProgress: false,
  resumeYieldSettled: false,
  cancelRequested: false,
  ...overrides,
});

export const replay = (overrides: Partial<ApprovalReplayState> = {}): ApprovalReplayState => ({
  kind: 'approval-replay',
  suspension: null,
  toolCalls: 'all-succeeded',
  toolFailureLimitReached: false,
  atStepLimit: false,
  judgedNoProgress: false,
  resumeYieldSettled: false,
  cancelRequested: false,
  ...overrides,
});

export const failed = (failure: DispatchFailure, cancelRequested = false) =>
  ({ kind: 'dispatch-failed', failure, cancelRequested }) as const;

export const CONTINUE = { next: 'continue', seal: 'open' } as const;

export interface StepRuleRow {
  readonly site: string;
  readonly mark: Mark;
  readonly state: Parameters<typeof nextAfterStep>[0];
  readonly next: NextAfterStep;
}

export const STEP_RULE_TABLE: readonly StepRuleRow[] = [
  // Live steps.
  {
    site: 'loop run-agent-turn.ts:855-857; runner :902-906 leaves it open',
    mark: 'agrees',
    state: live(),
    next: CONTINUE,
  },
  {
    site: 'loop turn-step-outcome.ts:23,72-73; runner :890 seals error',
    mark: 'agrees',
    state: live({ toolCalls: 'unresolved' }),
    next: { next: 'fail', error: 'tool_calls_unresolved', seal: 'error' },
  },
  {
    site: 'no calls on a tool-calls finish: turn-checkpoint.ts:265-269 in both',
    mark: 'agrees',
    state: live({ toolCalls: 'none' }),
    next: { next: 'fail', error: 'tool_calls_unresolved', seal: 'error' },
  },
  {
    site: 'a settled error is feedback: turn-checkpoint.ts:264; loop continues',
    mark: 'agrees',
    state: live({ toolCalls: 'some-failed', callsYieldingTool: true }),
    next: CONTINUE,
  },
  {
    site: 'live yield: turn-yield.ts:114-124; runner :883,911 seals stop; loop :35-41',
    mark: 'agrees',
    state: live({ callsYieldingTool: true }),
    next: { next: 'yield', seal: 'stop' },
  },
  {
    site: 'a yield ignores the step limit: runner :895; loop :855',
    mark: 'agrees',
    state: live({ callsYieldingTool: true, atStepLimit: true }),
    next: { next: 'yield', seal: 'stop' },
  },
  {
    site: 'approval raised by the step: runner :875-877,970; loop :726-727,838-847',
    mark: 'agrees',
    state: live({ suspension: 'approval', toolCalls: 'unresolved' }),
    next: { next: 'suspend', suspension: 'approval', seal: 'open' },
  },
  {
    site: 'F-62 deferred sibling, no dispatch: runner :521-531',
    mark: 'agrees',
    state: live({ suspension: 'approval', toolCalls: 'none' }),
    next: { next: 'suspend', suspension: 'approval', seal: 'open' },
  },
  {
    site: 'suspension beats a failing finish: turn-step-outcome.ts:74-75',
    mark: 'agrees',
    state: live({ suspension: 'approval', finishReason: 'length' }),
    next: { next: 'suspend', suspension: 'approval', seal: 'provider' },
  },
  {
    site: 'normal answer: loop :859-866; the provider finish seals',
    mark: 'agrees',
    state: live({ finishReason: 'stop', toolCalls: 'none' }),
    next: { next: 'complete', seal: 'provider' },
  },
  {
    site: 'finishReasonError: turn-checkpoint.ts:227-243',
    mark: 'agrees',
    state: live({ finishReason: 'length', toolCalls: 'none' }),
    next: { next: 'fail', error: 'output_limit_exceeded', seal: 'provider' },
  },
  {
    site: 'finishReasonError: turn-checkpoint.ts:236-237',
    mark: 'agrees',
    state: live({ finishReason: 'content-filter', toolCalls: 'none' }),
    next: { next: 'fail', error: 'content_filtered', seal: 'provider' },
  },
  {
    site: 'finishReasonError default: turn-checkpoint.ts:238-241',
    mark: 'agrees',
    state: live({ finishReason: 'other', toolCalls: 'none' }),
    next: { next: 'fail', error: 'model_stream_failed', seal: 'provider' },
  },
  {
    site: 'three failures: runner :894 seals error; loop turn-guards.ts:136-138',
    mark: 'agrees',
    state: live({ toolCalls: 'all-failed', toolFailureLimitReached: true }),
    next: { next: 'fail', error: 'tool_failures_exceeded', seal: 'error' },
  },
  {
    site: 'three failures then an answer: loop turn-guards.ts:136; runner :903 skips',
    mark: 'agrees',
    state: live({ finishReason: 'stop', toolCalls: 'none', toolFailureLimitReached: true }),
    next: { next: 'fail', error: 'tool_failures_exceeded', seal: 'provider' },
  },
  {
    site: 'guard beats the finish: turn-guards.ts:161; turn-step-outcome.ts:76-78',
    mark: 'agrees',
    state: live({
      finishReason: 'length',
      toolCalls: 'none',
      contentGuard: 'empty_responses_exceeded',
    }),
    next: { next: 'fail', error: 'empty_responses_exceeded', seal: 'provider' },
  },
  {
    site: 'step limit: runner :895-898 seals error; loop :293-294 parks (RT-3)',
    mark: 'agrees',
    state: live({ atStepLimit: true }),
    next: { next: 'pause-at-step-limit', seal: 'error' },
  },
  {
    site: 'judge at the step limit: turn-step-outcome.ts:57-61; runner seals for the limit',
    mark: 'agrees',
    state: live({ atStepLimit: true, judgedNoProgress: true }),
    next: { next: 'fail', error: 'no_progress_judged', seal: 'error' },
  },
  {
    site: 'judge only on a continuing step: turn-step-outcome.ts:59',
    mark: 'agrees',
    state: live({ finishReason: 'stop', toolCalls: 'none', judgedNoProgress: true }),
    next: { next: 'complete', seal: 'provider' },
  },
  {
    site: 'cancel after commit: loop :836-837; a failure is returned first (:835)',
    mark: 'agrees',
    state: live({ cancelRequested: true }),
    next: { next: 'cancelled', after: CONTINUE },
  },
  {
    site: 'a failing step keeps its failure under cancel: loop :835',
    mark: 'agrees',
    state: live({ toolCalls: 'unresolved', cancelRequested: true }),
    next: { next: 'fail', error: 'tool_calls_unresolved', seal: 'error' },
  },
  {
    site: 'loop-only stop-yield branch: turn-step-outcome.ts:42 (dead with the real runner)',
    mark: 'agrees',
    state: live({ finishReason: 'stop', toolCalls: 'none', resumeYieldSettled: true }),
    next: { next: 'yield', seal: 'provider' },
  },
  // Where the runner and the loop differed: ruled in CL-1132 (D1) or unreachable (D3, D4).
  {
    site: 'D1 repetition on a tool step: the loop fails and seals the message the runner left open (CL-1132)',
    mark: 'ruled',
    state: live({ contentGuard: 'repetition_detected' }),
    next: { next: 'fail', error: 'repetition_detected', seal: 'error' },
  },
  {
    site: 'D1 judge on a tool step: the loop fails and seals the message the runner left open (CL-1132)',
    mark: 'ruled',
    state: live({ judgedNoProgress: true }),
    next: { next: 'fail', error: 'no_progress_judged', seal: 'error' },
  },
  {
    site: 'D3 port suspension on a yielding step: loop suspends; runner sealed stop',
    mark: 'unreachable today',
    state: live({ suspension: 'user_input', callsYieldingTool: true }),
    next: { next: 'suspend', suspension: 'user_input', seal: 'open' },
  },
  {
    site: 'D4 yield with the failure budget spent: loop yields; runner seals error',
    mark: 'unreachable today',
    state: live({ callsYieldingTool: true, toolFailureLimitReached: true }),
    next: { next: 'yield', seal: 'stop' },
  },
  // Approval replays.
  {
    site: 'replay settles, no yield: runner :861-869; loop :855-857',
    mark: 'agrees',
    state: replay(),
    next: CONTINUE,
  },
  {
    site: 'replay yield: runner :881-882 seals stop; loop :38-39,313-314,730',
    mark: 'agrees',
    state: replay({ resumeYieldSettled: true }),
    next: { next: 'yield', seal: 'stop' },
  },
  {
    site: 'replay with nothing settled: runner :890-892; loop :23',
    mark: 'agrees',
    state: replay({ toolCalls: 'none' }),
    next: { next: 'fail', error: 'tool_calls_unresolved', seal: 'error' },
  },
  {
    site: 'replay spends the failure budget: runner :894; turn-guards.ts:136',
    mark: 'agrees',
    state: replay({ toolCalls: 'all-failed', toolFailureLimitReached: true }),
    next: { next: 'fail', error: 'tool_failures_exceeded', seal: 'error' },
  },
  {
    site: 'replay at the step limit: runner :895-898; loop :293',
    mark: 'agrees',
    state: replay({ atStepLimit: true }),
    next: { next: 'pause-at-step-limit', seal: 'error' },
  },
  {
    site: 'D1 judge on a replay: ruled as a tool step (CL-1132), never reached: progress-judge.ts:184-186 skips replays (CX-963)',
    mark: 'unreachable today',
    state: replay({ judgedNoProgress: true }),
    next: { next: 'fail', error: 'no_progress_judged', seal: 'error' },
  },
  // Failed dispatches: the loop's catch, run-agent-turn.ts:424-534.
  {
    site: 'fragment limit before cancel: loop :427-439',
    mark: 'agrees',
    state: failed({ cause: 'usage-fragment-limit' }, true),
    next: { next: 'fail', error: 'model_usage_fragment_limit' },
  },
  {
    site: 'cancel during the call: loop :440,503',
    mark: 'agrees',
    state: failed({ cause: 'stall', turnError: 'model_stream_failed' }, true),
    next: { next: 'cancelled' },
  },
  {
    site: 'interrupted delivery: loop :504',
    mark: 'agrees',
    state: failed({ cause: 'interrupted-delivery' }),
    next: { next: 'uncertain' },
  },
  {
    site: 'ambiguous effect: loop :505-518',
    mark: 'agrees',
    state: failed({ cause: 'ambiguous-effect' }),
    next: { next: 'suspend', suspension: 'ambiguous_effect' },
  },
  {
    site: 'tool lifecycle or conflict: loop :519-524',
    mark: 'agrees',
    state: failed({ cause: 'tool-lifecycle' }),
    next: { next: 'fail', error: 'tool_lifecycle_failed' },
  },
  {
    site: 'stall off a resend-safe route: loop :482-492,527; failed-dispatch.ts:78',
    mark: 'agrees',
    state: failed({ cause: 'stall', turnError: 'model_stream_failed' }),
    next: { next: 'fail', error: 'model_stream_failed' },
  },
  {
    site: 'stall after a tool call started: failed-dispatch.ts:79; loop :527',
    mark: 'agrees',
    state: failed({ cause: 'stall', turnError: 'model_outcome_unknown' }),
    next: { next: 'uncertain' },
  },
  {
    site: 'stall before any tool call: failed-dispatch.ts:79; loop :527',
    mark: 'agrees',
    state: failed({ cause: 'stall', turnError: 'model_unreachable' }),
    next: { next: 'fail', error: 'model_unreachable' },
  },
  {
    site: 'spend refusal: loop :532-534',
    mark: 'agrees',
    state: failed({ cause: 'spend-refused', turnError: 'spend_ceiling_reached' }),
    next: { next: 'fail', error: 'spend_ceiling_reached' },
  },
  {
    site: 'everything else goes to the recovery policy: loop :535-689',
    mark: 'agrees',
    state: failed({ cause: 'other' }),
    next: { next: 'recover' },
  },
];
