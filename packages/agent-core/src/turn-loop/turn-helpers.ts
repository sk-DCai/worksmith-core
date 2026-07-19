import type { UIMessage } from 'ai';
import type { z } from 'zod';

import type { Logger, RunAgentTurnPorts, RunAgentTurnResult } from './types.js';

export async function checkCancellation(
  ports: RunAgentTurnPorts
): Promise<RunAgentTurnResult | null> {
  const signal = ports.cancellation.abortSignal;
  const cancelled = signal.aborted || (await ports.cancellation.isCancelled());
  if (!cancelled) return null;
  const storedReason = await ports.cancellation.getReason();
  return {
    cancelled: true,
    reason: storedReason ?? abortReason(signal.reason),
  };
}

function abortReason(reason: unknown): string | null {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === 'string') return reason;
  return reason === undefined ? null : String(reason);
}

export async function safeCall<T>(
  logger: Logger,
  portName: string,
  operation: () => Promise<T>
): Promise<T | null> {
  try {
    return await operation();
  } catch (cause) {
    logger.warn(`${portName} failed (continuing with null)`, {
      error: errorMessage(cause),
    });
    return null;
  }
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    .join('; ');
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}

export function stepToolNames(step: unknown): string[] {
  if (step === null || typeof step !== 'object') return [];
  const record = step as Record<string, unknown>;
  const candidates = [record.toolCalls, record.toolResults].filter(Array.isArray);
  const names = candidates.flatMap((candidate) =>
    (candidate as readonly unknown[]).flatMap((item) => {
      if (item === null || typeof item !== 'object') return [];
      const value = item as {
        readonly toolName?: unknown;
        readonly toolCall?: { readonly toolName?: unknown };
      };
      const name = value.toolName ?? value.toolCall?.toolName;
      return typeof name === 'string' && name.length > 0 ? [name] : [];
    })
  );
  return [...new Set(names)];
}

export function uiMessageId(message: UIMessage): string {
  return typeof message.id === 'string' ? message.id : '';
}

export function uiMessageText(message: UIMessage): string {
  return message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
}
