import type { LoadedSkillContext } from '@worksmith/protocol';
import type { SkillCatalogueRead, SkillIndexEntry } from '../tools/skills/catalogue-port.js';

/** Who a skill read is for; the name of the skill is never part of the trust scope. */
export interface SkillContextRequest {
  /** Actual registered tool implementations, not grants or catalogue claims. */
  readonly inventory?: {
    readonly tools: readonly string[];
    readonly capabilities: readonly string[];
  };
  readonly agentId: string;
  /** Trusted runtime run identity, never inferred from task or conversation. */
  readonly runId?: string;
  readonly conversationId: string;
  readonly taskId?: string;
  readonly projectId?: string;
}

/**
 * The skills configured for an agent, as the STABLE prompt block lists them
 * (L2-3): name and one-line description only. A body is read on demand
 * (`skill.read`) or, for a skill the person mentions, placed in that turn's
 * volatile block — so editing a body never moves the cached prefix.
 */
export interface AttachedSkillIndex {
  readonly kind: 'attached-skill-index';
  readonly entries: readonly SkillIndexEntry[];
}

export type SkillContextResult = string | LoadedSkillContext | AttachedSkillIndex | null;

export interface SkillContextProvider {
  loadAvailableSkillsContext(input: SkillContextRequest): Promise<SkillContextResult>;
  /**
   * The verified body of ONE skill attached to this agent, rechecked on every
   * read. Optional so providers that only return bodies keep compiling.
   */
  readAttachedSkill?(
    input: SkillContextRequest & { readonly name: string }
  ): Promise<SkillCatalogueRead>;
}
