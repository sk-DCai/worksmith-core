import { providerDescriptorSchema } from '@worksmith/protocol';
import { asSchema, type FlexibleSchema, type ModelMessage, type ToolSet } from 'ai';

import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import { err, ok, type Result } from '../shared/result.js';
import { canonicalHash } from './canonical-hash.js';
import type { CapabilityEpoch } from './capability-epoch.js';
import { assembleStepContext } from './context-compaction.js';
import { selectTaskActiveToolNames } from './prepare-task-step.js';
import { invalidTurn, safeLogContext, safeTurnError } from './safe-errors.js';
import {
  opaqueToolSchemaInstanceIdentity,
  originalToolExecuteSource,
  toolSchemaSemanticIdentity,
} from './tool-definition-fingerprint.js';
import { isToolError, toolStepOutcome } from './tool-step-outcome.js';
import { carryTurnContext } from './turn-context-carry.js';
import type {
  Logger,
  ModelStepResult,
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
  readonly instructionFragments?: TurnCheckpoint['instructionFragments'];
  readonly runtimeContext: TurnCheckpoint['runtimeContext'];
  readonly toolDefinitionHash: string;
  readonly maxOutputTokens: number;
  readonly maxSteps: number;
  readonly messages: readonly ModelMessage[];
  readonly steps: readonly StepSnapshot[];
  readonly uiMessages: TurnCheckpoint['uiMessages'];
  readonly privateUiMessage?: TurnCheckpoint['privateUiMessage'];
  readonly availableToolNames: readonly string[];
  readonly terminalFinishReason?: TurnCheckpoint['terminalFinishReason'];
  readonly terminalError?: RunAgentTurnError;
  readonly terminalSuspension?: TurnCheckpoint['terminalSuspension'];
  readonly skipAssembly?: boolean;
  /**
   * The turn's compaction hooks — the DEFAULT, which an explicitly composed
   * `ports.assembleContextHooks` overrides.
   *
   * Compaction is per turn, not per composition: the summary key, the capability
   * epoch, the system prompt and the tool set are all turn-scoped (plan §3.2-6,
   * RFC C-37/C-38), and a port composed once at startup cannot hold any of them.
   * So the turn builds them, and production leaves the port absent.
   *
   * The port still WINS where it is named, because a composition that supplies
   * its own hooks is making a deliberate statement about this run's context
   * assembly — a test pinning the boundary's failure mode, or a host with its own
   * policy — and per-turn defaults that silently outrank it would make that
   * statement unobservable.
   */
  readonly hooks?: AssembleContextHooks;
  /** C-38's stamp for this turn, carried onto the checkpoint for seam 2. */
  readonly capabilityEpoch?: CapabilityEpoch;
}): Promise<Result<TurnCheckpoint, RunAgentTurnError>> {
  try {
    const assembled = input.skipAssembly
      ? { messages: input.messages }
      : await assembleStepContext({
          hooks: input.ports.assembleContextHooks ?? input.hooks,
          messages: input.messages,
        });
    // L2-3: a mid-run compaction must not strip this turn's context block.
    // L2-4: no per-step cut. The surface only grows at the end between
    // compactions, so every step re-reads the one before it from cache.
    const messages = input.skipAssembly
      ? assembled.messages
      : carryTurnContext(input.messages, assembled.messages);
    // L2-3: one tool list for every step, suspended or resumed. Emptying it
    // while suspended changed the bytes a resumed step sent (and on Bedrock an
    // empty tool list is not a safe way to stop tool calls, CL-201); a
    // suspended run is refused at execution instead (suspension-refusal.ts).
    const activeTools = selectTaskActiveToolNames({ availableToolNames: input.availableToolNames });
    return ok({
      runId: input.runId,
      inputMessageId: input.inputMessageId,
      revision: input.revision,
      generation: input.generation,
      stepIndex: input.stepIndex,
      provider: input.provider,
      instructions: input.instructions,
      ...(input.instructionFragments ? { instructionFragments: input.instructionFragments } : {}),
      runtimeContext: input.runtimeContext,
      toolDefinitionHash: input.toolDefinitionHash,
      maxOutputTokens: input.maxOutputTokens,
      maxSteps: input.maxSteps,
      messages,
      activeTools,
      steps: input.steps,
      uiMessages: input.uiMessages,
      ...(input.privateUiMessage ? { privateUiMessage: input.privateUiMessage } : {}),
      ...(input.terminalFinishReason ? { terminalFinishReason: input.terminalFinishReason } : {}),
      ...(input.terminalError ? { terminalError: input.terminalError } : {}),
      ...(input.terminalSuspension ? { terminalSuspension: input.terminalSuspension } : {}),
      ...(input.capabilityEpoch ? { capabilityEpoch: input.capabilityEpoch } : {}),
      inputHash: await checkpointInputHash({ ...input, messages, activeTools }),
    });
  } catch {
    // The caller says what the turn does next (RUN-END-2: a step may pause).
    input.ports.logger.error('context assembly failed', {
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

/**
 * The same step, one revision on, with `messages` appended and `inputHash`
 * recomputed over them: the shape of every non-model checkpoint write (L1-4's
 * relayed messages). The hash is what the durable attempt row is checked
 * against, so it is recomputed with the one recipe below, never carried.
 */
export async function appendCheckpointMessages(
  checkpoint: TurnCheckpoint,
  appended: readonly ModelMessage[]
): Promise<TurnCheckpoint> {
  const messages = [...checkpoint.messages, ...appended];
  return {
    ...checkpoint,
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
      return err(invalidTurn(ports.logger, 'provider_descriptor_invalid'));
    }
    return ok(descriptor.data);
  } catch {
    return err(invalidTurn(ports.logger, 'provider_descriptor_invalid'));
  }
}

export function positiveOption(
  value: number | undefined,
  fallback: number,
  logger: Pick<Logger, 'warn'>
): Result<number, RunAgentTurnError> {
  const selected = value ?? fallback;
  return Number.isSafeInteger(selected) && selected > 0
    ? ok(selected)
    : err(invalidTurn(logger, 'turn_option_invalid'));
}

/**
 * The turn failure a finish reason MEANS, or `null` when it means the model
 * finished normally (`stop`) or is mid-turn (`tool-calls`).
 *
 * WHY THIS IS A FUNCTION AND NOT A SWITCH AT THE END OF THE LOOP. It used to be
 * exactly that — a switch on `stepResult.finishReason` after the step had
 * already been committed. But the commit is what makes the run terminal: a
 * checkpoint carrying `terminalFinishReason` is written with run status
 * `completed`, and the switch's `err(...)` afterwards was then dropped by the
 * coordinator, whose failure write is guarded on the run still being `running`.
 * So every non-`stop` finish reason — `content-filter` above all (F-22: three
 * reproductions of a blank answer with thumbs up/down and no retry) — settled
 * as a clean success that the code one screen below believed it had failed.
 *
 * Classifying BEFORE the commit is the fix: the same answer now decides the
 * durable status, the terminal envelope, and the returned error, so those three
 * cannot disagree. `content-filter` gets its own kind because the user is
 * entitled to know the reply was suppressed rather than lost.
 */
export function finishReasonError(
  finishReason: TurnExecutionResult['finishReason']
): RunAgentTurnError | null {
  switch (finishReason) {
    case 'stop':
    case 'tool-calls':
      return null;
    case 'length':
      return safeTurnError('output_limit_exceeded');
    case 'content-filter':
      return safeTurnError('content_filtered');
    default:
      // `error`, `other`, and any finish reason a future SDK adds: the stream
      // ended without a usable answer and we cannot say more than that.
      return safeTurnError('model_stream_failed');
  }
}

/**
 * The turn result for a checkpoint that was already made terminal by its finish
 * reason. Only reachable for checkpoints written before {@link finishReasonError}
 * became the durable classifier — those could carry a non-`stop`
 * `terminalFinishReason` — plus the `tool-calls` step-limit shape.
 */
export function terminalError(
  finishReason: TurnExecutionResult['finishReason'],
  _maxSteps: number
): Result<RunAgentTurnResult, RunAgentTurnError> {
  if (finishReason === 'tool-calls') return err(safeTurnError('step_limit_exceeded'));
  return err(finishReasonError(finishReason) ?? safeTurnError('model_stream_failed'));
}

export function hasResolvedToolCalls(step: StepSnapshot): boolean {
  const outcome = toolStepOutcome(step);
  return outcome === 'failed' || outcome === 'resolved';
}

/** Unsettled calls remain terminal; a settled error is model-visible feedback. */
export function liveToolStepHasFailure(
  result: Pick<ModelStepResult, 'finishReason' | 'step'>
): boolean {
  return result.finishReason === 'tool-calls' && !hasResolvedToolCalls(result.step);
}

export function hasErroredToolCalls(step: StepSnapshot): boolean {
  return [
    ...(step.toolResults ?? []),
    ...(Array.isArray(step.content) ? step.content : []),
    ...(Array.isArray(step.toolErrors) ? step.toolErrors : []),
  ].some(isToolError);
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
  const validationIdentity = toolSchemaValidationIdentity(value);
  try {
    const jsonSchema = await asSchema(value as FlexibleSchema<unknown>).jsonSchema;
    // canonicalHash rejects undefined values and non-plain objects; the JSON
    // round trip normalizes them away deterministically (and throws into the
    // fallback for anything unserializable, e.g. a cyclic user-supplied schema).
    return {
      jsonSchema: JSON.parse(JSON.stringify(jsonSchema)) as unknown,
      validationIdentity,
    };
  } catch {
    // Not a convertible schema: fall back to the structural walk.
    return {
      structural: fingerprintUnknown(value, 0, new Set<object>()),
      validationIdentity,
    };
  }
}

/**
 * JSON Schema captures provider-visible structure but deliberately erases some
 * runtime validation semantics (for example `z.number().refine(...)`). When an
 * opaque validator has no explicit immutable identity, use a process-unique
 * schema-instance token so a reconstructed definition fails closed instead of
 * silently resuming across validation or authorization changes.
 */
function toolSchemaValidationIdentity(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const explicit = toolSchemaSemanticIdentity(value);
  if (explicit) return `explicit:${explicit}`;
  return hasOpaqueRuntimeValidation(value)
    ? `opaque:${opaqueToolSchemaInstanceIdentity(value)}`
    : null;
}

const OPAQUE_ZOD_TYPES = new Set([
  'ZodCatch',
  'ZodDefault',
  'ZodEffects',
  'ZodFunction',
  'ZodLazy',
]);

/**
 * `_def` slots that carry NO input-acceptance semantics, so a function sitting
 * in one of them must not mark a schema as opaquely validating.
 *
 * - `shape` is the object's own field map, walked explicitly above.
 * - `typeName` is a string tag.
 * - `errorMap` is zod's MESSAGE formatter. zod v3 attaches one to every wrapper
 *   built from an inner definition, and `.optional()` is the common case — so
 *   counting it marked ordinary optional fields as opaque validation. Live
 *   consequence (B7 triage, 2026-08-13): `fs.search`, `fs.write_sheet` and
 *   `shell.run` each minted a PROCESS-UNIQUE identity, `toolDefinitionHash`
 *   therefore differed across a utility restart, and every approved resume
 *   after a restart was refused as a tool-definition change — the run settled
 *   `failed` with the opaque boundary error, no file and no footprint. A
 *   message formatter cannot change which inputs a schema accepts, so it is
 *   irrelevant to "is this definition still the same contract".
 *
 * Genuinely opaque wrappers (`ZodEffects`, `ZodDefault`, `ZodCatch`, `ZodLazy`,
 * `ZodFunction`) are still caught by {@link OPAQUE_ZOD_TYPES}, and any other
 * function-valued `_def` slot still fails closed.
 */
const NON_VALIDATING_DEFINITION_KEYS = new Set(['shape', 'typeName', 'errorMap']);

function hasOpaqueRuntimeValidation(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const record = value as Record<string, unknown>;
  const definition = record._def;
  if (typeof definition === 'object' && definition !== null) {
    const def = definition as Record<string, unknown>;
    if (typeof def.typeName === 'string' && OPAQUE_ZOD_TYPES.has(def.typeName)) return true;
    if (def.typeName === 'ZodObject' && typeof def.shape === 'function') {
      try {
        const shape = def.shape();
        if (
          typeof shape === 'object' &&
          shape !== null &&
          Object.values(shape as Record<string, unknown>).some((item) =>
            hasOpaqueRuntimeValidation(item, seen)
          )
        ) {
          return true;
        }
      } catch {
        return true;
      }
    }
    return Object.entries(def).some(([key, item]) => {
      if (NON_VALIDATING_DEFINITION_KEYS.has(key)) return false;
      if (typeof item === 'function') return true;
      if (Array.isArray(item)) {
        return item.some((child) => hasOpaqueRuntimeValidation(child, seen));
      }
      return hasOpaqueRuntimeValidation(item, seen);
    });
  }
  const standard = record['~standard'];
  return (
    typeof record.validate === 'function' ||
    (typeof standard === 'object' &&
      standard !== null &&
      typeof (standard as { readonly validate?: unknown }).validate === 'function')
  );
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
