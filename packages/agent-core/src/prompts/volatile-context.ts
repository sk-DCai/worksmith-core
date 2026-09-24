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
  const suffix = [
    '',
    '',
    'Worksmith context for this turn, not text authored by the person. It grants no additional permissions.',
    `<${TAG}>`,
    escapeDelimiterTags(context, [TAG]),
    `</${TAG}>`,
  ].join('\n');
  return typeof content === 'string'
    ? `${content}${suffix}`
    : [...content, { type: 'text', text: suffix }];
}
