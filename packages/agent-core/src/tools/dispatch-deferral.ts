import type { CachedToolResult, ToolReservation } from '../turn-loop/types.js';
import { ToolDispatchCancelledError } from './execution-control.js';

/** Trusted host evidence that this tool has not dispatched an external effect. */
export class ToolDispatchDeferredError extends Error {
  constructor(readonly waiting: { kind: 'approval'; approvalId: string } | { kind: 'credit' }) {
    super('This tool request is waiting and has not been sent.');
    this.name = 'ToolDispatchDeferredError';
  }
}

/** A policy tightened after reservation; return its normal refusal without dispatching. */
export class ToolDispatchDeniedError extends Error {
  constructor(readonly result: CachedToolResult) {
    super('This tool request is no longer allowed.');
    this.name = 'ToolDispatchDeniedError';
  }
}

const dispatchGuard: unique symbol = Symbol('worksmith.dispatchGuard');
type GuardOptions = { readonly [dispatchGuard]?: () => ToolReservation };
export function withToolDispatchGuard(options: unknown, check: () => ToolReservation): unknown {
  return {
    ...(typeof options === 'object' && options !== null ? options : {}),
    [dispatchGuard]: check,
  };
}

/** Synchronous: no policy write can interleave between this check and vendor dispatch. */
export function checkToolDispatch(options: unknown): void {
  const guard = (options as GuardOptions | undefined)?.[dispatchGuard];
  const result = guard?.();
  if (!result || result.kind === 'execute') return;
  if (result.kind === 'cached') throw new ToolDispatchDeniedError(result.result);
  if (result.kind === 'interrupted' && result.reason.startsWith('approval:'))
    throw new ToolDispatchDeferredError({ kind: 'approval', approvalId: result.reason.slice(9) });
  throw new Error('The tool dispatch could not be authorized.');
}

/** Only trusted pre-dispatch control failures may release a manual effect for replay. */
export function isUndispatchedToolError(error: unknown): boolean {
  return (
    error instanceof ToolDispatchCancelledError ||
    error instanceof ToolDispatchDeferredError ||
    error instanceof ToolDispatchDeniedError
  );
}
