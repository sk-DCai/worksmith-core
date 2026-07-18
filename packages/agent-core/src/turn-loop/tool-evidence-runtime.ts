import type { ToolSet } from 'ai';

import {
  getToolResultSummarizer,
  type ToolResultEvidenceSummary,
} from '../capability-boundary/tool-evidence.js';
import { errorMessage } from './turn-helpers.js';
import type { EvidenceToolCallFinishEvent, Logger } from './types.js';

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
  } catch (cause) {
    input.logger.warn('tool summarizeResult failed', {
      runId: input.runId,
      toolName: input.event.toolCall.toolName,
      error: errorMessage(cause),
    });
    return null;
  }
}

export function wrapToolsWithToolFinishCallback(
  tools: ToolSet,
  callback: (event: EvidenceToolCallFinishEvent) => Promise<void>,
  now: () => number,
  logger: Logger = { info: () => {}, warn: () => {}, error: () => {} }
): ToolSet {
  let fallbackSequence = 0;
  return Object.fromEntries(
    Object.entries(tools).map(([toolName, definition]) => {
      const executable = definition as { readonly execute?: unknown };
      if (typeof executable.execute !== 'function') {
        return [toolName, definition] as const;
      }
      const execute = executable.execute as (input: unknown, options?: unknown) => unknown;
      return [
        toolName,
        {
          ...definition,
          execute(input: unknown, options?: unknown): unknown {
            const startedAt = now();
            fallbackSequence += 1;
            const toolCallId =
              toolCallIdFromOptions(options) ?? `${toolName}:unknown:${fallbackSequence}`;
            const toolCall = { toolCallId, toolName, input };
            try {
              const result = execute(input, options);
              if (isAsyncIterable(result)) {
                return wrapAsyncIterable(result, toolCall, startedAt, now, callback, logger);
              }
              if (isPromiseLike(result)) {
                return Promise.resolve(result).then(
                  async (output) => {
                    await notifyToolFinish(
                      callback,
                      {
                        toolCall,
                        success: true,
                        output,
                        durationMs: now() - startedAt,
                      },
                      logger
                    );
                    return output;
                  },
                  async (error: unknown) => {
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
                );
              }
              void notifyToolFinish(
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
              void notifyToolFinish(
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
        },
      ] as const;
    })
  ) as ToolSet;
}

async function* wrapAsyncIterable(
  iterable: AsyncIterable<unknown>,
  toolCall: EvidenceToolCallFinishEvent['toolCall'],
  startedAt: number,
  now: () => number,
  callback: (event: EvidenceToolCallFinishEvent) => Promise<void>,
  logger: Logger
): AsyncIterable<unknown> {
  let output: unknown;
  let executionError: unknown;
  try {
    for await (const part of iterable) {
      output = part;
      yield part;
    }
  } catch (error) {
    executionError = error;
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

async function notifyToolFinish(
  callback: (event: EvidenceToolCallFinishEvent) => Promise<void>,
  event: EvidenceToolCallFinishEvent,
  logger: Logger
): Promise<void> {
  try {
    await callback(event);
  } catch (cause) {
    logger.warn('tool finish callback failed', {
      toolName: event.toolCall.toolName,
      toolCallId: event.toolCall.toolCallId,
      error: errorMessage(cause),
    });
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  );
}

function toolCallIdFromOptions(options: unknown): string | null {
  if (options === null || typeof options !== 'object') return null;
  const record = options as { toolCallId?: unknown; id?: unknown };
  const value = record.toolCallId ?? record.id;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
