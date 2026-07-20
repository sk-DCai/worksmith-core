import type {
  CachedToolResult,
  ToolLifecyclePort,
  ToolOperation,
  ToolReservation,
} from './types.js';

export interface InMemoryToolLifecycle extends ToolLifecyclePort {
  readonly operations: readonly {
    readonly phase: 'before' | 'after' | 'error';
    readonly operationId: string;
  }[];
  markAmbiguous(operationId: string, reason?: string): void;
}

export function createInMemoryToolLifecycle(): InMemoryToolLifecycle {
  const results = new Map<string, CachedToolResult>();
  const bindings = new Map<
    string,
    {
      readonly runId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly inputHash: string;
    }
  >();
  const callBindings = new Map<
    string,
    Map<
      string,
      {
        readonly runId: string;
        readonly toolCallId: string;
        readonly toolName: string;
        readonly inputHash: string;
      }
    >
  >();
  const reserved = new Set<string>();
  const ambiguous = new Map<string, string>();
  const operations: { phase: 'before' | 'after' | 'error'; operationId: string }[] = [];
  return {
    operations,
    markAmbiguous(operationId, reason = 'external effect outcome is unknown') {
      ambiguous.set(operationId, reason);
    },
    async beforeExecute(operation): Promise<ToolReservation> {
      operations.push({ phase: 'before', operationId: operation.operationId });
      const binding = bindings.get(operation.operationId);
      const callBinding = callBindings.get(operation.runId)?.get(operation.toolCallId);
      if (
        (binding && !sameBinding(binding, operation)) ||
        (callBinding && !sameBinding(callBinding, operation))
      ) {
        throw new ToolOperationConflictError(
          operation,
          binding ?? (callBinding as NonNullable<typeof callBinding>)
        );
      }
      bindings.set(operation.operationId, {
        runId: operation.runId,
        toolCallId: operation.toolCallId,
        toolName: operation.toolName,
        inputHash: operation.inputHash,
      });
      const runBindings = callBindings.get(operation.runId) ?? new Map();
      runBindings.set(operation.toolCallId, {
        runId: operation.runId,
        toolCallId: operation.toolCallId,
        toolName: operation.toolName,
        inputHash: operation.inputHash,
      });
      callBindings.set(operation.runId, runBindings);
      if (results.has(operation.operationId)) {
        const result = results.get(operation.operationId);
        if (!result) throw new Error('cached tool result disappeared');
        return { kind: 'cached', result };
      }
      const reason = ambiguous.get(operation.operationId);
      if (reason) return { kind: 'ambiguous', reason };
      if (reserved.has(operation.operationId)) {
        return { kind: 'ambiguous', reason: 'effect was reserved but has no durable result' };
      }
      reserved.add(operation.operationId);
      return { kind: 'execute' };
    },
    async afterExecute({ operation, result }) {
      operations.push({ phase: 'after', operationId: operation.operationId });
      results.set(operation.operationId, result);
      reserved.delete(operation.operationId);
    },
    async onError({ operation }) {
      operations.push({ phase: 'error', operationId: operation.operationId });
      if (ambiguous.has(operation.operationId)) return 'ambiguous';
      reserved.delete(operation.operationId);
      return 'failed';
    },
  };
}

function sameBinding(
  binding: {
    readonly runId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly inputHash: string;
  },
  operation: ToolOperation
): boolean {
  return (
    binding.runId === operation.runId &&
    binding.toolCallId === operation.toolCallId &&
    binding.toolName === operation.toolName &&
    binding.inputHash === operation.inputHash
  );
}

const trustedLifecycleErrors = new WeakSet<Error>();

export function trustedToolLifecycleError(value: unknown): Error | null {
  return value instanceof Error && trustedLifecycleErrors.has(value) ? value : null;
}

export class ToolOperationConflictError extends Error {
  readonly operation: ToolOperation;

  constructor(
    operation: ToolOperation,
    existing: {
      readonly runId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly inputHash: string;
    }
  ) {
    super(
      `tool call id ${operation.toolCallId} is already bound to ${existing.toolName}:${existing.inputHash}`
    );
    this.name = 'ToolOperationConflictError';
    this.operation = operation;
    trustedLifecycleErrors.add(this);
  }
}

export class AmbiguousToolEffectError extends Error {
  readonly operation: ToolOperation;

  constructor(operation: ToolOperation, _internalReason: string) {
    super('The tool effect outcome could not be confirmed.');
    this.name = 'AmbiguousToolEffectError';
    this.operation = operation;
    trustedLifecycleErrors.add(this);
  }
}

export class InterruptedToolDeliveryError extends Error {
  readonly operation: ToolOperation;

  constructor(operation: ToolOperation, _internalReason: string) {
    super('The tool effect reservation was interrupted before this delivery executed it.');
    this.name = 'InterruptedToolDeliveryError';
    this.operation = operation;
    trustedLifecycleErrors.add(this);
  }
}

export class ToolLifecycleFailureError extends Error {
  readonly operation: ToolOperation;
  readonly phase: 'beforeExecute' | 'afterExecute' | 'onError';
  override readonly cause: unknown;

  constructor(
    operation: ToolOperation,
    phase: 'beforeExecute' | 'afterExecute' | 'onError',
    cause: unknown
  ) {
    super(`The mandatory tool ${phase} lifecycle operation failed.`);
    this.name = 'ToolLifecycleFailureError';
    this.operation = operation;
    this.phase = phase;
    this.cause = cause;
    trustedLifecycleErrors.add(this);
  }
}
