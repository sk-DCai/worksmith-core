// Shape of a taught fact (W8 live-fix): preference vs plain fact.
//
// Both durable write paths (`turn-finalization.writeMemories` inline capture and
// the deterministic `curation.ts` promotion) previously stamped every teach with
// `category: null`, so a stated preference ("my favorite color is teal") landed
// in the memory page's catch-all YOUR BUSINESS group. This module is the single
// place that decides otherwise, so both paths file preferences identically.
//
// Deliberately syntax-only and conservative, in the house style of
// `content-quality.ts`: it recognises first-person preference phrasings and
// standing personal rules, and defaults to `fact` on anything else. A miss costs
// a row in the conservative bucket; a false positive miscategorises someone's
// business knowledge, so the patterns stay narrow.

import type { MemoryItemDraft } from './memory-store-port.js';

/** The persisted category union (the draft's own nullable field, minus null). */
type MemoryDraftCategory = NonNullable<MemoryItemDraft['category']>;

/** What a taught sentence reads as. */
export type TeachShape = 'preference' | 'fact';

// First-person preference phrasings. All are anchored on a first-person subject
// so third-party statements ("the client prefers Net 30") stay business facts.
const PREFERENCE_PATTERNS: readonly RegExp[] = [
  // "my favorite/favourite colour is teal", "my preferred editor is vim"
  /\bmy\s+(?:favou?rite|preferred|go[- ]?to|usual|default)\b/iu,
  // "I prefer / I like / I love / I hate / I dislike / I want …"
  /\bi\s+(?:prefer|like|love|hate|dislike|enjoy|avoid)\b/iu,
  // "I don't like / I never want / I always want …"
  /\bi\s+(?:do\s+not|don[’']?t|never|always)\s+(?:like|want|use|read|drink|eat)\b/iu,
  // "my preference is …", "my style is …"
  /\bmy\s+(?:preference|style|taste|habit)\b/iu,
  // Standing personal instructions: "always cc me", "never email me on weekends"
  /^(?:always|never)\s+/iu,
];

/**
 * Classify a taught sentence. `preference` only for explicit first-person
 * preference phrasing or a standing personal rule; everything else is `fact`.
 */
export function classifyTeachShape(content: string): TeachShape {
  const normalized = content.normalize('NFKC').trim();
  return PREFERENCE_PATTERNS.some((pattern) => pattern.test(normalized)) ? 'preference' : 'fact';
}

/**
 * The draft facets a taught sentence's shape implies. A preference is typed and
 * categorised as one so the memory page groups it under PREFERENCES instead of
 * the YOUR BUSINESS catch-all; a plain fact keeps the caller's own defaults
 * (`category: null` — the page's fallback classifier still applies).
 */
export function teachDraftFacets(
  content: string,
  defaults: Pick<MemoryItemDraft, 'type' | 'modality'>
): Pick<MemoryItemDraft, 'type' | 'category' | 'modality'> {
  if (classifyTeachShape(content) === 'fact') {
    return { type: defaults.type, category: null, modality: defaults.modality };
  }
  const category: MemoryDraftCategory = 'preferences';
  return { type: 'preference', category, modality: 'preference' };
}
