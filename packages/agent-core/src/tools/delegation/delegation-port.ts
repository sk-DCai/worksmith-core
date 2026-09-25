import type { TaskRelayPort } from './task-relay-port.js';

export interface DelegationParentIdentity {
  readonly runtimeRunId: string;
  readonly productRunId: string;
  readonly taskId: string;
  readonly agentId: string;
}

export interface DurableDelegationRequest {
  /** Stable trusted parent-runtime + SDK tool-call identity. */
  readonly delegationKey: string;
  readonly parent: DelegationParentIdentity;
  readonly toolCallId: string;
  readonly instructions: string;
  readonly expectedOutput: string | null;
}

export type DurableDelegationOutcome =
  | {
      readonly queued: true;
      readonly taskId: string;
      readonly runId: string;
    }
  | {
      readonly queued: false;
      readonly refusal: 'unavailable' | 'conflict' | 'limit_reached';
    };

export interface DurableDelegationPort {
  enqueue(request: DurableDelegationRequest): Promise<DurableDelegationOutcome>;
  /**
   * L1-4: the main agent's relay to the task agents its conversation started.
   * Offered wherever `start_task` is (never to a task agent itself).
   */
  readonly relay?: TaskRelayPort;
}
