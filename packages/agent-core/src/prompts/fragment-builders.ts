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
