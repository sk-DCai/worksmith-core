// The approval card for asking the user a question.
//
// Rendered rarely by design: `user.ask` compiles to `allow` by default (see
// permission-keys.ts), so this copy appears only where a user or a rule has
// deliberately turned being asked into a question of its own. It still has to
// exist and be good — a gated tool with no summary falls back to the runtime's
// generic "Allow the agent to continue with this step?", which says nothing on
// the one screen where a person is deciding.
//
// WHAT THE CARD DELIBERATELY DOES NOT ECHO: the prompt and the option labels.
// Both are model-written prose, and a consent surface is the one place a line
// aimed at whoever is reading must not appear in the app's own voice — the
// same refusal the a2a card makes for a message body. The card therefore
// states the SHAPE of what is coming (a question, how many choices) and never
// its words; the words appear afterwards, on the choice card itself, clearly
// authored by the agent.

import type { ToolSummary } from '../tool-metadata.js';
import { ASK_USER_PERMISSION_KEY, ASK_USER_TARGET } from './permission-keys.js';

/** The `ask_user` input the card needs, read defensively. */
interface AskUserSummaryInput {
  readonly optionCount: number | null;
}

/** Best-effort input extraction for the card; never throws on odd input. */
function coerceAskUserInput(input: unknown): AskUserSummaryInput {
  if (typeof input !== 'object' || input === null) return { optionCount: null };
  const options = (input as Record<string, unknown>).options;
  return { optionCount: Array.isArray(options) ? options.length : null };
}

/**
 * The card copy for one ask-the-user call.
 *
 * `low`, argued rather than defaulted: the call reaches nothing outside the
 * app, changes nothing on disk, sends nothing anywhere, and spends nothing —
 * its whole effect is a card in the user's own thread that the user is free to
 * ignore. That is strictly less than `capability.search` (which at least reads
 * the connected-app catalog), and nothing like the `medium` of starting another
 * agent's run.
 */
export function summarizeAskUser(input: unknown): ToolSummary {
  const { optionCount } = coerceAskUserInput(input);
  return {
    question:
      optionCount === null
        ? 'Let this agent ask you a question with clickable choices?'
        : `Let this agent ask you a question with ${optionCount} clickable choices?`,
    // A count, never the words. See the head-of-file note.
    redactedArgs: optionCount === null ? {} : { options: optionCount },
    riskProfile: 'low',
    target: ASK_USER_TARGET,
  };
}

export { ASK_USER_PERMISSION_KEY };
