// Cheap deterministic memory-content quality guard (curation v1 / P1-5).
//
// This is deliberately syntax-only: it does not try to decide whether a claim is
// true or useful. It rejects only obvious junk before promotion and again at the
// recall boundary so malformed/legacy rows cannot enter a prompt.

/** Empty/whitespace-only content is never a durable statement. */
export const MEMORY_CONTENT_MIN_CHARS = 1;
/** Keep one promoted fact comfortably below the prompt renderer's total budget. */
export const MEMORY_CONTENT_MAX_CHARS = 1_200;

export const MEMORY_REPETITION_NGRAM_SIZE = 3;
/** Do not judge repetition on tiny samples: ordinary short facts repeat naturally. */
export const MEMORY_REPETITION_MIN_NGRAMS = 8;
/** Half or more duplicate word trigrams is a strong degenerate-output signal. */
export const MEMORY_REPETITION_MAX_DUPLICATE_RATIO = 0.5;

// Character shingles catch single-token degeneration (for example a model
// emitting one repeated syllable). The stricter ratio keeps prose false positives
// well below the word-trigram lane.
const CHARACTER_REPETITION_MIN_NGRAMS = 64;
const CHARACTER_REPETITION_MAX_DUPLICATE_RATIO = 0.85;

function duplicateNgramRatio(
  units: readonly string[],
  size: number
): {
  readonly count: number;
  readonly ratio: number;
} {
  const count = units.length - size + 1;
  if (count <= 0) return { count: 0, ratio: 0 };
  const unique = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    unique.add(units.slice(index, index + size).join('\u0000'));
  }
  return { count, ratio: (count - unique.size) / count };
}

/** True only for unmistakably repetitive model-like output. */
export function hasHighNgramRepetition(content: string): boolean {
  const normalized = content.normalize('NFKC').toLocaleLowerCase('en-US');
  const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const wordRepetition = duplicateNgramRatio(words, MEMORY_REPETITION_NGRAM_SIZE);
  if (
    wordRepetition.count >= MEMORY_REPETITION_MIN_NGRAMS &&
    wordRepetition.ratio >= MEMORY_REPETITION_MAX_DUPLICATE_RATIO
  ) {
    return true;
  }

  // Only use character shingles when word trigrams cannot judge the sample.
  // Applying them to normal prose would mistake recurring spelling for output
  // degeneration.
  if (words.length >= MEMORY_REPETITION_NGRAM_SIZE) return false;
  const characters = [...normalized.replace(/\s+/gu, ' ').trim()];
  const characterRepetition = duplicateNgramRatio(characters, MEMORY_REPETITION_NGRAM_SIZE);
  return (
    characterRepetition.count >= CHARACTER_REPETITION_MIN_NGRAMS &&
    characterRepetition.ratio >= CHARACTER_REPETITION_MAX_DUPLICATE_RATIO
  );
}

// Pronouns and determiners that point at something else. Content made ONLY of
// these ("that", "all that", "this one") says nothing on its own: it is what a
// teach like "Remember that." leaves behind when its pointer is not resolved.
const POINTER_WORDS: ReadonlySet<string> = new Set([
  'a',
  'all',
  'an',
  'any',
  'he',
  'her',
  'him',
  'i',
  'it',
  'me',
  'one',
  'she',
  'some',
  'that',
  'the',
  'them',
  'these',
  'they',
  'this',
  'those',
  'us',
  'we',
  'you',
]);

/** True when every word in the content is a pronoun or determiner. */
function isPointerWordsOnly(content: string): boolean {
  const words = content
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .match(/[\p{L}\p{N}]+/gu);
  return words !== null && words.every((word) => POINTER_WORDS.has(word));
}

/** Conservative, deterministic predicate shared by curation and recall. */
export function isMemoryContentEligible(content: string): boolean {
  const normalized = content.normalize('NFKC').trim();
  const length = [...normalized].length;
  return (
    length >= MEMORY_CONTENT_MIN_CHARS &&
    length <= MEMORY_CONTENT_MAX_CHARS &&
    !hasHighNgramRepetition(normalized) &&
    !isPointerWordsOnly(normalized)
  );
}
