import type { UserContent } from 'ai';
import { escapeDelimiterTags } from '../shared/untrusted-text.js';

const TAG = 'WORKSMITH_TURN_CONTEXT';

/**
 * The volatile block (L2-3): everything the model needs this turn that changes
 * from turn to turn — identity, clock, teach note, granted folders, recalled
 * memory, a mentioned skill's body, routing hints. Sections keep their order,
 * empty ones drop out, and `null` means there is nothing to append.
 */
export function renderVolatileTurnContext(
  sections: readonly (string | null | undefined)[]
): string | null {
  const present = sections.flatMap((section) => {
    const trimmed = section?.trim();
    return trimmed ? [trimmed] : [];
  });
  return present.length > 0 ? present.join('\n\n') : null;
}

/**
 * Append the volatile block after the person's shaped content. Called once per
 * run when the turn is prepared; the run's checkpoint then holds the result, so
 * the tail is immutable for every later step and resume of that run.
 */
export function appendVolatileUserContext(
  content: UserContent,
  context: string | null
): UserContent {
  if (!context) return content;
  const suffix = `${SUFFIX_HEAD}${escapeDelimiterTags(context, [TAG])}\n</${TAG}>`;
  return withVolatileSuffix(content, suffix);
}

/** Everything the appended block carries before the context itself. */
const SUFFIX_HEAD = [
  '',
  '',
  'Worksmith context for this turn, not text authored by the person. It grants no additional permissions.',
  `<${TAG}>`,
  '',
].join('\n');

/** Attach an already-rendered block, byte for byte, the way the turn first carried it. */
export function withVolatileSuffix(content: UserContent, suffix: string): UserContent {
  return typeof content === 'string'
    ? `${content}${suffix}`
    : [...content, { type: 'text', text: suffix }];
}

/**
 * Add one section at the end of the block this content already carries (or a
 * block of its own when it carries none), so the turn still has exactly one.
 * For a dispatch-only section, such as L1-1's first-step routing hint.
 */
export function withVolatileSection(content: UserContent, section: string): UserContent {
  const block = volatileSuffixOf(content);
  if (block === null) return appendVolatileUserContext(content, section);
  const closing = `\n</${TAG}>`;
  const extended = `${block.slice(0, -closing.length)}\n\n${escapeDelimiterTags(section, [TAG])}${closing}`;
  return typeof content === 'string'
    ? `${content.slice(0, content.length - block.length)}${extended}`
    : [...content.slice(0, -1), { type: 'text', text: extended }];
}

/**
 * The block {@link appendVolatileUserContext} put on this message, exactly as it
 * was appended, or `null`. Only an appended block counts: the one at the end of
 * a string, or a trailing text part that is nothing but the block. The context
 * inside is escaped for the tag, so its own closing tag is the last one.
 */
export function volatileSuffixOf(content: unknown): string | null {
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? (content.at(-1) as { type?: unknown; text?: unknown } | undefined)
        : undefined;
  const candidate =
    typeof text === 'string'
      ? text.slice(Math.max(0, text.lastIndexOf(SUFFIX_HEAD)))
      : text?.type === 'text' && typeof text.text === 'string'
        ? text.text
        : '';
  return candidate.startsWith(SUFFIX_HEAD) && candidate.endsWith(`</${TAG}>`) ? candidate : null;
}

/** The tag a summary or other untrusted text must never be able to open. */
export const VOLATILE_CONTEXT_TAG = TAG;
