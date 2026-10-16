import { asSchema, InvalidToolInputError, type ToolSet } from 'ai';
import {
  getToolResultSummarizer,
  type ToolResultEvidenceSummary,
} from '../capability-boundary/tool-evidence.js';
import type { ToolResultSpill } from '../spill/policy.js';
import {
  ToolDispatchDeferredError,
  ToolDispatchDeniedError,
  withToolDispatchGuard,
} from '../tools/dispatch-deferral.js';
import {
  ToolDispatchCancelledError,
  withExecutionAbortSignal,
} from '../tools/execution-control.js';
import { canonicalSha256Hex } from './canonical-hash.js';
import {
  AmbiguousToolEffectError,
  InterruptedToolDeliveryError,
  ToolLifecycleFailureError,
} from './in-memory-tool-lifecycle.js';
import { safeLogContext } from './safe-errors.js';
import { registerOriginalToolExecute } from './tool-definition-fingerprint.js';
import { withToolEffectExecutionContext } from './tool-execution-context.js';
import { toolOperationId } from './tool-operation-identity.js';
import type {
  CachedToolResult,
  Cancellation,
  EvidenceToolCallFinishEvent,
  Logger,
  ToolLifecyclePort,
  ToolOperation,
  ToolReservation,
} from './types.js';

export function summarizeToolResultForEvidence(input: {
  readonly tool: unknown;
  readonly event: EvidenceToolCallFinishEvent;
  readonly logger: Logger;
  readonly runId: string;
}): ToolResultEvidenceSummary | null {
  if (!input.event.success) return null;
  const summarizer = getToolResultSummarizer(input.tool);
  if (!summarizer) return null;
  try {
    return summarizer(input.event.toolCall.input, input.event.output) ?? null;
  } catch {
    input.logger.warn('tool summarizeResult failed', {
      runId: input.runId,
      toolName: input.event.toolCall.toolName,
      ...safeLogContext('tool_summary_failed'),
    });
    return null;
  }
}

export function wrapToolsWithToolFinishCallback(
  tools: ToolSet,
  callback: ((event: EvidenceToolCallFinishEvent) => Promise<void>) | undefined,
  now: () => number,
  logger: Logger = { info: () => {}, warn: () => {}, error: () => {} },
  lifecycle?: {
    readonly runId: string;
    readonly port: ToolLifecyclePort;
    readonly cancellation: Cancellation;
  },
  /**
   * The spill policy (§3.2-8), applied to a settled tool result BEFORE the
   * durable lifecycle records it — so the attempt ledger, a replayed cached
   * result and the model all carry byte-identical text, and a replay never
   * spills a second time. Omitted leaves every result inline (today's
   * behaviour); a spill failure inside it returns the original, so this can
   * never fail a tool call.
   */
  spill?: ToolResultSpill
): ToolSet {
  let fallbackSequence = 0;
  return Object.fromEntries(
    Object.entries(tools).map(([toolName, definition]) => {
      const executable = definition as { readonly execute?: unknown };
      if (typeof executable.execute !== 'function') {
        return [toolName, definition] as const;
      }
      const execute = executable.execute as (input: unknown, options?: unknown) => unknown;
      const wrappedDefinition = {
        ...definition,
        async execute(input: unknown, options?: unknown): Promise<unknown> {
          const startedAt = now();
          fallbackSequence += 1;
          const suppliedToolCallId = toolCallIdFromOptions(options);
          const toolCallId = suppliedToolCallId ?? `${toolName}:unknown:${fallbackSequence}`;
          const toolCall = { toolCallId, toolName, input };
          const inputHash = lifecycle ? await canonicalSha256Hex(input) : undefined;
          let executionOptions = lifecycle
            ? withExecutionAbortSignal(options, lifecycle.cancellation.abortSignal)
            : options;
          const operation: ToolOperation | undefined =
            lifecycle && inputHash
              ? {
                  operationId: await toolOperationId({
                    runId: lifecycle.runId,
                    toolCallId,
                    toolName,
                    inputHash,
                  }),
                  runId: lifecycle.runId,
                  toolCallId,
                  toolName,
                  inputHash,
                  input,
                }
              : undefined;
          if (lifecycle && operation) {
            await refuseInvalidInput(toolName, definition, input);
            if (!suppliedToolCallId) {
              throw new ToolLifecycleFailureError(
                operation,
                'beforeExecute',
                new Error('durable tool execution requires a provider toolCallId')
              );
            }
            if (await isCancelled(lifecycle.cancellation, options)) throw cancellationError();
            let reservation: ToolReservation;
            try {
              reservation = await lifecycle.port.beforeExecute(operation);
            } catch (cause) {
              throw new ToolLifecycleFailureError(operation, 'beforeExecute', cause);
            }
            if (reservation.kind === 'cached') return replayCachedResult(reservation.result);
            if (reservation.kind === 'ambiguous') {
              throw new AmbiguousToolEffectError(operation, reservation.reason);
            }
            if (reservation.kind === 'interrupted') {
              throw new InterruptedToolDeliveryError(operation, reservation.reason);
            }
            executionOptions = withToolEffectExecutionContext(
              executionOptions,
              reservation.executionContext
            );
          }
          if (lifecycle && operation && lifecycle.port.beforeDispatch) {
            const current = operation;
            executionOptions = withToolDispatchGuard(executionOptions, () =>
              lifecycle.port.beforeDispatch!(current)
            );
          }
          try {
            if (lifecycle && (await isCancelled(lifecycle.cancellation, options))) {
              throw cancellationError();
            }
            const settled = await execute(input, executionOptions);
            // Streaming results are not a measurable model-visible payload, so
            // they bypass the policy rather than being buffered to size them.
            const result =
              spill && !isAsyncIterable(settled)
                ? await spill(toolName, settled, toolCallId)
                : settled;
            if (isAsyncIterable(result)) {
              return wrapAsyncIterable(
                result,
                toolCall,
                startedAt,
                now,
                callback,
                logger,
                lifecycle,
                operation
              );
            }
            if (lifecycle && operation) {
              // This is the fail-closed durable/audit boundary. Evidence text
              // enrichment below remains intentionally best-effort.
              try {
                await lifecycle.port.afterExecute({
                  operation,
                  result: { kind: 'value', value: result },
                });
              } catch (cause) {
                throw new ToolLifecycleFailureError(operation, 'afterExecute', cause);
              }
            }
            await notifyToolFinish(
              callback,
              {
                toolCall,
                success: true,
                output: result,
                durationMs: now() - startedAt,
              },
              logger
            );
            return result;
          } catch (error) {
            if (error instanceof ToolDispatchDeniedError) {
              if (lifecycle && operation)
                await lifecycle.port.afterExecute({ operation, result: error.result });
              return replayCachedResult(error.result);
            }
            if (
              error instanceof AmbiguousToolEffectError ||
              error instanceof ToolLifecycleFailureError
            )
              throw error;
            if (lifecycle && operation) {
              let disposition: 'failed' | 'ambiguous';
              try {
                disposition = await lifecycle.port.onError({ operation, error });
              } catch (cause) {
                throw new ToolLifecycleFailureError(operation, 'onError', cause);
              }
              if (disposition === 'ambiguous') {
                throw new AmbiguousToolEffectError(
                  operation,
                  'external effect may have completed; automatic retry is suspended'
                );
              }
            }
            if (error instanceof ToolDispatchDeferredError) throw error;
            await notifyToolFinish(
              callback,
              {
                toolCall,
                success: false,
                error,
                durationMs: now() - startedAt,
              },
              logger
            );
            throw error;
          }
        },
      };
      registerOriginalToolExecute(wrappedDefinition, execute as (...args: never[]) => unknown);
      return [toolName, wrappedDefinition] as const;
    })
  ) as ToolSet;
}

async function* wrapAsyncIterable(
  iterable: AsyncIterable<unknown>,
  toolCall: EvidenceToolCallFinishEvent['toolCall'],
  startedAt: number,
  now: () => number,
  callback: ((event: EvidenceToolCallFinishEvent) => Promise<void>) | undefined,
  logger: Logger,
  lifecycle?: {
    readonly runId: string;
    readonly port: ToolLifecyclePort;
    readonly cancellation: Cancellation;
  },
  operation?: ToolOperation
): AsyncIterable<unknown> {
  let output: unknown;
  const items: unknown[] = [];
  let executionError: unknown;
  try {
    for await (const part of iterable) {
      output = part;
      items.push(part);
      yield part;
    }
  } catch (error) {
    executionError = error;
  }
  if (executionError === undefined && lifecycle && operation) {
    try {
      await lifecycle.port.afterExecute({
        operation,
        result: { kind: 'async_iterable', items },
      });
    } catch (cause) {
      throw new ToolLifecycleFailureError(operation, 'afterExecute', cause);
    }
  }
  if (executionError !== undefined && lifecycle && operation) {
    let disposition: 'failed' | 'ambiguous';
    try {
      disposition = await lifecycle.port.onError({ operation, error: executionError });
    } catch (cause) {
      throw new ToolLifecycleFailureError(operation, 'onError', cause);
    }
    if (disposition === 'ambiguous') {
      throw new AmbiguousToolEffectError(
        operation,
        'external effect may have completed; automatic retry is suspended'
      );
    }
  }
  await notifyToolFinish(
    callback,
    executionError === undefined
      ? { toolCall, success: true, output, durationMs: now() - startedAt }
      : { toolCall, success: false, error: executionError, durationMs: now() - startedAt },
    logger
  );
  if (executionError !== undefined) throw executionError;
}

function replayCachedResult(result: CachedToolResult): unknown {
  if (result.kind === 'value') return result.value;
  return (async function* replay(): AsyncIterable<unknown> {
    for (const item of result.items) yield item;
  })();
}

async function notifyToolFinish(
  callback: ((event: EvidenceToolCallFinishEvent) => Promise<void>) | undefined,
  event: EvidenceToolCallFinishEvent,
  logger: Logger
): Promise<void> {
  if (!callback) return;
  try {
    await callback(event);
  } catch {
    logger.warn('tool finish callback failed', {
      toolName: event.toolCall.toolName,
      toolCallId: event.toolCall.toolCallId,
      ...safeLogContext('tool_finish_callback_failed'),
    });
  }
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  );
}

/**
 * CL-362: refuse input the tool's own schema rejects BEFORE any effect is
 * reserved, with the SDK's typed error. The SDK normally validates first; this
 * holds for every caller that reaches `execute` another way, so a manual tool is
 * never left in doubt by arguments it never acted on.
 */
async function refuseInvalidInput(toolName: string, definition: unknown, input: unknown) {
  const inputSchema = (definition as { readonly inputSchema?: unknown }).inputSchema;
  if (inputSchema === undefined) return;
  const validation = await asSchema(inputSchema as Parameters<typeof asSchema>[0]).validate?.(
    input
  );
  if (validation === undefined || validation.success) return;
  throw new InvalidToolInputError({
    toolName,
    toolInput: JSON.stringify(input) ?? '',
    cause: validation.error,
  });
}

function cancellationError(): Error {
  return new ToolDispatchCancelledError();
}

async function isCancelled(cancellation: Cancellation, options: unknown): Promise<boolean> {
  return (
    cancellation.abortSignal.aborted ||
    abortSignalFromOptions(options)?.aborted === true ||
    (await cancellation.isCancelled())
  );
}

function abortSignalFromOptions(options: unknown): AbortSignal | null {
  if (options === null || typeof options !== 'object') return null;
  const signal = (options as { readonly abortSignal?: unknown }).abortSignal;
  return signal instanceof AbortSignal ? signal : null;
}

function toolCallIdFromOptions(options: unknown): string | null {
  if (options === null || typeof options !== 'object') return null;
  const record = options as { toolCallId?: unknown; id?: unknown };
  const value = record.toolCallId ?? record.id;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
