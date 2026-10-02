// RD-2: every row of the rule's table, through the REAL step runner
// (`createAiSdkModelStepRunner` + `streamText` over a mock model) and the REAL
// turn loop (`runAgentTurn` with the in-memory durability, which refuses a
// terminal checkpoint while the run's message is open).
//
// For each row a driver takes each layer to the row's state and the test checks
// that layer's decision against the rule:
//  - the RUNNER: the seal it wrote while the row's step ran equals the rule's
//    seal for what the runner can see (no guards, judge, cancellation or
//    suspension port: `runner-step-state.ts`);
//  - the LOOP: the committed checkpoint's ending and the turn's next move equal
//    the rule's answer for the full state, and the seal at the commit equals the
//    rule's (RUN-END-1 closes a message the runner left open on an error).
// A fake runner stands in only for a failed dispatch or a step the real runner
// cannot produce. A row a layer cannot reach says why, and the last test fails
// if any row has neither a driver nor a reason for either layer.
// Content is everyday business: a cleaning firm's bookings and invoices.

import { simulateReadableStream, type ToolSet, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { buildAskUserTools } from '../../tools/ask-user/ask-user-tools.js';
import {
  createAiSdkModelStepRunner,
  type ToolApprovalQuery,
  type ToolApprovalStatusValue,
} from '../ai-sdk-model-step-runner.js';
import { AttemptSpendRefusedError } from '../attempt-spend-checkpoint.js';
import { createInMemoryApprovalResolution } from '../in-memory-approval-resolution.js';
import {
  AmbiguousToolEffectError,
  createInMemoryToolLifecycle,
  InterruptedToolDeliveryError,
  ToolLifecycleFailureError,
} from '../in-memory-tool-lifecycle.js';
import {
  createInMemoryTurnDurability,
  type InMemoryChunkRecord,
  type InMemoryTurnDurability,
} from '../in-memory-turn-durability.js';
import { ModelDispatchError, ModelStreamStallError } from '../model-dispatch-error.js';
import { ModelUsageFragmentLimitError } from '../model-usage-observation.js';
import {
  type CompletedStepState,
  type NextAfterStep,
  stepDisposition,
} from '../next-after-step.js';
import type { ProgressJudge, ProgressTrigger } from '../progress-judge.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type {
  ModelStepInput,
  ModelStepResult,
  ModelStepRunner,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  ToolOperation,
} from '../types.js';
import { STEP_RULE_TABLE, type StepRuleRow } from './next-after-step-table.js';

// ── The rig ─────────────────────────────────────────────────────────────────

const MODEL_ID = 'test/model';

type ScriptFinish = 'tool-calls' | 'stop' | 'length' | 'content-filter' | 'other';

/** One scripted provider generation. */
interface ScriptedStep {
  readonly text?: string;
  readonly calls?: readonly { readonly toolName: string; readonly input: unknown }[];
  /** A finish other than the one the calls imply. */
  readonly finish?: ScriptFinish;
  readonly outputTokens?: number;
}

function streamFor(step: ScriptedStep, generation: number) {
  const calls = step.calls ?? [];
  const outputTokens = step.outputTokens ?? 4;
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        ...(step.text === undefined
          ? []
          : [
              { type: 'text-start' as const, id: `text-${String(generation)}` },
              { type: 'text-delta' as const, id: `text-${String(generation)}`, delta: step.text },
              { type: 'text-end' as const, id: `text-${String(generation)}` },
            ]),
        ...calls.map((call, index) => ({
          type: 'tool-call' as const,
          toolCallId: `call-${String(generation)}-${String(index)}`,
          toolName: call.toolName,
          input: JSON.stringify(call.input),
        })),
        {
          type: 'finish' as const,
          finishReason: {
            unified: step.finish ?? (calls.length > 0 ? 'tool-calls' : 'stop'),
            raw: undefined,
          },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: outputTokens, text: outputTokens, reasoning: undefined },
          },
        },
      ],
    }),
  };
}

const BOOKING = { customer: 'Harbour Cafe', date: '2026-10-06' } as const;
const INVOICE = { customer: 'Harbour Cafe', amount: '180.00' } as const;
const lookup = { toolName: 'check_booking', input: BOOKING } as const;
const invoice = { toolName: 'send_invoice', input: INVOICE } as const;
const question = {
  toolName: 'ask_user',
  input: { prompt: 'Morning or afternoon?', options: [{ label: '09:00' }, { label: '14:00' }] },
} as const;
const answer = (text = 'The Harbour Cafe deep clean is booked for 09:00 on Tuesday.') => ({
  text,
});
/** Each dated look-up is new work, so neither the guard nor the judge sees a loop. */
const datedLookup = (generation: number) => ({
  calls: [
    {
      toolName: 'check_booking',
      input: { customer: 'Harbour Cafe', date: `2026-10-0${String(generation)}` },
    },
  ],
});
// Long enough (at least 120 characters) for the cross-step repetition detector.
const SAME_PREAMBLE =
  'Checking the booking calendar for the Harbour Cafe deep clean on Tuesday 6 October, so I can offer the customer a morning or an afternoon slot.';

/** The firm's tools: a booking look-up, an invoice, and the question card. */
function firmTools(options: { readonly failing?: readonly string[] } = {}): ToolSet {
  const failing = new Set(options.failing ?? []);
  const schema = z.object({ customer: z.string() }).passthrough();
  const run = (name: string, value: object) => async () => {
    if (failing.has(name)) throw new Error(`${name} unavailable`);
    return { ok: true as const, ...value };
  };
  return {
    check_booking: tool({
      description: 'Look up free cleaning slots for a customer on a date.',
      inputSchema: schema,
      execute: run('check_booking', { freeSlots: ['09:00', '14:00'] }),
    }),
    send_invoice: tool({
      description: 'Send the customer an invoice.',
      inputSchema: schema,
      execute: run('send_invoice', { invoiceId: 'INV-1042' }),
    }),
    ...buildAskUserTools(),
  };
}

function baseInput(): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'Book the Harbour Cafe for a deep clean next Tuesday and invoice them.',
    hasAttachments: false,
    modelId: MODEL_ID,
    agentRunId: 'run-1',
  };
}

function basePorts(overrides: Partial<RunAgentTurnPorts>): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => ({}) },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: { runModelStep: async () => Promise.reject(new Error('unused')) },
    providerDescriptor: {
      describe: async ({ modelId }) => ({
        providerId: 'openai',
        modelId,
        keyReference: 'keychain:provider:test',
        options: {},
      }),
    },
    turnDurability: createInMemoryTurnDurability(),
    toolLifecycle: createInMemoryToolLifecycle(),
    runtimeMetadata: { getRunId: () => 'run-1' },
    modelRouting: {
      defaultModelByTask: {
        chat: MODEL_ID,
        plan: MODEL_ID,
        summary: MODEL_ID,
        tool_assist: MODEL_ID,
      },
      candidateModelIds: [MODEL_ID],
      capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
    },
    cancellation: {
      abortSignal: new AbortController().signal,
      isCancelled: async () => false,
      getReason: async () => null,
    },
    memoryRead: { recallDigest: async () => [], search: async () => [] },
    memoryWrite: { upsert: async () => ok({ redaction: { applied: false, patterns: [] } }) },
    skillContext: { loadAvailableSkillsContext: async () => null },
    agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
    designSystem: { loadDesignSystem: async () => null },
    costMeter: createInMemoryCostMeter(),
    artifactPromotion: {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'test' }) },
      promote: async () => ok(undefined),
      promoteRunOutputs: async () => ok({ promoted: 0, unchanged: 0, skipped: 0 }),
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  };
}

/** One `runModelStep` call: its step, and the chunks it wrote while it ran. */
interface RecordedCall {
  readonly stepIndex: number;
  readonly attemptId: string;
  readonly finishReason: ModelStepResult['finishReason'] | 'threw';
  readonly written: readonly InMemoryChunkRecord[];
}

interface Run {
  readonly result: Awaited<ReturnType<typeof runAgentTurn>>;
  readonly durability: InMemoryTurnDurability;
  readonly calls: readonly RecordedCall[];
  readonly judgeAsked: readonly ProgressTrigger[];
}

interface DriveOptions {
  readonly script?: (generation: number) => ScriptedStep;
  readonly tools?: ToolSet;
  readonly maxSteps?: number;
  /** The judge's answer at every trigger it is asked at. */
  readonly judge?: 'stuck';
  /** Tools the gate asks the person about. */
  readonly gated?: readonly string[];
  /** Approve each suspension and resume, this many times. */
  readonly approvals?: number;
  /** Cancellation is requested while this generation streams. */
  readonly cancelDuringGeneration?: number;
  readonly ports?: Partial<RunAgentTurnPorts>;
  /** Stands in for the real runner from this call on (1-based), for what it cannot produce. */
  readonly fakeFrom?: {
    readonly call: number;
    readonly runModelStep: (
      input: ModelStepInput,
      real: ModelStepRunner
    ) => Promise<ModelStepResult>;
  };
  readonly providerId?: string;
}

/** Drive turns of the scripted model through the real runner and loop. */
async function drive(options: DriveOptions): Promise<Run> {
  const durability = createInMemoryTurnDurability();
  const approvalResolution = createInMemoryApprovalResolution();
  const approved = new Set<string>();
  const gated = new Set(options.gated ?? []);
  const toolApproval = async (query: ToolApprovalQuery): Promise<ToolApprovalStatusValue> =>
    approved.has(query.toolCallId)
      ? 'approved'
      : gated.has(query.toolName)
        ? 'user-approval'
        : 'not-applicable';
  let cancelled = false;
  let generations = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      generations += 1;
      if (generations === options.cancelDuringGeneration) cancelled = true;
      const script = options.script ?? (() => answer());
      return streamFor(script(generations), generations);
    },
  });
  const real = createAiSdkModelStepRunner({ resolveModel: () => model, toolApproval });
  const calls: RecordedCall[] = [];
  const runner: ModelStepRunner = {
    async runModelStep(input) {
      const before = durability.chunks.length;
      const record = (finishReason: RecordedCall['finishReason']) =>
        calls.push({
          stepIndex: input.stepIndex,
          attemptId: input.attemptId,
          finishReason,
          written: durability.chunks.slice(before),
        });
      const fake = options.fakeFrom;
      try {
        const result =
          fake && calls.length + 1 >= fake.call
            ? await fake.runModelStep(input, real)
            : await real.runModelStep(input);
        record(result.finishReason);
        return result;
      } catch (cause) {
        record('threw');
        throw cause;
      }
    },
  };
  const judgeAsked: ProgressTrigger[] = [];
  const judge: ProgressJudge = {
    judge: async (summary) => {
      judgeAsked.push(summary.trigger);
      return 'stuck';
    },
  };
  const ports = basePorts({
    modelStepRunner: runner,
    turnDurability: durability,
    toolRegistry: { buildTools: async () => options.tools ?? firmTools() },
    approvalResolution,
    cancellation: {
      abortSignal: new AbortController().signal,
      isCancelled: async () => cancelled,
      getReason: async () => (cancelled ? 'the person stopped the run' : null),
    },
    ...(options.providerId === undefined
      ? {}
      : {
          providerDescriptor: {
            describe: async ({ modelId }) => ({
              providerId: options.providerId ?? 'openai',
              modelId,
              keyReference: 'keychain:provider:test',
              options: {},
            }),
          },
        }),
    ...options.ports,
  });
  const turnOptions = {
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    ...(options.judge === undefined ? {} : { progressJudge: judge }),
  };
  let result = await runAgentTurn(baseInput(), ports, turnOptions);
  for (let approval = 0; approval < (options.approvals ?? 0); approval += 1) {
    const suspension = durability.checkpoints.at(-1)?.terminalSuspension;
    if (suspension?.kind !== 'approval' || !suspension.approvalId) {
      throw new Error('expected a durable approval suspension to approve');
    }
    approvalResolution.setResolution({
      resolutionId: `resolution-${String(approval)}`,
      approvalId: suspension.approvalId,
      toolCallId: suspension.toolCallId,
      approved: true,
    });
    approved.add(suspension.toolCallId);
    result = await runAgentTurn(baseInput(), ports, turnOptions);
  }
  return { result, durability, calls, judgeAsked };
}

// ── What each layer decided ─────────────────────────────────────────────────

/** How the run's message stood after a set of chunks, as the rule names the seals. */
function sealOf(
  chunks: readonly InMemoryChunkRecord[],
  finishReason: RecordedCall['finishReason']
): string {
  const finish = chunks.findLast((record) => record.chunk.type === 'finish')?.chunk;
  if (finish?.type !== 'finish') return 'open';
  if (finishReason !== 'tool-calls') return 'provider';
  return String(finish.finishReason);
}

function rowCall(run: Run, call: number): RecordedCall {
  const recorded = run.calls[call - 1];
  if (recorded === undefined) throw new Error(`step call ${String(call)} never ran`);
  return recorded;
}

/** The seal the runner wrote while the row's step ran. */
function runnerSeal(run: Run, call: number): string {
  const recorded = rowCall(run, call);
  return sealOf(recorded.written, recorded.finishReason);
}

/** The seal at the row step's commit: the runner's, or the loop's own on an error. */
function commitSeal(run: Run, call: number): string {
  const recorded = rowCall(run, call);
  const ofAttempt = run.durability.chunks.filter((c) => c.attemptId === recorded.attemptId);
  return sealOf(ofAttempt, recorded.finishReason);
}

function turnOutcome(result: Run['result']): string {
  if (!result.ok) return `failed:${result.error.kind}`;
  if (result.value.cancelled) return 'cancelled';
  if (result.value.suspended) return `suspended:${result.value.suspension.kind}`;
  return 'completed';
}

/** The loop's decision for the row's step: its committed ending, then what the turn did. */
function loopNext(run: Run, call: number): string {
  const recorded = rowCall(run, call);
  const outcome = turnOutcome(run.result);
  const later = run.calls.length > call;
  const committed = run.durability.checkpoints.findLast(
    (checkpoint) => checkpoint.stepIndex === recorded.stepIndex + 1
  );
  if (committed === undefined) return `nothing committed; turn ${outcome}`;
  const ended = (decision: string, expected: string) =>
    outcome === expected && !later ? decision : `${decision} committed; turn ${outcome}`;
  if (committed.terminalError) {
    const kind = committed.terminalError.kind;
    return ended(`fail:${kind}`, `failed:${kind}`);
  }
  if (committed.terminalSuspension) {
    const kind = committed.terminalSuspension.kind;
    return ended(`suspend:${kind}`, `suspended:${kind}`);
  }
  if (committed.terminalFinishReason === 'stop') {
    return ended(recorded.finishReason === 'tool-calls' ? 'yield' : 'complete', 'completed');
  }
  if (later) return 'continue';
  if (outcome === 'cancelled') return 'cancelled';
  if (outcome === 'failed:step_limit_exceeded') return 'pause-at-step-limit';
  return `no ending committed; turn ${outcome}`;
}

/** The loop's decision for a failed dispatch: what the turn did next. */
function loopAfterFailure(run: Run): string {
  const outcome = turnOutcome(run.result);
  return run.calls.length > 1 && outcome === 'completed' ? 'recover' : outcome;
}

function ruleNext(next: NextAfterStep): string {
  switch (next.next) {
    case 'fail':
      return `fail:${next.error}`;
    case 'suspend':
      return `suspend:${next.suspension}`;
    default:
      return next.next;
  }
}

/** The rule's answer for a failed dispatch, as the turn shows it. */
function ruleAfterFailure(next: NextAfterStep): string {
  switch (next.next) {
    case 'fail':
      return `failed:${next.error}`;
    case 'uncertain':
      return 'failed:model_outcome_unknown';
    case 'suspend':
      return `suspended:${next.suspension}`;
    default:
      return next.next;
  }
}

const ruleSeal = (next: NextAfterStep): string =>
  next.next === 'cancelled' && 'after' in next ? next.after.seal : 'seal' in next ? next.seal : '';

/** The row's state as the runner sees it: no guards, judge, cancellation or port. */
function runnerView(state: CompletedStepState): CompletedStepState {
  const seen = {
    ...state,
    suspension: state.suspension === 'approval' ? ('approval' as const) : null,
    judgedNoProgress: false,
    cancelRequested: false,
  };
  return seen.kind === 'live-step'
    ? { ...seen, contentGuard: null, resumeYieldSettled: false }
    : seen;
}

// ── The drivers, one per row ────────────────────────────────────────────────

/** A completed step: the run that reaches the row's state, and which step call it is. */
interface StepDriver {
  readonly drive: () => Promise<Run>;
  readonly call: number;
  /** Checked beside the decision: what proves the row's state was reached. */
  readonly also?: (run: Run) => void;
  /** Where the observed seal at the commit is not the rule's, and why. */
  readonly commitSeal?: { readonly seal: string; readonly why: string };
  /** Where the decision shows in something other than the committed ending, and how. */
  readonly next?: { readonly observe: (run: Run) => string; readonly why: string };
}
interface FailureDriver {
  readonly fail: () => Promise<Run>;
}
type Unreachable = { readonly unreachable: string };
interface RowDrivers {
  readonly runner: StepDriver | Unreachable;
  readonly loop: StepDriver | FailureDriver | Unreachable;
}

const operation = (toolName: string): ToolOperation => ({
  operationId: 'operation-1',
  runId: 'run-1',
  toolCallId: 'call-1-0',
  toolName,
  inputHash: 'a'.repeat(64),
  input: INVOICE,
});

/** A fake runner that throws `cause`, after `before` runs (a tool started, the person cancelled). */
function failing(
  cause: () => unknown,
  options: { readonly before?: (input: ModelStepInput) => void; readonly cancel?: boolean } = {}
): FailureDriver {
  return {
    fail: () =>
      drive({
        ports: options.cancel ? { cancellation: cancelledAfterDispatch() } : {},
        fakeFrom: {
          call: 1,
          runModelStep: async (input) => {
            options.before?.(input);
            throw cause();
          },
        },
      }),
  };
}

/** Cancellation lands while the step is out: the reads before the turn, the pass and the dispatch find none. */
function cancelledAfterDispatch(): RunAgentTurnPorts['cancellation'] {
  let reads = 0;
  return {
    abortSignal: new AbortController().signal,
    isCancelled: async () => {
      reads += 1;
      return reads > 3;
    },
    getReason: async () => 'the person stopped the run',
  };
}

/** A completed step the real runner cannot hand the loop (each row's runner reason says why). */
function fakeStep(result: Omit<ModelStepResult, 'uiMessages' | 'responseMessages'>) {
  return {
    call: 1,
    runModelStep: async (): Promise<ModelStepResult> => ({
      uiMessages: [],
      responseMessages: [],
      ...result,
    }),
  };
}
const UNRESOLVED_HOLD = {
  step: { toolCalls: [{ toolCallId: 'call-1-0', toolName: 'hold_slot', input: BOOKING }] },
  finishReason: 'tool-calls',
} as const;
const NO_STREAM = {
  seal: 'open',
  why: 'a fake runner writes no stream, so there is no message to seal',
} as const;
const FINISH_STEP_REFUSED =
  "the durable lifecycle refuses the step's finish-step while a call awaits its output, so the dispatch fails (model_outcome_unknown) before the runner decides; main does the same";
const FINISH_REFUSED =
  "the durable lifecycle refuses the provider's finish(length) while the approval card awaits its answer, so the dispatch fails (model_outcome_unknown) before the runner decides; main does the same";

const RUNNER_THROWS = {
  unreachable:
    'the runner has no decision for a failed dispatch: it throws, and the loop classifies the throw',
};

const twoStepAnswer = (first: ScriptedStep) => (generation: number) =>
  generation === 1 ? first : answer();

/** Shared by the rows that are the same run seen from both layers. */
const settledThenAnswer: StepDriver = {
  drive: () => drive({ script: twoStepAnswer({ calls: [lookup] }) }),
  call: 1,
};
const liveQuestion: StepDriver = {
  drive: () => drive({ script: () => ({ calls: [question] }) }),
  call: 1,
};
const approvalRaised: StepDriver = {
  drive: () => drive({ script: () => ({ calls: [invoice] }), gated: ['send_invoice'] }),
  call: 1,
};
const threeFailures: StepDriver = {
  drive: () => drive({ script: datedLookup, tools: firmTools({ failing: ['check_booking'] }) }),
  call: 3,
};
const finishWith = (finish: ScriptFinish): StepDriver => ({
  drive: () => drive({ script: () => ({ text: 'The Harbour Cafe invoice total is', finish }) }),
  call: 1,
});
const replayed = (options: { readonly maxSteps?: number } = {}): StepDriver => ({
  drive: () =>
    drive({
      script: twoStepAnswer({ calls: [invoice] }),
      gated: ['send_invoice'],
      approvals: 1,
      ...options,
    }),
  call: 2,
});
const replayedQuestion: StepDriver = {
  drive: () => drive({ script: () => ({ calls: [question] }), gated: ['ask_user'], approvals: 1 }),
  call: 2,
};
const repeatedStep: StepDriver = {
  drive: () => drive({ script: () => ({ text: SAME_PREAMBLE, calls: [lookup] }) }),
  call: 3,
};
const judgedRepeat: StepDriver = {
  drive: () => drive({ script: () => ({ calls: [lookup] }), judge: 'stuck' }),
  call: 3,
  also: (run) => expect(run.judgeAsked).toEqual(['repeated_call']),
};

const DRIVERS: Readonly<Record<string, RowDrivers>> = {
  'loop run-agent-turn.ts:855-857; runner :902-906 leaves it open': {
    runner: settledThenAnswer,
    loop: settledThenAnswer,
  },
  'loop turn-step-outcome.ts:23,72-73; runner :890 seals error': {
    runner: { unreachable: FINISH_STEP_REFUSED },
    loop: {
      drive: () => drive({ fakeFrom: fakeStep(UNRESOLVED_HOLD) }),
      call: 1,
      commitSeal: NO_STREAM,
    },
  },
  'no calls on a tool-calls finish: turn-checkpoint.ts:265-269 in both': {
    runner: { drive: () => drive({ script: () => ({ finish: 'tool-calls' }) }), call: 1 },
    loop: { drive: () => drive({ script: () => ({ finish: 'tool-calls' }) }), call: 1 },
  },
  'a settled error is feedback: turn-checkpoint.ts:264; loop continues': {
    runner: {
      drive: () =>
        drive({
          script: twoStepAnswer({ calls: [question, lookup] }),
          tools: firmTools({ failing: ['check_booking'] }),
        }),
      call: 1,
    },
    loop: {
      drive: () =>
        drive({
          script: twoStepAnswer({ calls: [question, lookup] }),
          tools: firmTools({ failing: ['check_booking'] }),
        }),
      call: 1,
    },
  },
  'live yield: turn-yield.ts:114-124; runner :883,911 seals stop; loop :35-41': {
    runner: liveQuestion,
    loop: liveQuestion,
  },
  'a yield ignores the step limit: runner :895; loop :855': {
    runner: { drive: () => drive({ script: () => ({ calls: [question] }), maxSteps: 1 }), call: 1 },
    loop: { drive: () => drive({ script: () => ({ calls: [question] }), maxSteps: 1 }), call: 1 },
  },
  'approval raised by the step: runner :875-877,970; loop :726-727,838-847': {
    runner: approvalRaised,
    loop: approvalRaised,
  },
  'F-62 deferred sibling, no dispatch: runner :521-531': {
    runner: {
      drive: () =>
        drive({
          script: () => ({ calls: [invoice, invoice] }),
          gated: ['send_invoice'],
          approvals: 1,
        }),
      call: 2,
      also: (run) => expect(rowCall(run, 2).written).toEqual([]),
    },
    loop: {
      drive: () =>
        drive({
          script: () => ({ calls: [invoice, invoice] }),
          gated: ['send_invoice'],
          approvals: 1,
        }),
      call: 2,
    },
  },
  'suspension beats a failing finish: turn-step-outcome.ts:74-75': {
    runner: { unreachable: FINISH_REFUSED },
    loop: {
      drive: () =>
        drive({
          fakeFrom: fakeStep({
            step: {
              toolCalls: [{ toolCallId: 'call-1-0', toolName: 'send_invoice', input: INVOICE }],
            },
            finishReason: 'length',
            suspension: {
              kind: 'approval',
              toolName: 'send_invoice',
              toolCallId: 'call-1-0',
              approvalId: 'approval-1',
            },
          }),
        }),
      call: 1,
      commitSeal: NO_STREAM,
    },
  },
  'normal answer: loop :859-866; the provider finish seals': {
    runner: { drive: () => drive({}), call: 1 },
    loop: { drive: () => drive({}), call: 1 },
  },
  'finishReasonError: turn-checkpoint.ts:227-243': {
    runner: finishWith('length'),
    loop: finishWith('length'),
  },
  'finishReasonError: turn-checkpoint.ts:236-237': {
    runner: finishWith('content-filter'),
    loop: finishWith('content-filter'),
  },
  'finishReasonError default: turn-checkpoint.ts:238-241': {
    runner: finishWith('other'),
    loop: finishWith('other'),
  },
  'three failures: runner :894 seals error; loop turn-guards.ts:136-138': {
    runner: threeFailures,
    loop: threeFailures,
  },
  'three failures then an answer: loop turn-guards.ts:136; runner :903 skips': {
    runner: {
      unreachable:
        'the third failed tool step ends the turn (the row above), so no step runs after it; the sweep checks the provider-sealed answer',
    },
    loop: { unreachable: 'the third failed tool step ends the turn, so no step runs after it' },
  },
  'guard beats the finish: turn-guards.ts:161; turn-step-outcome.ts:76-78': {
    runner: {
      drive: () => drive({ script: () => ({ finish: 'length', outputTokens: 0 }) }),
      call: 1,
    },
    loop: {
      drive: () => drive({ script: () => ({ finish: 'length', outputTokens: 0 }) }),
      call: 1,
    },
  },
  'step limit: runner :895-898 seals error; loop :293-294 parks (RT-3)': {
    runner: { drive: () => drive({ script: datedLookup, maxSteps: 1 }), call: 1 },
    loop: { drive: () => drive({ script: datedLookup, maxSteps: 1 }), call: 1 },
  },
  'judge at the step limit: turn-step-outcome.ts:57-61; runner seals for the limit': {
    runner: { drive: () => drive({ script: datedLookup, maxSteps: 3, judge: 'stuck' }), call: 3 },
    loop: {
      drive: () => drive({ script: datedLookup, maxSteps: 3, judge: 'stuck' }),
      call: 3,
      also: (run) => expect(run.judgeAsked).toEqual(['step_limit']),
    },
  },
  'judge only on a continuing step: turn-step-outcome.ts:59': {
    runner: { drive: () => drive({ judge: 'stuck' }), call: 1 },
    loop: {
      drive: () => drive({ judge: 'stuck' }),
      call: 1,
      also: (run) => expect(run.judgeAsked).toEqual([]),
    },
  },
  'cancel after commit: loop :836-837; a failure is returned first (:835)': {
    runner: {
      drive: () => drive({ script: twoStepAnswer({ calls: [lookup] }), cancelDuringGeneration: 1 }),
      call: 1,
    },
    loop: {
      drive: () => drive({ script: twoStepAnswer({ calls: [lookup] }), cancelDuringGeneration: 1 }),
      call: 1,
    },
  },
  'a failing step keeps its failure under cancel: loop :835': {
    runner: { unreachable: FINISH_STEP_REFUSED },
    loop: {
      drive: () =>
        drive({
          fakeFrom: fakeStep(UNRESOLVED_HOLD),
          ports: { cancellation: cancelledAfterDispatch() },
        }),
      call: 1,
      commitSeal: NO_STREAM,
    },
  },
  'loop-only stop-yield branch: turn-step-outcome.ts:42 (dead with the real runner)': {
    runner: {
      unreachable:
        'the real runner replays every approval resume (approvalReplay), so it never returns a live step there',
    },
    loop: {
      // The approved question's real replay (which seals the message) comes back
      // to the loop as a live, EMPTY `stop` step: a `complete` would trip the
      // empty-response guard, so only a yield completes.
      drive: () =>
        drive({
          script: () => ({ calls: [question] }),
          gated: ['ask_user'],
          approvals: 1,
          fakeFrom: {
            call: 2,
            runModelStep: async (input, real) => ({
              ...(await real.runModelStep(input)),
              approvalReplay: false,
              step: { text: '' },
              finishReason: 'stop',
              usage: { outputTokens: 0 },
            }),
          },
        }),
      call: 2,
      next: {
        observe: (run) => (turnOutcome(run.result) === 'completed' ? 'yield' : loopNext(run, 2)),
        why: 'an empty answer completes only as a yield: as `complete` the empty-response guard fails it',
      },
    },
  },
  'D1 repetition on a tool step: the loop fails and seals the message the runner left open (CL-1132)':
    {
      runner: repeatedStep,
      loop: repeatedStep,
    },
  'D1 judge on a tool step: the loop fails and seals the message the runner left open (CL-1132)': {
    runner: judgedRepeat,
    loop: judgedRepeat,
  },
  'D3 port suspension on a yielding step: loop suspends; runner sealed stop': {
    runner: liveQuestion,
    loop: {
      drive: () =>
        drive({
          script: () => ({ calls: [question] }),
          ports: {
            // The person's input request lands after the question ran: tools are not refused.
            suspension: {
              isSuspended: async () => false,
              getSuspension: async () => ({
                kind: 'user_input',
                toolName: 'ask_user',
                toolCallId: 'call-1-0',
              }),
            },
          },
        }),
      call: 1,
      commitSeal: {
        seal: 'stop',
        why: 'the runner cannot see the suspension port, so it seals the healthy question it saw',
      },
    },
  },
  'D4 yield with the failure budget spent: loop yields; runner seals error': {
    runner: {
      unreachable:
        'a live yield needs every call settled without an error, which resets the failure streak; the sweep finds no real step that reaches it',
    },
    loop: {
      unreachable:
        'a live yield needs every call settled without an error, which resets the failure streak',
    },
  },
  'replay settles, no yield: runner :861-869; loop :855-857': {
    runner: replayed(),
    loop: replayed(),
  },
  'replay yield: runner :881-882 seals stop; loop :38-39,313-314,730': {
    runner: replayedQuestion,
    loop: replayedQuestion,
  },
  'replay with nothing settled: runner :890-892; loop :23': {
    runner: {
      unreachable:
        'the loop hands the runner its suspended step, which carries the gated call, so a replay always has calls',
    },
    loop: {
      unreachable: 'a replay settles the suspended step, which always carries the gated call',
    },
  },
  'replay spends the failure budget: runner :894; turn-guards.ts:136': {
    runner: {
      drive: () =>
        drive({
          script: (generation) => (generation < 3 ? datedLookup(generation) : { calls: [invoice] }),
          tools: firmTools({ failing: ['check_booking', 'send_invoice'] }),
          gated: ['send_invoice'],
          approvals: 1,
        }),
      call: 4,
    },
    loop: {
      drive: () =>
        drive({
          script: (generation) => (generation < 3 ? datedLookup(generation) : { calls: [invoice] }),
          tools: firmTools({ failing: ['check_booking', 'send_invoice'] }),
          gated: ['send_invoice'],
          approvals: 1,
        }),
      call: 4,
    },
  },
  'replay at the step limit: runner :895-898; loop :293': {
    runner: replayed({ maxSteps: 1 }),
    loop: replayed({ maxSteps: 1 }),
  },
  'D1 judge on a replay: ruled as a tool step (CL-1132), never reached: progress-judge.ts:184-186 skips replays (CX-963)':
    {
      runner: replayed(),
      loop: {
        unreachable:
          'the progress check skips a replay before asking the judge (progress-judge.ts:184-186, CX-963), so no judge stops one',
      },
    },
  'fragment limit before cancel: loop :427-439': {
    runner: RUNNER_THROWS,
    loop: failing(() => new ModelUsageFragmentLimitError(10_000_000), { cancel: true }),
  },
  'cancel during the call: loop :440,503': {
    runner: RUNNER_THROWS,
    loop: failing(() => new ModelStreamStallError(1_000), { cancel: true }),
  },
  'interrupted delivery: loop :504': {
    runner: RUNNER_THROWS,
    loop: failing(() => new InterruptedToolDeliveryError(operation('send_invoice'), 'test')),
  },
  'ambiguous effect: loop :505-518': {
    runner: RUNNER_THROWS,
    loop: failing(() => new AmbiguousToolEffectError(operation('send_invoice'), 'test')),
  },
  'tool lifecycle or conflict: loop :519-524': {
    runner: RUNNER_THROWS,
    loop: failing(
      () => new ToolLifecycleFailureError(operation('send_invoice'), 'beforeExecute', 'test')
    ),
  },
  'stall off a resend-safe route: loop :482-492,527; failed-dispatch.ts:78': {
    runner: RUNNER_THROWS,
    loop: failing(() => new ModelStreamStallError(1_000)),
  },
  'stall after a tool call started: failed-dispatch.ts:79; loop :527': {
    runner: RUNNER_THROWS,
    loop: {
      fail: () =>
        drive({
          providerId: 'bedrock',
          fakeFrom: {
            call: 1,
            runModelStep: async (input) => {
              input.onToolExecutionStart?.();
              throw new ModelStreamStallError(1_000);
            },
          },
        }),
    },
  },
  'stall before any tool call: failed-dispatch.ts:79; loop :527': {
    runner: RUNNER_THROWS,
    loop: {
      fail: () =>
        drive({
          providerId: 'bedrock',
          fakeFrom: {
            call: 1,
            runModelStep: async () => {
              throw new ModelStreamStallError(1_000);
            },
          },
        }),
    },
  },
  'spend refusal: loop :532-534': {
    runner: RUNNER_THROWS,
    loop: failing(() => new AttemptSpendRefusedError('over_ceiling')),
  },
  'everything else goes to the recovery policy: loop :535-689': {
    runner: RUNNER_THROWS,
    loop: {
      fail: () => {
        let calls = 0;
        return drive({
          fakeFrom: {
            call: 1,
            runModelStep: async () => {
              calls += 1;
              if (calls === 1) throw new ModelDispatchError('pre_acceptance', 'connection dropped');
              return {
                uiMessages: [],
                responseMessages: [],
                step: { text: 'Booked.' },
                finishReason: 'stop',
                usage: { outputTokens: 2 },
              };
            },
          },
        });
      },
    },
  },
};

// ── The checks ──────────────────────────────────────────────────────────────

const driversOf = (row: StepRuleRow): RowDrivers | undefined => DRIVERS[row.site];
const isStep = (driver: RowDrivers['loop'] | undefined): driver is StepDriver =>
  driver !== undefined && 'drive' in driver;
const isFailure = (driver: RowDrivers['loop'] | undefined): driver is FailureDriver =>
  driver !== undefined && 'fail' in driver;

describe('RD-2: each row of the rule, through the real runner', () => {
  const rows = STEP_RULE_TABLE.flatMap((row) => {
    const driver = driversOf(row)?.runner;
    return isStep(driver) && row.state.kind !== 'dispatch-failed'
      ? [{ site: row.site, state: row.state, driver }]
      : [];
  });
  it.each(rows)('$site', async ({ state, driver }) => {
    const run = await driver.drive();
    expect(runnerSeal(run, driver.call)).toBe(stepDisposition(runnerView(state)).seal);
    driver.also?.(run);
  });
});

describe('RD-2: each row of the rule, through the real loop', () => {
  const steps = STEP_RULE_TABLE.flatMap((row) => {
    const driver = driversOf(row)?.loop;
    return isStep(driver) ? [{ site: row.site, next: row.next, driver }] : [];
  });
  it.each(steps)('$site', async ({ next, driver }) => {
    const run = await driver.drive();
    expect(driver.next?.observe(run) ?? loopNext(run, driver.call)).toBe(ruleNext(next));
    expect(commitSeal(run, driver.call)).toBe(driver.commitSeal?.seal ?? ruleSeal(next));
    driver.also?.(run);
  });

  const failures = STEP_RULE_TABLE.flatMap((row) => {
    const driver = driversOf(row)?.loop;
    return isFailure(driver) ? [{ site: row.site, next: row.next, driver }] : [];
  });
  it.each(failures)('$site', async ({ next, driver }) => {
    expect(loopAfterFailure(await driver.fail())).toBe(ruleAfterFailure(next));
  });
});

describe('RD-2: the drivers cover the table', () => {
  it('names a driver or a reason for each layer of every row, and no other row', () => {
    const sites = new Set(STEP_RULE_TABLE.map((row) => row.site));
    expect(STEP_RULE_TABLE.filter((row) => driversOf(row) === undefined)).toEqual([]);
    expect(Object.keys(DRIVERS).filter((site) => !sites.has(site))).toEqual([]);
  });
});
