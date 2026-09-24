import type { RunOrigin } from '@worksmith/protocol';

/**
 * S-1: who started a run, read from the trusted run record and keyed by its
 * runtime run id (`turn.agentRunId`). Only a run the person started (`user`)
 * can teach durable memory from its input (`person-authored-input.ts`).
 * Production answers it from `runs.how_started` (`production-base-ports.ts`).
 */
export interface RunOriginPort {
  originOf(agentRunId: string): RunOrigin;
}
