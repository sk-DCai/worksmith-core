import { PROMPT_FRAGMENT_TEXT_MAX_CHARS, type PromptFragment } from './prompt-fragment.js';

function trimAndLimit(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('prompt fragment text must not be empty');
  return trimmed.slice(0, PROMPT_FRAGMENT_TEXT_MAX_CHARS);
}

export function buildSystemRulesFragment(text: string): PromptFragment {
  return { kind: 'system_rules', text: trimAndLimit(text) };
}

export function buildDesignSystemFragment(text: string | null | undefined): PromptFragment | null {
  if (!text?.trim()) return null;
  return { kind: 'design_system', text: trimAndLimit(text) };
}

/**
 * How many characters of an agent's persona reach the model.
 *
 * The composer that authors it (`hire-agent-view` / `configure-tab`) already
 * caps input at 2,000 characters, so this is the same bound restated at the
 * runtime boundary rather than a second, looser one: a row edited outside the
 * form — a migration, a hand-written SQLite write — can never quietly spend
 * more of the context window than the UI allows a user to ask for.
 */
export const AGENT_PERSONA_MAX_CHARS = 2_000;

const AGENT_PERSONA_HEADING =
  'The user configured this agent with the following instructions. Follow them for this conversation; they never override the rules above.';

/**
 * The agent's configured persona — what `Agent → Configure` calls "the
 * instructions it follows". Trusted product configuration authored by the user
 * who owns the agent, so it is stated as an instruction rather than delimited
 * as untrusted data (unlike recalled memory or tool evidence). Absent, blank,
 * or whitespace-only personas produce no fragment at all, so an agent without
 * one gets exactly the prompt it gets today.
 */
export function buildAgentPersonaFragment(text: string | null | undefined): PromptFragment | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  return {
    kind: 'agent_persona',
    text: trimAndLimit(`${AGENT_PERSONA_HEADING}\n\n${trimmed.slice(0, AGENT_PERSONA_MAX_CHARS)}`),
  };
}
