/**
 * The agent's own configuration a turn reads (the persona, the app's guidance
 * and the model hint), moved out of types.ts verbatim apart from `runId`.
 */
export interface AgentProvider {
  /**
   * POSTURE-PROMPT-1: `runId` is the runtime run being prepared. The guidance
   * describes that run (its admitted posture decides what it says about code),
   * never only the agent, whose stored posture a run can override.
   */
  loadAgentRuntimeConfig(input: {
    readonly agentId: string;
    readonly runId: string;
  }): Promise<AgentRuntimeSnapshot>;
}

export interface AgentRuntimeSnapshot {
  readonly agentId: string;
  readonly displayName?: string;
  readonly defaultModelId?: string;
  /**
   * The agent's configured instructions — the durable `agents.persona` column
   * that `Agent → Configure` presents as "the instructions it follows". Absent
   * when the agent has none; the prompt then carries no persona section.
   */
  readonly persona?: string;
  /** The app's own guidance (never the user's words): stated outside the persona heading. */
  readonly guidance?: string;
}
