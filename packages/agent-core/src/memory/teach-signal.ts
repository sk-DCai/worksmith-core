// Conservative teach-signal extractor (W4 D2/D5).
//
// The single grammar for "the user is deliberately teaching a durable fact".
// Both the inline finalize path (`turn-finalization.writeMemories`) and the
// deterministic curation pass (`curation.ts`) extract candidates through here so
// the grammar lives in exactly one place. It stays deliberately conservative:
// only explicit teach markers and explicit correction phrasings qualify — free
// prose is never mined for facts (synthesis is the reserved model-curation seam).

// `Remember: <fact>` — the canonical explicit teach marker (donor semantics).
const REMEMBER_LINE_RE = /^\s*Remember:\s*(.+?)\s*$/gimu;

// Explicit correction openers that carry a fact to record. Each captures the
// corrected fact text. Anchored to line starts so incidental mid-sentence uses
// ("I would never say actually") do not trigger a durable write.
const CORRECTION_LINE_RES: readonly RegExp[] = [
  /^\s*Correction:\s*(.+?)\s*$/gimu,
  /^\s*Actually,?\s+(.+?)\s*$/gimu,
  /^\s*(?:It'?s\s+)?no longer\s+(.+?)\s*$/gimu,
];

export interface TeachCandidate {
  readonly content: string;
  /** True when the marker was a correction opener (drives supersede intent). */
  readonly correction: boolean;
}

function collect(re: RegExp, text: string, correction: boolean): TeachCandidate[] {
  re.lastIndex = 0;
  const out: TeachCandidate[] = [];
  for (const match of text.matchAll(re)) {
    const content = match[1]?.trim();
    if (content) out.push({ content, correction });
  }
  return out;
}

/**
 * Extract conservative teach candidates from a user prompt. Returns each
 * explicit `Remember:` fact and each explicit correction, de-duplicated by
 * content while preserving first-seen order. A correction wins over a plain
 * remember for the same content so the classifier receives the correction flag.
 */
export function extractTeachCandidates(prompt: string): readonly TeachCandidate[] {
  const remembers = collect(REMEMBER_LINE_RE, prompt, false);
  const corrections = CORRECTION_LINE_RES.flatMap((re) => collect(re, prompt, true));

  const byContent = new Map<string, TeachCandidate>();
  for (const candidate of [...remembers, ...corrections]) {
    const existing = byContent.get(candidate.content);
    if (!existing) {
      byContent.set(candidate.content, candidate);
    } else if (candidate.correction && !existing.correction) {
      byContent.set(candidate.content, candidate);
    }
  }
  return Object.freeze([...byContent.values()]);
}
