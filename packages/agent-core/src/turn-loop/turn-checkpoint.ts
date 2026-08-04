import { providerDescriptorSchema } from '@worksmith/protocol';
import { asSchema, type FlexibleSchema, type ModelMessage, type ToolSet } from 'ai';

import { err, ok, type Result } from '../shared/result.js';
import { canonicalHash } from './canonical-hash.js';
import { assembleStepContext } from './context-compaction.js';
import {
  loadedToolNamesFromSteps,
  prepareStepMessages,
  selectTaskActiveToolNames,
} from './prepare-task-step.js';
import { safeLogContext, safeTurnError } from './safe-errors.js';
import { originalToolExecuteSource } from './tool-definition-fingerprint.js';
import { stepToolNames } from './turn-helpers.js';
import type {
  ProviderDescriptor,
  RunAgentTurnError,
  RunAgentTurnPorts,
  RunAgentTurnResult,
  StepSnapshot,
  TurnCheckpoint,
  TurnExecutionResult,
} from './types.js';

export async function buildCheckpoint(input: {
  readonly ports: RunAgentTurnPorts;
  readonly runId: string;
  readonly inputMessageId: string;
  readonly revision: number;
  readonly generation: number;
  readonly stepIndex: number;
  readonly provider: ProviderDescriptor;
  readonly instructions: string;
  readonly runtimeContext: TurnCheckpoint['runtimeContext'];
  readonly toolDefinitionHash: string;
  readonly maxOutputTokens: number;
  readonly maxSteps: number;
  readonly messages: readonly ModelMessage[];
  readonly steps: readonly StepSnapshot[];
  readonly uiMessages: TurnCheckpoint['uiMessages'];
  readonly availableToolNames: readonly string[];
  readonly terminalFinishReason?: TurnCheckpoint['terminalFinishReason'];
  readonly terminalError?: RunAgentTurnError;
  readonly terminalSuspension?: TurnCheckpoint['terminalSuspension'];
  readonly skipAssembly?: boolean;
}): Promise<Result<TurnCheckpoint, RunAgentTurnError>> {
  try {
    const assembled = input.skipAssembly
      ? { messages: input.messages }
      : await assembleStepContext({
          hooks: input.ports.assembleContextHooks,
          messages: input.messages,
        });
    const messages = input.skipAssembly
      ? assembled.messages
      : prepareStepMessages<ModelMessage>(assembled.messages);
    const activeTools = (await input.ports.suspension?.isSuspended())
      ? []
      : selectTaskActiveToolNames({
          availableToolNames: input.availableToolNames,
          stepNumber: input.stepIndex,
          priorToolNames: input.steps.flatMap(stepToolNames),
          loadedToolNames: loadedToolNamesFromSteps(input.steps),
        });
    return ok({
      runId: input.runId,
      inputMessageId: input.inputMessageId,
      revision: input.revision,
      generation: input.generation,
      stepIndex: input.stepIndex,
      provider: input.provider,
      instructions: input.instructions,
      runtimeContext: input.runtimeContext,
      toolDefinitionHash: input.toolDefinitionHash,
      maxOutputTokens: input.maxOutputTokens,
      maxSteps: input.maxSteps,
      messages,
      activeTools,
      steps: input.steps,
      uiMessages: input.uiMessages,
      ...(input.terminalFinishReason ? { terminalFinishReason: input.terminalFinishReason } : {}),
      ...(input.terminalError ? { terminalError: input.terminalError } : {}),
      ...(input.terminalSuspension ? { terminalSuspension: input.terminalSuspension } : {}),
      inputHash: await checkpointInputHash({ ...input, messages, activeTools }),
    });
  } catch {
    input.ports.logger.error('context assembly failed; failing turn', {
      runId: input.runId,
      stepNumber: input.stepIndex,
      ...safeLogContext('context_assembly_failed'),
    });
    return err(safeTurnError('model_stream_failed'));
  }
}

export async function advanceCheckpointForApproval(
  checkpoint: TurnCheckpoint,
  responseMessage: ModelMessage
): Promise<TurnCheckpoint> {
  const { terminalSuspension: _terminalSuspension, ...resumed } = checkpoint;
  const messages = [...checkpoint.messages, responseMessage];
  return {
    ...resumed,
    revision: checkpoint.revision + 1,
    messages,
    inputHash: await checkpointInputHash({ ...checkpoint, messages }),
  };
}

async function checkpointInputHash(input: {
  readonly provider: ProviderDescriptor;
  readonly instructions: string;
  readonly runtimeContext: TurnCheckpoint['runtimeContext'];
  readonly toolDefinitionHash: string;
  readonly maxOutputTokens: number;
  readonly maxSteps: number;
  readonly messages: readonly ModelMessage[];
  readonly activeTools: readonly string[];
}): Promise<string> {
  return canonicalHash({
    provider: input.provider,
    instructions: input.instructions,
    runtimeContext: input.runtimeContext,
    toolDefinitionHash: input.toolDefinitionHash,
    maxOutputTokens: input.maxOutputTokens,
    maxSteps: input.maxSteps,
    messages: input.messages,
    activeTools: input.activeTools,
  });
}

export async function describeProvider(
  ports: RunAgentTurnPorts,
  agentId: string,
  modelId: string
): Promise<Result<ProviderDescriptor, RunAgentTurnError>> {
  try {
    const descriptor = providerDescriptorSchema.safeParse(
      await ports.providerDescriptor.describe({ agentId, modelId })
    );
    if (!descriptor.success || descriptor.data.modelId !== modelId) {
      return err(safeTurnError('validation'));
    }
    return ok(descriptor.data);
  } catch {
    return err(safeTurnError('validation'));
  }
}

export function positiveOption(
  value: number | undefined,
  fallback: number,
  _name: string
): Result<number, RunAgentTurnError> {
  const selected = value ?? fallback;
  return Number.isSafeInteger(selected) && selected > 0
    ? ok(selected)
    : err(safeTurnError('validation'));
}

export function terminalError(
  finishReason: TurnExecutionResult['finishReason'],
  _maxSteps: number
): Result<RunAgentTurnResult, RunAgentTurnError> {
  if (finishReason === 'length') {
    return err(safeTurnError('output_limit_exceeded'));
  }
  return err(
    safeTurnError(finishReason === 'tool-calls' ? 'step_limit_exceeded' : 'model_stream_failed')
  );
}

export function hasResolvedToolCalls(step: StepSnapshot): boolean {
  const calls = step.toolCalls?.length ?? 0;
  const results = step.toolResults?.length ?? 0;
  return calls > 0 && results >= calls;
}

/** Structural tool failures are ordinary terminal failures, never lifecycle sentinels. */
export function hasErroredToolCalls(step: StepSnapshot): boolean {
  const explicitErrors = step.toolErrors;
  if (Array.isArray(explicitErrors) && explicitErrors.length > 0) return true;
  return [...(step.toolResults ?? []), ...(Array.isArray(step.content) ? step.content : [])].some(
    (value) => {
      if (value === null || typeof value !== 'object') return false;
      const record = value as Record<string, unknown>;
      return (
        record.type === 'tool-error' ||
        record.type === 'tool-input-error' ||
        record.type === 'tool-output-error' ||
        record.state === 'input-error' ||
        record.state === 'output-error' ||
        Object.hasOwn(record, 'error')
      );
    }
  );
}

export async function fingerprintTools(tools: ToolSet): Promise<string> {
  return canonicalHash(
    await Promise.all(
      Object.entries(tools)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(async ([name, definition]) => {
          const record = definition as Record<string, unknown>;
          return {
            name,
            description: record.description ?? null,
            execute:
              originalToolExecuteSource(definition as object) ??
              (typeof record.execute === 'function' ? String(record.execute) : null),
            inputSchema: await fingerprintToolSchema(record.inputSchema),
            outputSchema: await fingerprintToolSchema(record.outputSchema),
            providerOptions: fingerprintUnknown(record.providerOptions, 0, new Set<object>()),
          };
        })
    )
  );
}

/**
 * Fingerprint a tool schema by the JSON schema the SDK dispatches and validates
 * against — never by walking the schema object itself. A zod schema MUTATES on
 * first use (lazy internal caches populate on the first parse), so a structural
 * walk hashes the SAME definition differently before and after the SDK
 * validates a tool call with it. Observed live: an approved fs.write resumed in
 * the same session, the rebuilt identical toolset re-hashed differently, and
 * the resume was refused as a tool-definition change before any dispatch — no
 * file, no footprint, and the user saw only the opaque boundary error.
 */
async function fingerprintToolSchema(value: unknown): Promise<unknown> {
  if (value === undefined || value === null) return null;
  try {
    const jsonSchema = await asSchema(value as FlexibleSchema<unknown>).jsonSchema;
    // canonicalHash rejects undefined values and non-plain objects; the JSON
    // round trip normalizes them away deterministically (and throws into the
    // fallback for anything unserializable, e.g. a cyclic user-supplied schema).
    return JSON.parse(JSON.stringify(jsonSchema)) as unknown;
  } catch {
    // Not a convertible schema: fall back to the structural walk.
    return fingerprintUnknown(value, 0, new Set<object>());
  }
}

function fingerprintUnknown(value: unknown, depth: number, seen: Set<object>): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  )
    return value;
  if (typeof value === 'function') return { function: String(value) };
  if (typeof value !== 'object') return String(value);
  if (depth >= 5) return { constructor: value.constructor?.name ?? 'Object', truncated: true };
  if (seen.has(value)) return { constructor: value.constructor?.name ?? 'Object', circular: true };
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => fingerprintUnknown(item, depth + 1, seen));
  }
  return {
    constructor: value.constructor?.name ?? 'Object',
    entries: Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, fingerprintUnknown(item, depth + 1, seen)])
    ),
  };
}
