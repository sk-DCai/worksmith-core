/**
 * Per-run repeated-call breaker (W3 §D10, reworked by CL191 for L3-4). When
 * the last three COMPLETED writes were the same tool with the same input and
 * came back with the same result, the next identical write force-asks a
 * `doom_loop` permission instead of letting the model spin — under every
 * posture, Full access included.
 *
 * Only completed writes count, judged by the trusted lifecycle result (never
 * model-declared success or error text). Reads neither count nor gate, and a
 * call is never judged on a result it has not produced yet.
 *
 * State is per instance and in-memory only; there is no table and no
 * cross-crash persistence.
 */

const DOOM_LOOP_WINDOW = 3;

/**
 * Permission keys whose calls change nothing, so repeating one is never a
 * loop worth a card. Every other gated key counts as a write — the fail-closed
 * direction for a new key nobody classified.
 */
const READ_LOOP_KEYS: ReadonlySet<string> = new Set(['fs.read', 'schedule.list', 'web.fetch']);

export type LoopClass = 'read' | 'write';

/** Whether a gated call's permission key makes it a read or a write for the breaker. */
export function loopClassOf(permissionKey: string): LoopClass {
  return READ_LOOP_KEYS.has(permissionKey) ? 'read' : 'write';
}

/** Trusted lifecycle result, never model-declared success or error text. */
export type CompletedToolOutcome =
  | { readonly kind: 'success'; readonly resultHash: string }
  | { readonly kind: 'failure'; readonly errorCode: string };

export interface CompletedToolObservation {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly inputHash: string;
  /** Derived from the call's permission key ({@link loopClassOf}). */
  readonly classification: LoopClass;
  readonly outcome: CompletedToolOutcome;
}

function sameOutcome(left: CompletedToolOutcome, right: CompletedToolOutcome): boolean {
  return left.kind === 'success'
    ? right.kind === 'success' && left.resultHash === right.resultHash
    : right.kind === 'failure' && left.errorCode === right.errorCode;
}

export class CompletedWriteLoopTracker {
  private recent: readonly CompletedToolObservation[] = [];

  /** Record a completed call. A repeated completion of the same toolCallId counts once. */
  record(observation: CompletedToolObservation): void {
    if (observation.classification === 'read') return;
    if (this.recent.some((entry) => entry.toolCallId === observation.toolCallId)) return;
    this.recent = [...this.recent, observation].slice(-DOOM_LOOP_WINDOW);
  }

  /** Whether the next call repeats the last three completed writes exactly. */
  shouldGate(next: {
    readonly toolName: string;
    readonly inputHash: string;
    readonly classification: LoopClass;
  }): boolean {
    if (next.classification === 'read' || this.recent.length < DOOM_LOOP_WINDOW) return false;
    const first = this.recent[0];
    if (first === undefined) return false;
    return this.recent.every(
      (entry) =>
        entry.toolName === next.toolName &&
        entry.inputHash === next.inputHash &&
        sameOutcome(entry.outcome, first.outcome)
    );
  }
}
