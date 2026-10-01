import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { createSafeToolError } from '@worksmith/protocol';
import { simulateReadableStream, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import { createInMemoryApprovalResolution } from '../in-memory-approval-resolution.js';
import {
  AmbiguousToolEffectError,
  createInMemoryToolLifecycle,
} from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { runAgentTurn } from '../run-agent-turn.js';
import { consecutiveToolFailures, toolStepOutcome } from '../tool-step-outcome.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const NO_REDACTION_RECEIPT = { redaction: { applied: false, patterns: [] } } as const;
function baseInput(overrides: Partial<RunAgentTurnInput> = {}): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'hello',
    hasAttachments: false,
    modelId: MODEL_ID,
    agentRunId: 'run-1',
    ...overrides,
  };
}

function basePorts(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
  return {
    history: {
      loadHistory: async () => [],
      loadInboundAttachments: async () => [],
    },
    toolRegistry: { buildTools: async () => ({}) },
    timelineProjection: {
      writeMessageTimeline: async () => ok(undefined),
    },
    modelStepRunner: {
      runModelStep: async () => {
        throw new Error('runner required');
      },
    },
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
    memoryWrite: { upsert: async () => ok(NO_REDACTION_RECEIPT) },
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

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};
function stream(index: number, value: string | null) {
  const chunks: LanguageModelV4StreamPart[] = [{ type: 'stream-start', warnings: [] }];
  if (value === null)
    chunks.push(
      { type: 'text-start', id: 'answer' },
      { type: 'text-delta', id: 'answer', delta: 'Recovered.' },
      { type: 'text-end', id: 'answer' }
    );
  else
    chunks.push({
      type: 'tool-call',
      toolCallId: `call-${index}`,
      toolName: 'check',
      input: JSON.stringify({ value }),
    });
  chunks.push({
    type: 'finish',
    finishReason: { unified: value === null ? 'stop' : 'tool-calls', raw: undefined },
    usage,
  });
  return { stream: simulateReadableStream({ chunks }) };
}
function harness(
  values: readonly (string | null)[],
  gated = false,
  safeFailure = false,
  throwPlain = false
) {
  let calls = 0;
  let effects = 0;
  const seen: unknown[] = [];
  const approved = new Set<string>();
  const durability = createInMemoryTurnDurability();
  const approvals = createInMemoryApprovalResolution();
  const tools = {
    check: tool({
      description: 'Check a value.',
      inputSchema: z.object({ value: z.string().datetime() }),
      execute: async () => {
        effects += 1;
        if (safeFailure) return { ok: false, error: createSafeToolError('not_found') };
        if (throwPlain) throw new Error('EIO: i/o error, open /Users/someone/Bookings/march.csv');
        if (gated) throw new Error('recoverable check error');
        return { ok: true };
      },
    }),
  };
  const model = new MockLanguageModelV4({
    doStream: async (input) => {
      seen.push(input.prompt);
      const value = values[calls++];
      if (value === undefined) throw new Error('unexpected provider generation');
      return stream(calls, value);
    },
  });
  const ports = () =>
    basePorts({
      turnDurability: durability,
      approvalResolution: approvals,
      toolRegistry: { buildTools: async () => tools },
      modelStepRunner: createAiSdkModelStepRunner({
        resolveModel: () => model,
        ...(gated
          ? {
              toolApproval: async ({ toolCallId }: { toolCallId: string }) =>
                approved.has(toolCallId) ? ('approved' as const) : ('user-approval' as const),
            }
          : {}),
      }),
    });
  return {
    durability,
    approvals,
    approved,
    ports,
    seen,
    calls: () => calls,
    effects: () => effects,
  };
}

describe('settled tool errors through ai@7', () => {
  it('hands an invalid argument back to the next model generation', async () => {
    const run = harness(['tomorrow-ish', null]);
    expect((await runAgentTurn(baseInput(), run.ports())).ok).toBe(true);
    expect(run.calls()).toBe(2);
    expect(run.effects()).toBe(0);
    // The model is told which field broke which rule (TOOL-ERR-1).
    expect(JSON.stringify(run.seen[1])).toContain('"field":"value","rule":"bad_format"');
    expect(run.durability.attempts.map((attempt) => attempt.status)).toEqual([
      'completed',
      'completed',
    ]);
  });

  // TOOL-ERRORS-1: a tool that threw used to reach the next generation as the
  // sanitizer's "The model or tool operation did not complete." — no cause, no
  // next move. The raw text (a host path here) must still never reach it.
  it('tells the next generation a tool broke unexpectedly, and to try once more', async () => {
    const run = harness(['2026-09-15T00:00:00Z', null], false, false, true);
    expect((await runAgentTurn(baseInput(), run.ports())).ok).toBe(true);
    const seen = JSON.stringify(run.seen[1]);
    expect(seen).toContain('The tool stopped on an unexpected error and gave no reason.');
    expect(seen).toContain('"nextStep":"Nothing shows the call itself was wrong. Try it once more');
    expect(seen).not.toContain('did not complete');
    expect(seen).not.toContain('/Users/someone');
  });

  it('tells the next generation whether a canonical failure is worth retrying', async () => {
    const run = harness(['2026-09-15T00:00:00Z', null], false, true);
    expect((await runAgentTurn(baseInput(), run.ports())).ok).toBe(true);
    const seen = JSON.stringify(run.seen[1]);
    expect(seen).toContain('No such file.');
    expect(seen).toContain('"nextStep":"Check the path: list the folder');
  });

  it('stops and durably records exactly three consecutive failures', async () => {
    const run = harness(['bad-1', 'bad-2', 'bad-3']);
    const result = await runAgentTurn(baseInput(), run.ports(), { maxSteps: 3 });
    expect(result).toMatchObject({ ok: false, error: { kind: 'tool_failures_exceeded' } });
    expect(run.calls()).toBe(3);
    expect(run.durability.checkpoints.at(-1)?.terminalError?.kind).toBe('tool_failures_exceeded');
    expect((await runAgentTurn(baseInput(), run.ports())).ok).toBe(false);
    expect(run.calls()).toBe(3);
  });

  it('a successful tool step resets the consecutive failure budget', async () => {
    const run = harness(['bad-1', 'bad-2', '2026-09-15T00:00:00Z', 'bad-4', 'bad-5', null]);
    expect((await runAgentTurn(baseInput(), run.ports())).ok).toBe(true);
    expect(run.effects()).toBe(1);
    expect(run.calls()).toBe(6);
    expect(consecutiveToolFailures(run.durability.checkpoints.at(-1)?.steps ?? [])).toBe(2);
  });

  it.each([
    false,
    true,
  ])('approval replay errors consume the durable budget (safe envelope: %s)', async (safeFailure) => {
    const run = harness(
      ['2026-09-15T00:00:00Z', '2026-09-16T00:00:00Z', '2026-09-17T00:00:00Z'],
      true,
      safeFailure
    );
    for (let index = 0; index < 3; index += 1) {
      const result = await runAgentTurn(baseInput(), run.ports());
      expect(result).toMatchObject({ ok: true, value: { suspended: true } });
      const suspension = run.durability.checkpoints.at(-1)?.terminalSuspension;
      if (!suspension?.approvalId) throw new Error('expected approval');
      run.approved.add(suspension.toolCallId);
      run.approvals.setResolution({
        resolutionId: `resolution-${index}`,
        approvalId: suspension.approvalId,
        toolCallId: suspension.toolCallId,
        approved: true,
      });
    }
    const result = await runAgentTurn(baseInput(), run.ports());
    expect(result).toMatchObject({ ok: false, error: { kind: 'tool_failures_exceeded' } });
    expect(run.calls()).toBe(3);
    expect(run.effects()).toBe(3);
    expect(consecutiveToolFailures(run.durability.checkpoints.at(-1)?.steps ?? [])).toBe(3);
    await runAgentTurn(baseInput(), run.ports());
    expect(run.effects()).toBe(3);
    expect(run.calls()).toBe(3);
  });

  it('an ambiguous parallel write remains terminal even if another call then errors', async () => {
    const durability = createInMemoryTurnDurability();
    let dispatches = 0;
    let writes = 0;
    const operation = {
      operationId: 'ambiguous-op',
      runId: 'run-1',
      toolCallId: 'write',
      toolName: 'write',
      inputHash: 'a'.repeat(64),
      input: {},
    };
    const tools = {
      write: tool({
        inputSchema: z.object({}),
        execute: async (): Promise<string> => {
          writes += 1;
          throw new AmbiguousToolEffectError(operation, 'effect unknown');
        },
      }),
      check: tool({
        inputSchema: z.object({}),
        execute: async (): Promise<string> => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error('ordinary error after ambiguous effect');
        },
      }),
    };
    const model = new MockLanguageModelV4({
      doStream: async () => {
        dispatches += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start' as const, warnings: [] },
              { type: 'tool-call' as const, toolCallId: 'write', toolName: 'write', input: '{}' },
              { type: 'tool-call' as const, toolCallId: 'check', toolName: 'check', input: '{}' },
              {
                type: 'finish' as const,
                finishReason: { unified: 'tool-calls' as const, raw: undefined },
                usage,
              },
            ],
          }),
        };
      },
    });
    const ports = () =>
      basePorts({
        turnDurability: durability,
        toolRegistry: { buildTools: async () => tools },
        modelStepRunner: createAiSdkModelStepRunner({ resolveModel: () => model }),
      });
    expect(await runAgentTurn(baseInput(), ports())).toMatchObject({
      ok: true,
      value: { suspended: true, suspension: { kind: 'ambiguous_effect' } },
    });
    expect(durability.attempts[0]?.certainty).toBe('accepted');
    await runAgentTurn(baseInput(), ports());
    expect(dispatches).toBe(1);
    expect(writes).toBe(1);
  });

  it('counts canonical safe failures live but ignores unmarked business payloads', async () => {
    const run = harness(
      ['2026-09-15T00:00:00Z', '2026-09-16T00:00:00Z', '2026-09-17T00:00:00Z'],
      false,
      true
    );
    expect(await runAgentTurn(baseInput(), run.ports())).toMatchObject({
      ok: false,
      error: { kind: 'tool_failures_exceeded' },
    });
    expect(run.calls()).toBe(3);
    expect(run.effects()).toBe(3);
    const checkpoint = run.durability.checkpoints.at(-1);
    expect(consecutiveToolFailures(checkpoint?.steps ?? [])).toBe(3);
    await runAgentTurn(baseInput(), run.ports());
    expect(run.effects()).toBe(3);
    expect(
      toolStepOutcome({
        toolCalls: [{ toolCallId: 'a' }],
        toolResults: [
          {
            toolCallId: 'a',
            output: { ok: false, error: { code: 'not_found', message: 'No such file.' } },
          },
        ],
      })
    ).toBe('resolved');
  });

  it('duplicate result identities cannot settle an unresolved sibling', () => {
    expect(
      toolStepOutcome({
        toolCalls: [{ toolCallId: 'a' }, { toolCallId: 'b' }],
        toolResults: [
          { toolCallId: 'a', output: 1 },
          { toolCallId: 'a', output: 1 },
        ],
      })
    ).toBe('unresolved');
  });

  it('a mixed successful/error step resets the all-failed budget', () => {
    const failed = {
      toolCalls: [{ toolCallId: 'a' }],
      content: [{ type: 'tool-error', toolCallId: 'a', error: 'failed' }],
    };
    const mixed = {
      ...failed,
      toolCalls: [{ toolCallId: 'a' }, { toolCallId: 'b' }],
      toolResults: [{ toolCallId: 'b', output: 1 }],
    };
    expect(consecutiveToolFailures([failed, failed, mixed, failed])).toBe(1);
  });
});
