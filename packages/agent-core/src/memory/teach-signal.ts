// Conservative teach-signal extractor (W4 D2/D5).
//
// The single grammar for "the user is deliberately teaching a durable fact".
// Both the inline finalize path (`turn-finalization.writeMemories`) and the
// deterministic curation pass (`curation.ts`) extract candidates through here so
// the grammar lives in exactly one place. It stays deliberately conservative:
// only explicit teach markers and explicit correction phrasings qualify — free
// prose is never mined for facts (synthesis is the reserved model-curation seam).

import { isMemoryContentEligible } from './content-quality.js';

// `Remember: <fact>` — the canonical explicit teach marker (donor semantics).
const REMEMBER_LINE_RE = /^\s*Remember:\s*(.+?)\s*$/gimu;

// The natural imperative teach marker, shared by the extraction grammar below
// and by the correction post-pass: politeness words, the verb, and the optional
// `that`/`about` complementizer.
const TEACH_MARKER_SOURCE = String.raw`(?:(?:please|also|just|and|kindly|now)\s+)*(?:remember|(?:don[’']?t|do\s+not)\s+forget)\s*[,:]?\s+(?:that\s+|about\s+)?`;

// Natural imperative teach phrasings the live fleet found silently dropped:
// "remember that X", "please remember X", "don't forget (that) X", including
// after a benign prefix ("E2E-live: remember that X", "Hi, remember that X").
//
// Precision is held by requiring the marker to READ AS AN IMPERATIVE: it must
// open the line or follow a sentence/clause separator, with only politeness
// words between. A subject in front of it ("I remember when…", "the agent will
// remember that…", "do you remember…") therefore never matches — that is
// narration or a question, not a deliberate teach. Applied per line, so `$`
// bounds the captured fact to one line.
const NATURAL_TEACH_RE = new RegExp(
  String.raw`(?:^|[:;,.!?—–]\s*)${TEACH_MARKER_SOURCE}(.+)$`,
  'iu'
);

// A correction opener may itself carry a natural teach marker ("Actually,
// remember that X"). Stripping it keeps the correction and the natural grammar
// on one fact instead of promoting the sentence twice.
const LEADING_TEACH_MARKER_RE = new RegExp(`^${TEACH_MARKER_SOURCE}`, 'iu');

// "remember to <do something>" is a task reminder, not a durable fact; the
// captured text ("to buy milk") would also read as junk in the memory ledger.
const TASK_REMINDER_RE = /^to\s+/iu;

// A line that ends in a question mark is asking, not teaching ("do you remember
// my favorite color?"). Only the natural grammar is gated on this — the
// canonical `Remember:` marker keeps its existing unconditional semantics.
const QUESTION_LINE_RE = /\?\s*$/u;

// Natural prose ends in sentence punctuation; the fact itself does not carry it.
const TRAILING_SENTENCE_PUNCTUATION_RE = /[.!]+\s*$/u;

// A trailing imperative that tells the assistant HOW to respond is not part of
// the taught fact: "remember that our test fiscal year ends in March. Reply
// briefly." stored the response instruction inside the durable memory row
// (QA 2026-08-04). Precision is held three ways: the directive must OPEN its
// own sentence (after ./!/?/; — a comma-joined clause can BE the fact, e.g.
// "when emailing Bob, reply briefly"), it must run to end of line, and verbs
// that double as nouns are rejected when followed by a copula ("Answers are
// due Friday", "Confirmation is automatic" stay part of the fact).
const RESPONSE_DIRECTIVE_SOURCE = String.raw`(?:(?:please|and|then|just|also|now|kindly)\s+)*(?:(?:reply|respond|answer|acknowledge|confirm)\b(?!\s+(?:is|are|was|were)\b)|be\s+(?:brief|concise|short|terse)\b|keep\s+(?:it|this|that|your\s+(?:answer|reply|response))\s+(?:short|brief|concise)\b|no\s+need\s+to\s+(?:reply|respond|answer)\b)`;
const TRAILING_RESPONSE_DIRECTIVE_RE = new RegExp(
  String.raw`[.!?;]\s+${RESPONSE_DIRECTIVE_SOURCE}.*$`,
  'iu'
);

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
    if (content) {
      const fact = withoutResponseDirective(correction ? withoutTeachMarker(content) : content);
      out.push({ content: fact, correction });
    }
  }
  return out;
}

/** Drop a leading natural teach marker, unless what remains is a task reminder. */
function withoutTeachMarker(content: string): string {
  const stripped = content.replace(LEADING_TEACH_MARKER_RE, '').trim();
  if (stripped.length === 0 || TASK_REMINDER_RE.test(stripped)) return content;
  return stripped;
}

/**
 * Bound a captured fact before a trailing response directive ("Reply briefly").
 * Only trims when a non-empty fact precedes the directive: a teach that IS a
 * directive ("remember that you should reply briefly") was asked for verbatim.
 */
function withoutResponseDirective(content: string): string {
  const match = TRAILING_RESPONSE_DIRECTIVE_RE.exec(content);
  if (!match) return content;
  const fact = content.slice(0, match.index).trim();
  return fact.length === 0 ? content : fact;
}

/**
 * Natural imperative teaches, scanned one line at a time. Returns at most one
 * candidate per line (the grammar captures to end-of-line), skipping questions
 * and task reminders.
 */
function collectNatural(text: string): TeachCandidate[] {
  const out: TeachCandidate[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (QUESTION_LINE_RE.test(line)) continue;
    const captured = NATURAL_TEACH_RE.exec(line)?.[1]?.trim();
    const content =
      captured &&
      withoutResponseDirective(captured).replace(TRAILING_SENTENCE_PUNCTUATION_RE, '').trim();
    if (content && !TASK_REMINDER_RE.test(content)) {
      out.push({ content, correction: false });
    }
  }
  return out;
}

/**
 * Extract conservative teach candidates from a user prompt. Returns each
 * explicit teach fact (the canonical `Remember:` marker plus the natural
 * imperative forms) and each explicit correction, de-duplicated by content
 * while preserving first-seen order. A correction wins over a plain remember
 * for the same content so the classifier receives the correction flag.
 */
export function extractTeachCandidates(prompt: string): readonly TeachCandidate[] {
  const remembers = collect(REMEMBER_LINE_RE, prompt, false);
  const natural = collectNatural(prompt);
  const corrections = CORRECTION_LINE_RES.flatMap((re) => collect(re, prompt, true));

  // De-duplicate on the fact stripped of sentence punctuation so the canonical
  // marker and the natural grammar cannot both promote the same sentence
  // ("Remember: the office is in Berlin." vs "remember that the office is in
  // Berlin"). The FIRST-seen spelling is kept, so canonical output is unchanged.
  const byContent = new Map<string, TeachCandidate>();
  for (const candidate of [...remembers, ...natural, ...corrections]) {
    const key = candidate.content.replace(TRAILING_SENTENCE_PUNCTUATION_RE, '').trim();
    const existing = byContent.get(key);
    if (!existing) {
      byContent.set(key, candidate);
    } else if (candidate.correction && !existing.correction) {
      byContent.set(key, candidate);
    }
  }
  return Object.freeze([...byContent.values()]);
}

/**
 * The teach candidates Worksmith will actually persist: the shared grammar
 * above, gated by the deterministic content-quality guard. The ONE predicate
 * for "this turn carries an eligible explicit teach" — the inline write path
 * and the model-context disclosure both consume it, so what the model is told
 * will be saved and what the finalizer saves can never diverge.
 */
export function extractEligibleTeachCandidates(prompt: string): readonly TeachCandidate[] {
  return Object.freeze(
    extractTeachCandidates(prompt).filter((candidate) => isMemoryContentEligible(candidate.content))
  );
}
