import { runtimeIdSchema, SKILL_LOADING_LIMITS } from '@worksmith/protocol';

export interface SkillRunBudgetScope {
  readonly runId?: string;
  readonly agentId: string;
}

export type SkillRunBudgetDecision =
  | { readonly ok: true; readonly budget: number; readonly loadedThisTurn: number }
  | {
      readonly ok: false;
      readonly reason: 'identity-unavailable' | 'over-budget';
      readonly budget: number;
      readonly loadedThisTurn: number;
    };

/** One utility process owns this ledger; settled runs release their entry explicitly. */
export function createSkillRunBudgetLedger(budget: number = SKILL_LOADING_LIMITS.totalBodyChars) {
  if (!Number.isSafeInteger(budget) || budget < 1)
    throw new RangeError('Invalid skill character budget');
  const byRun = new Map<string, { readonly agentId: string; readonly used: number }>();

  return {
    reserve(scope: SkillRunBudgetScope, characters: number): SkillRunBudgetDecision {
      const { runId, agentId } = scope;
      const parsedRun = runtimeIdSchema.safeParse(runId);
      if (
        !parsedRun.success ||
        !runtimeIdSchema.safeParse(agentId).success ||
        !Number.isSafeInteger(characters) ||
        characters < 0
      )
        return { ok: false, reason: 'identity-unavailable', budget, loadedThisTurn: 0 };
      const id = parsedRun.data;
      const prior = byRun.get(id);
      if (prior && prior.agentId !== agentId)
        return { ok: false, reason: 'identity-unavailable', budget, loadedThisTurn: 0 };
      const used = prior?.used ?? 0;
      if (characters > budget - used)
        return { ok: false, reason: 'over-budget', budget, loadedThisTurn: used };
      const loadedThisTurn = used + characters;
      byRun.set(id, { agentId, used: loadedThisTurn });
      return { ok: true, budget, loadedThisTurn };
    },
    /** Only a confirmed terminal settlement calls this; pause and approval do not. */
    release(runId: string): void {
      if (runtimeIdSchema.safeParse(runId).success) byRun.delete(runId);
    },
  };
}

const processLedger = createSkillRunBudgetLedger();

/** Shared by the production /mention provider and gated skill.read tool. */
export const reserveSkillRunCharacters = processLedger.reserve;

/** Called by the utility's confirmed-terminal observer, including startup recovery. */
export const releaseSkillRunBudget = processLedger.release;
