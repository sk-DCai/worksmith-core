import type { UIMessage } from 'ai';
import { safeLogContext } from './safe-errors.js';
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

/**
 * Wait out a recovery backoff, and stop waiting the moment the run is cancelled.
 *
 * The delay itself comes from `classifyRecovery` (full jitter over a capped
 * exponential curve, floored by whatever the provider's own `Retry-After`
 * said). The waiting is HERE, in the loop, rather than in the policy, because
 * the policy is pure and because only the loop holds the abort signal: a user
 * who presses stop during a 30-second rate-limit backoff must not watch the run
 * sit there for the rest of it. A cancelled wait returns normally — the caller's
 * next cancellation check is what turns it into a cancelled run.
 */
export function waitForBackoff(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });
  });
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
  } catch {
    logger.warn(
      `${portName} failed (continuing with null)`,
      safeLogContext('optional_port_failed')
    );
    return null;
  }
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
