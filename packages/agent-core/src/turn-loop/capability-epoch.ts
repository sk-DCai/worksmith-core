// The capability epoch (plan §3.2-5, transcript RFC C-38).
//
// WHAT IT IS. One fingerprint over the agent's capability surface AS THE PROMPT
// RENDERS IT, compared per turn and rebuilt exactly once when it moves. It is
// stamped on every agent message it produced (`body_json.provenance`, C-38) and
// compaction refuses any summary carrying a different one, because a summary
// written under a capability surface the agent no longer has is a poisoned
// cache: it describes tools that are gone, rules that changed, or a persona that
// was rewritten, and it does so with the authority of history.
//
// WHAT IS IN IT, AND WHY THE LIST IS SHORT. Persona / title / description, the
// tool roster and its availability, the skill index, and the rules text —
// exactly what the system prompt renders. Explicitly NOT per-tool policies, run
// status, quota, spend or model pins (plan §3.2-5 narrowing build-decisions §13,
// which listed all of those): a forever transcript's prompt cache must not be
// busted by one `Always allow` click, and none of the excluded inputs changes a
// single character the model reads.
//
// WHY IT CARRIES AN ALGORITHM VERSION. The input set WILL grow — W5 adds real
// rules text, W8 adds a real skill index. Without a version, that change silently
// re-fingerprints every transcript ever written and every stored summary becomes
// unservable at once, with no way to tell that apart from a real capability
// change. With it, the widening is one announced rebuild (C-38).

import { canonicalHash } from './canonical-hash.js';

/**
 * The epoch's algorithm version. BUMP THIS whenever
 * {@link CapabilityEpochInput} gains, loses, or re-spells a field — that is what
 * makes the change an announced rebuild instead of a silent cache bust.
 *
 * 1 — persona, title, description, tool roster + definition hash, skill index,
 *     rules text.
 */
export const CAPABILITY_EPOCH_ALGORITHM_VERSION = 1;

/**
 * Everything the epoch is computed over. A closed record rather than "hash the
 * built prompt", because the built prompt also carries the memory digest and the
 * explicit-teach note, both of which change with the USER'S SENTENCE — hashing
 * it would produce a new epoch every turn, which is the per-turn drift §3.2-5
 * exists to forbid.
 */
export interface CapabilityEpochInput {
  /** `agents.persona` — the instructions the agent follows. */
  readonly persona: string | null;
  /** The agent's display name, as the prompt's identity block renders it. */
  readonly title: string | null;
  /** The agent's description. Null until a port carries one. */
  readonly description: string | null;
  /** Availability: which tools exist for this turn at all, sorted. */
  readonly toolRoster: readonly string[];
  /** The roster's DEFINITIONS — `fingerprintTools`, already computed per turn. */
  readonly toolDefinitionHash: string;
  /** The rendered skill index, or null when the composition ships none. */
  readonly skillIndex: string | null;
  /** The rendered rules text, or null when the composition ships none. */
  readonly rulesText: string | null;
}

/** The stamp itself — the exact two fields C-38 puts on `body_json.provenance`. */
export interface CapabilityEpoch {
  readonly epoch: string;
  readonly epochAlgo: number;
}

/** A resolved epoch plus whether resolving it REBUILT one (§3.2-5's "once on change"). */
export interface ResolvedCapabilityEpoch extends CapabilityEpoch {
  /**
   * True only on the turn the fingerprint actually moved — the first sighting of
   * a conversation included, since that is the epoch's construction. A turn that
   * re-derives the same value reports false, which is what makes "exactly one
   * rebuild per change" a countable property rather than a hope.
   */
  readonly rebuilt: boolean;
}

/**
 * Compute the fingerprint. Pure, and canonical: `canonicalHash` sorts object
 * keys and rejects anything unserializable, so two processes that hold the same
 * capability surface mint the same epoch.
 */
export async function computeCapabilityEpoch(
  input: CapabilityEpochInput
): Promise<CapabilityEpoch> {
  const epoch = await canonicalHash({
    algorithm: CAPABILITY_EPOCH_ALGORITHM_VERSION,
    persona: input.persona,
    title: input.title,
    description: input.description,
    // Sorted so a registry that enumerates in a different order is not a
    // capability change. The DEFINITIONS ride `toolDefinitionHash`, which
    // `fingerprintTools` already sorts by name.
    toolRoster: [...input.toolRoster].sort((left, right) => left.localeCompare(right)),
    toolDefinitionHash: input.toolDefinitionHash,
    skillIndex: input.skillIndex,
    rulesText: input.rulesText,
  });
  return { epoch, epochAlgo: CAPABILITY_EPOCH_ALGORITHM_VERSION };
}

export interface CapabilityEpochTracker {
  /**
   * The epoch for one conversation this turn, and whether it moved.
   *
   * @param conversationKey the transcript conversation the epoch is stamped in —
   *   NOT the runtime's per-task `conversationId`, which would make every chat
   *   its own epoch lineage and never report a rebuild at all.
   */
  resolve(conversationKey: string, input: CapabilityEpochInput): Promise<ResolvedCapabilityEpoch>;
}

/**
 * How many conversations one tracker remembers. A bound rather than a WeakMap
 * because the key is a string: the oldest entry is evicted, and an evicted
 * conversation's next turn simply reports one extra rebuild — the epoch VALUE is
 * unchanged, so nothing durable disagrees.
 */
const DEFAULT_TRACKER_CAPACITY = 256;

/**
 * A tracker that answers "did the capability surface move?" across the turns of
 * one process.
 *
 * The comparison is per turn (cheap: one canonical hash over a handful of
 * strings, beside a tool fingerprint the turn already paid for) and the REBUILD
 * is once, which is Hermes' framing the plan adopts: a loud, user-initiated,
 * once-per-change cache break, never a per-turn drift.
 */
export function createCapabilityEpochTracker(
  options: { readonly capacity?: number } = {}
): CapabilityEpochTracker {
  const capacity = options.capacity ?? DEFAULT_TRACKER_CAPACITY;
  const seen = new Map<string, string>();
  return {
    async resolve(conversationKey, input) {
      const computed = await computeCapabilityEpoch(input);
      const previous = seen.get(conversationKey);
      const rebuilt = previous !== computed.epoch;
      if (rebuilt) {
        seen.delete(conversationKey);
        seen.set(conversationKey, computed.epoch);
        while (seen.size > capacity) {
          const oldest = seen.keys().next();
          if (oldest.done === true) break;
          seen.delete(oldest.value);
        }
      }
      return { ...computed, rebuilt };
    },
  };
}

/**
 * The process's capability-epoch memory (plan §3.2-5).
 *
 * Module-scoped and bounded, because "rebuilt ONCE on change" is a claim about
 * a sequence of turns and there is nothing else in this runtime that outlives
 * one. Its only observable effect is `rebuilt`; the epoch VALUE is a pure
 * function of the capability surface, so a cold or evicted tracker changes
 * nothing durable.
 */
export const capabilityEpochTracker = createCapabilityEpochTracker();

/**
 * Whether a stored stamp still describes the CURRENT capability surface (C-38's
 * refusal rule).
 *
 * Fails closed on an unstamped record: a summary written before the epoch
 * existed cannot be shown to have been written under this surface, and serving
 * it would be exactly the stale-capability cache the epoch exists to refuse.
 */
export function capabilityEpochMatches(
  current: CapabilityEpoch,
  stamped: { readonly epoch?: string | null; readonly epochAlgo?: number | null } | null | undefined
): boolean {
  if (stamped === null || stamped === undefined) return false;
  if (typeof stamped.epoch !== 'string' || stamped.epoch.length === 0) return false;
  if (typeof stamped.epochAlgo !== 'number') return false;
  return stamped.epoch === current.epoch && stamped.epochAlgo === current.epochAlgo;
}
