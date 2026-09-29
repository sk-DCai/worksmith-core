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

/**
 * A run's skill text is bounded in two lanes: what is PLACED in its
 * instructions (a chosen or /mentioned body) and what it READS on demand with
 * skill.read (bodies and their files). Reading never eats into the
 * instructions bound, so a skill can always read its own references.
 */
export type SkillRunLane = 'placed' | 'read';

export type SkillRunLimits = Readonly<Record<SkillRunLane, number>>;

const DEFAULT_LIMITS: SkillRunLimits = {
  placed: SKILL_LOADING_LIMITS.totalBodyChars,
  read: SKILL_LOADING_LIMITS.readChars,
};

interface RunEntry {
  readonly agentId: string;
  readonly used: Readonly<Record<SkillRunLane, number>>;
  readonly inFull: ReadonlySet<string>;
}

/** One utility process owns this ledger; settled runs release their entry explicitly. */
export function createSkillRunBudgetLedger(limits: SkillRunLimits = DEFAULT_LIMITS) {
  if (Object.values(limits).some((limit) => !Number.isSafeInteger(limit) || limit < 1))
    throw new RangeError('Invalid skill character budget');
  const byRun = new Map<string, RunEntry>();
  const bodyKey = (body: SkillRunBody) => `${body.id}\u0000${body.contentHash}`;

  const reserveIn = (
    lane: SkillRunLane,
    scope: SkillRunBudgetScope,
    characters: number,
    inFull?: SkillRunBody
  ): SkillRunBudgetDecision => {
    const budget = limits[lane];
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
    const used = prior?.used ?? { placed: 0, read: 0 };
    if (characters > budget - used[lane])
      return { ok: false, reason: 'over-budget', budget, loadedThisTurn: used[lane] };
    const loadedThisTurn = used[lane] + characters;
    const loaded = prior?.inFull ?? new Set<string>();
    byRun.set(id, {
      agentId,
      used: { ...used, [lane]: loadedThisTurn },
      inFull: inFull === undefined ? loaded : new Set([...loaded, bodyKey(inFull)]),
    });
    return { ok: true, budget, loadedThisTurn };
  };

  return {
    /**
     * Charges the instructions lane. `inFull` names a whole body placed in this
     * run's instructions (a /mention or chosen skill).
     */
    reserve(
      scope: SkillRunBudgetScope,
      characters: number,
      inFull?: SkillRunBody
    ): SkillRunBudgetDecision {
      return reserveIn('placed', scope, characters, inFull);
    },
    /** Charges the on-demand lane: text skill.read returns to the model. */
    reserveRead(scope: SkillRunBudgetScope, characters: number): SkillRunBudgetDecision {
      return reserveIn('read', scope, characters);
    },
    /** True only for this exact body, already in this run's instructions for the same agent. */
    hasInFull(scope: SkillRunBudgetScope, body: SkillRunBody): boolean {
      const entry = byRun.get(scope.runId ?? '');
      return entry?.agentId === scope.agentId && entry.inFull.has(bodyKey(body));
    },
    /** Only a confirmed terminal settlement calls this; pause and approval do not. Clears both lanes. */
    release(runId: string): void {
      if (runtimeIdSchema.safeParse(runId).success) byRun.delete(runId);
    },
  };
}

const processLedger = createSkillRunBudgetLedger();

/** The instructions lane, charged by the production /mention and chosen-skill provider. */
export const reserveSkillRunCharacters = processLedger.reserve;

/** The on-demand lane, charged by the gated skill.read tool. */
export const reserveSkillReadCharacters = processLedger.reserveRead;

/** Lets skill.read answer "already in your instructions" instead of charging twice. */
export const hasSkillBodyInFull = processLedger.hasInFull;

/** Called by the utility's confirmed-terminal observer, including startup recovery. */
export const releaseSkillRunBudget = processLedger.release;
