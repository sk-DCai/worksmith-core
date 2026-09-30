// RD-D1-PROBE: how a run ENDS today when the repetition guard or the progress
// judge stops a tool step, driven through the REAL turn loop (`runAgentTurn`),
// the REAL step runner (`createAiSdkModelStepRunner` + `streamText`) and the
// in-memory durability, which enforces the store's seal invariant: a durable
// terminal is refused while the run's message is still open
// (`in-memory-turn-durability.ts` assertTerminalCheckpointSealsStream, the
// mirror of `run-stream-state.ts`).
//
// RD-D1-PROBE pinned each ending as it was; RUN-END-1 (CL-1132) flipped rows
// a, b and e to the intended endings. Before it, a guard or judge stop left the
// message open and ended `model_outcome_unknown`, and row e dispatched again into
// a closed message. Rows c and d are the controls, unchanged. Row e is D2: a
// gated `request_from_agent` that is approved, replayed, and now waits.
// RUN-END-2 (CL-1155) adds rows g to i: the next step cannot be prepared;
// v1.1 (CL-1211) adds rows j to n: an ending step keeps its own ending then.
// Row o is INSPECT-IMG-1: inv-t02 r1's flip-flop between two invoice photos.
// Content is everyday business content: a cleaning firm's bookings, a salon's invoices.

import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { REQUEST_FROM_AGENT_TOOL_NAME, uiMessageChunkSequenceSchema } from '@worksmith/protocol';
import { simulateReadableStream, type ToolSet, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { REPEATED_CALL_NOTE_FROM } from '../../guards/repetition.js';
import { ok } from '../../shared/result.js';
import type { AgentMessengerPort } from '../../tools/a2a/messenger-port.js';
import { buildRequestTools } from '../../tools/a2a/request-tools.js';
import { buildAskUserTools } from '../../tools/ask-user/ask-user-tools.js';
import { buildInspectTools } from '../../tools/inspect/inspect-tools.js';
import {
  createToolOutputImageStore,
  INSPECT_OUTPUT_TOOL_NAME,
  type ToolOutputImageStore,
} from '../../tools/inspect/tool-output-images.js';
import {
  createAiSdkModelStepRunner,
  type ToolApprovalQuery,
  type ToolApprovalStatusValue,
} from '../ai-sdk-model-step-runner.js';
import { createInMemoryApprovalResolution } from '../in-memory-approval-resolution.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import {
  createInMemoryTurnDurability,
  type InMemoryTurnDurability,
} from '../in-memory-turn-durability.js';
import type { ProgressJudge, ProgressTrigger, ProgressVerdict } from '../progress-judge.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

/** What `runAgentTurn` resolves to: the turn's result, or its classified error. */
type TurnOutcome = Awaited<ReturnType<typeof runAgentTurn>>;

const MODEL_ID = 'test/model';
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};

/** One scripted provider generation: optional text, then tool calls or a plain answer. */
interface ScriptedStep {
  readonly text?: string;
  readonly calls?: readonly { readonly toolName: string; readonly input: unknown }[];
  /** The provider's output-token meter; defaults to {@link usage}'s. */
  readonly outputTokens?: number;
  /** A finish other than the one the calls imply (an output-limit stop). */
  readonly finish?: 'length';
}

function streamFor(step: ScriptedStep, generation: number) {
  const calls = step.calls ?? [];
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
            unified:
              step.finish ?? (calls.length > 0 ? ('tool-calls' as const) : ('stop' as const)),
            raw: undefined,
          },
          usage:
            step.outputTokens === undefined
              ? usage
              : {
                  ...usage,
                  outputTokens: {
                    total: step.outputTokens,
                    text: step.outputTokens,
                    reasoning: undefined,
                  },
                },
        },
      ],
    }),
  };
}

/** A booking look-up that always gives the same answer: the model's loop, not the tool's. */
function bookingTools(options: { readonly fails?: boolean } = {}): ToolSet {
  return {
    check_booking: tool({
      description: 'Look up free cleaning slots for a customer on a date.',
      inputSchema: z.object({ customer: z.string(), date: z.string() }).strict(),
      execute: async () => {
        if (options.fails) throw new Error('booking calendar unavailable');
        return { ok: true as const, freeSlots: ['09:00', '14:00'] };
      },
    }),
  };
}

function baseInput(): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'Book the Harbour Cafe for a deep clean next Tuesday.',
    hasAttachments: false,
    modelId: MODEL_ID,
    agentRunId: 'run-1',
  };
}

interface LoggedLine {
  readonly level: 'warn' | 'error';
  readonly message: string;
}

function basePorts(
  overrides: Partial<RunAgentTurnPorts>,
  logged: LoggedLine[] = []
): RunAgentTurnPorts {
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
    logger: {
      info: () => {},
      warn: (message) => logged.push({ level: 'warn', message }),
      error: (message) => logged.push({ level: 'error', message }),
    },
    ...overrides,
  };
}

/** A judge stub that answers `verdict` and records which trigger it was asked at. */
function stubJudge(verdict: ProgressVerdict) {
  const asked: ProgressTrigger[] = [];
  const judge: ProgressJudge = {
    judge: async (summary) => {
      asked.push(summary.trigger);
      return verdict;
    },
  };
  return { judge, asked };
}

/** How the run's durable message stream stands: sealed with a terminal chunk, or left open. */
function sealOf(durability: InMemoryTurnDurability): string {
  const last = durability.chunks.at(-1)?.chunk;
  if (last?.type === 'finish') return `finish(${String(last.finishReason)})`;
  if (last?.type === 'error' || last?.type === 'abort') return last.type;
  return `open (last chunk ${String(last?.type)})`;
}

/** The four facts each row records. */
function outcomeOf(result: TurnOutcome, durability: InMemoryTurnDurability) {
  const checkpoint = durability.checkpoints.at(-1);
  return {
    turn: result.ok
      ? result.value.cancelled
        ? 'cancelled'
        : result.value.suspended
          ? 'suspended'
          : 'completed'
      : `failed:${result.error.kind}`,
    visibleText: result.ok ? null : result.error.message,
    seal: sealOf(durability),
    checkpoint: {
      stepIndex: checkpoint?.stepIndex,
      terminalError: checkpoint?.terminalError?.kind ?? null,
      terminalFinishReason: checkpoint?.terminalFinishReason ?? null,
      terminalSuspension: checkpoint?.terminalSuspension?.kind ?? null,
    },
    lastAttempt: durability.attempts.at(-1)?.status,
  };
}

/** Drive one turn of the scripted model through the real runner and loop. */
async function runScripted(options: {
  /** The next generation; `prompt` is what the model was sent, for a script that reacts. */
  readonly script: (generation: number, prompt: LanguageModelV4Prompt) => ScriptedStep;
  readonly tools: ToolSet;
  readonly maxSteps?: number;
  readonly progressJudge?: ProgressJudge;
  /** RUN-END-2: extra ports (a failing context hook, a refusing durability). */
  readonly ports?: Partial<RunAgentTurnPorts>;
  readonly toolApproval?: (query: ToolApprovalQuery) => Promise<ToolApprovalStatusValue>;
  readonly toolOutputImages?: ToolOutputImageStore;
}) {
  const durability = createInMemoryTurnDurability();
  const logged: LoggedLine[] = [];
  let generations = 0;
  const model = new MockLanguageModelV4({
    doStream: async (call) => {
      generations += 1;
      return streamFor(options.script(generations, call.prompt), generations);
    },
  });
  const result = await runAgentTurn(
    baseInput(),
    basePorts(
      {
        modelStepRunner: createAiSdkModelStepRunner({
          resolveModel: () => model,
          ...(options.toolApproval === undefined ? {} : { toolApproval: options.toolApproval }),
          ...(options.toolOutputImages === undefined
            ? {}
            : { toolOutputImages: options.toolOutputImages }),
        }),
        turnDurability: durability,
        toolRegistry: { buildTools: async () => options.tools },
        ...options.ports,
      },
      logged
    ),
    {
      ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
      ...(options.progressJudge === undefined ? {} : { progressJudge: options.progressJudge }),
    }
  );
  return { result, durability, logged, generations: () => generations };
}

const SAME_LOOKUP = {
  toolName: 'check_booking',
  input: { customer: 'Harbour Cafe', date: '2026-10-06' },
} as const;
// Long enough (at least 120 characters) for the cross-step repetition detector.
const SAME_PREAMBLE =
  'Checking the booking calendar for the Harbour Cafe deep clean on Tuesday 6 October, so I can offer the customer a morning or an afternoon slot.';

/** Each dated look-up is new work, so neither the guard nor the judge's repeat trigger sees a loop. */
const datedLookup = (generation: number) => ({
  calls: [
    {
      toolName: 'check_booking',
      input: { customer: 'Harbour Cafe', date: `2026-10-0${String(generation)}` },
    },
  ],
});

// What the store refused and the loop then reported before RUN-END-1 (the
// commit's catch in run-agent-turn.ts): no row may log it now.
const COMMIT_REFUSED = { level: 'error', message: 'model attempt commit was refused' } as const;
const GUARD_TRIPPED = { level: 'warn', message: 'turn guard tripped' } as const;
const SEAL_REFUSED = { level: 'error', message: 'message seal was refused' } as const;

/**
 * RUN-END-2: context hooks whose history summary fails on its second call, the
 * build of the checkpoint after step 1 (the first call builds the initial one).
 */
function summaryFailsAfterFirstStep(): Partial<RunAgentTurnPorts> {
  return summaryFailsOnBuild(2);
}

/** The same, failing on build `failing` (1 is the initial build, n + 1 follows step n). */
function summaryFailsOnBuild(failing: number): Partial<RunAgentTurnPorts> {
  let calls = 0;
  return {
    assembleContextHooks: {
      summarizeHistory: async (messages) => {
        calls += 1;
        if (calls === failing) throw new Error('summary store unavailable');
        return {
          summary: '',
          retainedMessages: messages,
          offloadedPath: '',
          offloadedMessageCount: 0,
          offloadedByteCount: 0,
        };
      },
    },
  };
}

/**
 * Row e's setup: the model asks a colleague (`request_from_agent`), the gate
 * asks the person, the run suspends, and the person approves. The gate stub is
 * the shape RunGateRuntime hands the runner when its doom-loop breaker forces
 * an `ask` on this call (see the report); `approved` once the person said yes.
 */
async function approvedColleagueAsk() {
  const durability = createInMemoryTurnDurability();
  const approvalResolution = createInMemoryApprovalResolution();
  const logged: LoggedLine[] = [];
  const delivered: string[] = [];
  const messenger: AgentMessengerPort = {
    deliver: async (request) => {
      delivered.push(request.body);
      return {
        delivered: true,
        threadId: 'thread-ops',
        recipientName: 'Ops',
        replyExpected: true,
        deliveryId: 'delivery-ops-1',
      };
    },
  };
  const tools = buildRequestTools({
    messenger,
    sender: { agentId: 'agent-1', deliveryScope: () => 'runtime-run-1' },
  });
  const approved = new Set<string>();
  const toolApproval = async (query: ToolApprovalQuery): Promise<ToolApprovalStatusValue> =>
    approved.has(query.toolCallId)
      ? 'approved'
      : query.toolName === REQUEST_FROM_AGENT_TOOL_NAME
        ? 'user-approval'
        : 'not-applicable';
  let generations = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      generations += 1;
      return streamFor(
        generations === 1
          ? {
              calls: [
                {
                  toolName: REQUEST_FROM_AGENT_TOOL_NAME,
                  input: {
                    toAgent: 'Ops',
                    message: 'Can the Tuesday crew take the Harbour Cafe deep clean at 09:00?',
                  },
                },
              ],
            }
          : { text: 'I have asked Ops and will wait for their answer.' },
        generations
      );
    },
  });
  const ports = () =>
    basePorts(
      {
        modelStepRunner: createAiSdkModelStepRunner({ resolveModel: () => model, toolApproval }),
        turnDurability: durability,
        toolRegistry: { buildTools: async () => tools },
        approvalResolution,
      },
      logged
    );

  const suspended = await runAgentTurn(baseInput(), ports());
  expect(suspended).toMatchObject({ ok: true, value: { suspended: true } });
  const suspension = durability.checkpoints.at(-1)?.terminalSuspension;
  if (suspension?.kind !== 'approval' || !suspension.approvalId) {
    throw new Error('expected a durable approval suspension');
  }
  expect(delivered).toHaveLength(0);
  approvalResolution.setResolution({
    resolutionId: 'resolution-ops-ask',
    approvalId: suspension.approvalId,
    toolCallId: suspension.toolCallId,
    approved: true,
  });
  approved.add(suspension.toolCallId);
  return { durability, logged, delivered, ports, generations: () => generations };
}

describe('RD-D1-PROBE: a guard or judge stop, through the real runner and commit', () => {
  it('a. the repetition guard trips on a tool step', async () => {
    const run = await runScripted({
      script: () => ({ text: SAME_PREAMBLE, calls: [SAME_LOOKUP] }),
      tools: bookingTools(),
    });
    // RIGHT ENDING (RUN-END-1, D1). The runner cannot see the guard and leaves
    // the message open; the loop seals it `finish(error)` before the commit.
    expect(run.generations()).toBe(3);
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'failed:repetition_detected',
      visibleText: 'The model repeated itself and the turn was stopped.',
      seal: 'finish(error)',
      checkpoint: {
        stepIndex: 3,
        terminalError: 'repetition_detected',
        terminalFinishReason: null,
        terminalSuspension: null,
      },
      lastAttempt: 'completed',
    });
    expect(run.logged).toContainEqual(GUARD_TRIPPED);
    expect(run.logged).not.toContainEqual(COMMIT_REFUSED);
  });

  it('b. the judge answers stuck at its repeated-call trigger', async () => {
    const { judge, asked } = stubJudge('stuck');
    const run = await runScripted({
      script: () => ({ calls: [SAME_LOOKUP] }),
      tools: bookingTools(),
      progressJudge: judge,
    });
    // RIGHT ENDING (RUN-END-1, D1): as row a, for the judge's verdict.
    expect(asked).toEqual(['repeated_call']);
    expect(run.generations()).toBe(3);
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'failed:no_progress_judged',
      visibleText: 'The run stopped making progress and the turn was stopped.',
      seal: 'finish(error)',
      checkpoint: {
        stepIndex: 3,
        terminalError: 'no_progress_judged',
        terminalFinishReason: null,
        terminalSuspension: null,
      },
      lastAttempt: 'completed',
    });
    expect(run.logged).toContainEqual(GUARD_TRIPPED);
    expect(run.logged).not.toContainEqual(COMMIT_REFUSED);
  });

  it('c. control: the judge answers stuck at its step-limit trigger', async () => {
    const { judge, asked } = stubJudge('stuck');
    const run = await runScripted({
      script: datedLookup,
      tools: bookingTools(),
      maxSteps: 3,
      progressJudge: judge,
    });
    // RIGHT ENDING. The runner seals the limit step `finish(error)` for its own
    // reason (the step limit), so the judge's terminal commits.
    expect(asked).toEqual(['step_limit']);
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'failed:no_progress_judged',
      visibleText: 'The run stopped making progress and the turn was stopped.',
      seal: 'finish(error)',
      checkpoint: {
        stepIndex: 3,
        terminalError: 'no_progress_judged',
        terminalFinishReason: null,
        terminalSuspension: null,
      },
      lastAttempt: 'completed',
    });
    expect(run.logged).not.toContainEqual(COMMIT_REFUSED);
  });

  it('d. control: three failed tool steps end the turn', async () => {
    const run = await runScripted({ script: datedLookup, tools: bookingTools({ fails: true }) });
    // RIGHT ENDING: what a correct stop looks like. The runner sees the failure
    // budget itself, seals `finish(error)`, and the loop's terminal commits.
    expect(run.generations()).toBe(3);
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'failed:tool_failures_exceeded',
      visibleText: 'Tools failed three consecutive steps and the turn was stopped.',
      seal: 'finish(error)',
      checkpoint: {
        stepIndex: 3,
        terminalError: 'tool_failures_exceeded',
        terminalFinishReason: null,
        terminalSuspension: null,
      },
      lastAttempt: 'completed',
    });
    expect(run.logged).not.toContainEqual(COMMIT_REFUSED);
  });

  it('e. D2: an approved, gated request_from_agent whose replayed ask now waits', async () => {
    const run = await approvedColleagueAsk();
    const resumed = await runAgentTurn(baseInput(), run.ports());
    // RIGHT ENDING (RUN-END-1, D2). The loop yields on the post-replay reading,
    // as the runner does: the turn completes on the waiting ask, sealed
    // `finish(stop)`, and nothing is dispatched after it.
    expect(run.delivered).toHaveLength(1);
    expect(run.generations()).toBe(1);
    expect(outcomeOf(resumed, run.durability)).toEqual({
      turn: 'completed',
      visibleText: null,
      seal: 'finish(stop)',
      checkpoint: {
        stepIndex: 2,
        terminalError: null,
        terminalFinishReason: 'stop',
        terminalSuspension: null,
      },
      lastAttempt: 'completed',
    });
    expect(run.logged).not.toContainEqual(COMMIT_REFUSED);
    expect(
      uiMessageChunkSequenceSchema.safeParse(run.durability.chunks.map(({ chunk }) => chunk))
        .success
    ).toBe(true);
  });

  it('f. the empty-response guard stops a blank reply', async () => {
    const run = await runScripted({
      script: () => ({ outputTokens: 0 }),
      tools: bookingTools(),
    });
    // RIGHT ENDING. A step that called a tool is never empty, so this guard only
    // stops a plain reply. The provider's own `finish` already closed the
    // message, so the loop has nothing to seal, and the guard's kind commits.
    expect(run.generations()).toBe(1);
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'failed:empty_responses_exceeded',
      visibleText: 'The model returned empty replies and the turn was stopped.',
      seal: 'finish(stop)',
      checkpoint: {
        stepIndex: 1,
        terminalError: 'empty_responses_exceeded',
        terminalFinishReason: null,
        terminalSuspension: null,
      },
      lastAttempt: 'completed',
    });
    expect(run.logged).toContainEqual(GUARD_TRIPPED);
    expect(run.logged).not.toContainEqual(COMMIT_REFUSED);
  });

  it('o. a flip-flop between two invoice photos is seen as a repeat and stopped early', async () => {
    // inv-t02 r1: two photos looked at in turn, then the same looks with
    // `widths` that do nothing for an image, so no look was ever the same call
    // twice and only the 120-step limit ended the run. This model behaves the
    // same way, and drops an option only when told it does not apply.
    const photos = ['IMG_4121.jpg', 'IMG_4128.jpg'] as const;
    const images = createToolOutputImageStore();
    const tools = buildInspectTools({
      port: {
        inspect: async (request) => ({
          kind: 'images',
          name: request.target.kind === 'path' ? (request.target.path.split('/').at(-1) ?? '') : '',
          fileKind: 'image',
          images: [
            {
              mediaType: 'image/jpeg',
              data: new Uint8Array([0xff, 0xd8, 0xff]),
              width: 831,
              height: 1167,
              caption: 'the image',
            },
          ],
        }),
      },
      runId: 'run-1',
      imageInput: true,
      images,
      grants: [],
    });
    let refusedPhoto: string | undefined;
    const script = (generation: number, prompt: LanguageModelV4Prompt): ScriptedStep => {
      const lastTool = prompt.findLast((message) => message.role === 'tool');
      const refused = refusedPhoto !== undefined && JSON.stringify(lastTool).includes('"ok":false');
      const photo = refused ? refusedPhoto : photos[(generation - 1) % 2];
      const path = `/Users/sam/Salon/invoices/${String(photo)}`;
      // The first round of looks is plain; after that each look "zooms".
      const input = refused || generation <= 4 ? { path } : { path, widths: [900 - generation] };
      refusedPhoto = 'widths' in input ? photo : undefined;
      return { calls: [{ toolName: INSPECT_OUTPUT_TOOL_NAME, input }] };
    };
    const asked: ProgressTrigger[] = [];
    // A judge that answers from the facts it is shown, as the real one is asked to.
    const judge: ProgressJudge = {
      judge: async (summary) => {
        asked.push(summary.trigger);
        return summary.longestIdenticalRun >= REPEATED_CALL_NOTE_FROM ? 'stuck' : 'unsure';
      },
    };
    const run = await runScripted({
      script,
      tools,
      maxSteps: 120,
      progressJudge: judge,
      toolOutputImages: images,
    });
    // Look 5 (a "zoom") is refused, look 6 is the same plain look a third time:
    // RG-1's repeat, and the judge is asked at it rather than at step 120.
    expect(asked).toEqual(['repeated_call']);
    expect(run.generations()).toBe(6);
    expect(outcomeOf(run.result, run.durability)).toMatchObject({
      turn: 'failed:no_progress_judged',
      seal: 'finish(error)',
      checkpoint: { stepIndex: 6, terminalError: 'no_progress_judged' },
    });
  });
});

describe('RUN-END-2: the next step cannot be prepared', () => {
  it('g. a continuing tool step whose next checkpoint fails to build pauses, sealed', async () => {
    const run = await runScripted({
      script: datedLookup,
      tools: bookingTools(),
      ports: summaryFailsAfterFirstStep(),
    });
    // The step committed without a terminal, like the step limit's, so the
    // runtime parks it and Continue resumes from it at a new generation.
    expect(run.generations()).toBe(1);
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'failed:step_preparation_failed',
      visibleText: "Worksmith couldn't prepare the next step. You can continue the task.",
      seal: 'finish(error)',
      checkpoint: {
        stepIndex: 1,
        terminalError: null,
        terminalFinishReason: null,
        terminalSuspension: null,
      },
      lastAttempt: 'completed',
    });
    expect(run.logged).not.toContainEqual(COMMIT_REFUSED);
    // v1.1: it is a resume point, so it keeps what the full build would have
    // (the private message) and names the provider the step ran on.
    const saved = run.durability.checkpoints.at(-1);
    expect(saved?.privateUiMessage).toBeDefined();
    expect(saved?.provider.modelId).toBe(MODEL_ID);
  });

  it('h. a failed build on an approval suspension keeps the suspension, with no seal', async () => {
    const run = await runScripted({
      script: datedLookup,
      tools: bookingTools(),
      ports: summaryFailsAfterFirstStep(),
      toolApproval: async () => 'user-approval',
    });
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'suspended',
      visibleText: null,
      seal: 'open (last chunk tool-approval-request)',
      checkpoint: {
        stepIndex: 1,
        terminalError: null,
        terminalFinishReason: null,
        terminalSuspension: 'approval',
      },
      lastAttempt: 'completed',
    });
    expect(run.logged).not.toContainEqual(COMMIT_REFUSED);
  });

  it('i. a refused seal is logged as the seal, not the commit', async () => {
    const inner = createInMemoryTurnDurability();
    const refusing = {
      ...inner,
      writeChunk: async (write: Parameters<NonNullable<typeof inner.writeChunk>>[0]) => {
        if (write.chunk.type === 'finish' && write.chunk.finishReason === 'error') {
          throw new Error('durable stream refused the chunk');
        }
        await inner.writeChunk?.(write);
      },
    };
    const run = await runScripted({
      script: () => ({ text: SAME_PREAMBLE, calls: [SAME_LOOKUP] }),
      tools: bookingTools(),
      ports: { turnDurability: refusing },
    });
    expect(run.result).toMatchObject({ ok: false, error: { kind: 'model_outcome_unknown' } });
    expect(run.logged).toContainEqual(SEAL_REFUSED);
    expect(run.logged).not.toContainEqual(COMMIT_REFUSED);
  });
});

describe('RUN-END-2 v1.1: an ending step never needs the next step prepared', () => {
  const ending = (
    terminalError: string | null,
    terminalFinishReason: string | null,
    stepIndex: number
  ) => ({
    stepIndex,
    terminalError,
    terminalFinishReason,
    terminalSuspension: null,
  });

  it('j. the repetition guard keeps its own kind when the build after its step fails (C1)', async () => {
    const run = await runScripted({
      script: () => ({ text: SAME_PREAMBLE, calls: [SAME_LOOKUP] }),
      tools: bookingTools(),
      ports: summaryFailsOnBuild(4),
    });
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'failed:repetition_detected',
      visibleText: 'The model repeated itself and the turn was stopped.',
      seal: 'finish(error)',
      checkpoint: ending('repetition_detected', null, 3),
      lastAttempt: 'completed',
    });
  });

  it('k. the judge keeps its own kind when the build after its step fails (C2)', async () => {
    const run = await runScripted({
      script: () => ({ calls: [SAME_LOOKUP] }),
      tools: bookingTools(),
      progressJudge: stubJudge('stuck').judge,
      ports: summaryFailsOnBuild(4),
    });
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'failed:no_progress_judged',
      visibleText: 'The run stopped making progress and the turn was stopped.',
      seal: 'finish(error)',
      checkpoint: ending('no_progress_judged', null, 3),
      lastAttempt: 'completed',
    });
  });

  it('l. a plain answer completes when the build after it fails (C5)', async () => {
    const run = await runScripted({
      script: () => ({ text: 'The Harbour Cafe is booked for 09:00 on Tuesday.' }),
      tools: bookingTools(),
      ports: summaryFailsOnBuild(2),
    });
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'completed',
      visibleText: null,
      seal: 'finish(stop)',
      checkpoint: ending(null, 'stop', 1),
      lastAttempt: 'completed',
    });
  });

  it('m. an ask_user question yields when the build after it fails (C5)', async () => {
    const run = await runScripted({
      script: () => ({
        calls: [
          {
            toolName: 'ask_user',
            input: {
              prompt: 'Morning or afternoon for the Harbour Cafe clean?',
              options: [{ label: 'Morning' }, { label: 'Afternoon' }],
            },
          },
        ],
      }),
      tools: buildAskUserTools(),
      ports: summaryFailsOnBuild(2),
    });
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'completed',
      visibleText: null,
      seal: 'finish(stop)',
      checkpoint: ending(null, 'stop', 1),
      lastAttempt: 'completed',
    });
  });

  it('n. an output-limit stop keeps its own kind when the build after it fails (R7)', async () => {
    const run = await runScripted({
      script: () => ({ text: 'Bookings for Monday: the Hendersons at 9', finish: 'length' }),
      tools: bookingTools(),
      ports: summaryFailsOnBuild(2),
    });
    expect(outcomeOf(run.result, run.durability)).toEqual({
      turn: 'failed:output_limit_exceeded',
      visibleText: 'The model output limit was reached.',
      seal: 'finish(length)',
      checkpoint: ending('output_limit_exceeded', null, 1),
      lastAttempt: 'completed',
    });
  });
});
