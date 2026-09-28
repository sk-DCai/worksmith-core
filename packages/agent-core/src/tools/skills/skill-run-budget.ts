import { runtimeIdSchema, SKILL_LOADING_LIMITS } from '@worksmith/protocol';

export interface SkillRunBudgetScope {
  readonly runId?: string;
  readonly agentId: string;
}

/** A skill body by identity: the same id with a new hash is a new body. */
export interface SkillRunBody {
  readonly id: string;
  readonly contentHash: string;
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
  const byRun = new Map<
    string,
    { readonly agentId: string; readonly used: number; readonly inFull: ReadonlySet<string> }
  >();
  const bodyKey = (body: SkillRunBody) => `${body.id}\u0000${body.contentHash}`;

  return {
    /** `inFull` names a whole body placed in this run's instructions (a /mention or chosen skill). */
    reserve(
      scope: SkillRunBudgetScope,
      characters: number,
      inFull?: SkillRunBody
    ): SkillRunBudgetDecision {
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
      const loaded = prior?.inFull ?? new Set<string>();
      byRun.set(id, {
        agentId,
        used: loadedThisTurn,
        inFull: inFull === undefined ? loaded : new Set([...loaded, bodyKey(inFull)]),
      });
      return { ok: true, budget, loadedThisTurn };
    },
    /** True only for this exact body, already in this run's instructions for the same agent. */
    hasInFull(scope: SkillRunBudgetScope, body: SkillRunBody): boolean {
      const entry = byRun.get(scope.runId ?? '');
      return entry?.agentId === scope.agentId && entry.inFull.has(bodyKey(body));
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

/** Lets skill.read answer "already in your instructions" instead of charging twice. */
export const hasSkillBodyInFull = processLedger.hasInFull;

/** Called by the utility's confirmed-terminal observer, including startup recovery. */
export const releaseSkillRunBudget = processLedger.release;
