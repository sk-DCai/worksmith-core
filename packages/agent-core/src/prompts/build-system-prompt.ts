import { RuntimeIdentityContextSchema } from '../agents/identity-context.js';
import {
  type PromptFragment,
  type PromptFragmentKind,
  PromptFragmentSchema,
} from './prompt-fragment.js';
import { type PromptTemplate, PromptTemplateSchema } from './prompt-registry.js';

/**
 * F-60: there used to be a `templateHeader` here, prepended ahead of every slot.
 * It had exactly one caller — the skill-context section — and its position was
 * unreachable by the template, so no ordering decision recorded in
 * `DEFAULT_AGENT_TEMPLATE` could describe where that content actually landed.
 * The field is gone rather than reordered: with it, position zero stays one
 * argument away from any future caller; without it, the slot list is the only
 * way into the prompt and therefore the only place order can be changed.
 */
export interface BuildSystemPromptInput {
  readonly identity: unknown;
  readonly template: PromptTemplate;
  readonly fragments: Readonly<Record<PromptFragmentKind, PromptFragment | null>>;
}

function removeControlCharacters(value: string): string {
  return [...value]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code === 9 || code === 10 || (code > 31 && code !== 127);
    })
    .join('');
}

export function buildSystemPrompt(input: BuildSystemPromptInput): string {
  return buildSystemPromptWithFragments(input).instructions;
}

/** Metadata spans partition the rendered bytes, including separators and final trimming. */
export function buildSystemPromptWithFragments(input: BuildSystemPromptInput): {
  readonly instructions: string;
  readonly fragments: readonly { readonly name: string; readonly text: string }[];
} {
  RuntimeIdentityContextSchema.parse(input.identity);
  const template = PromptTemplateSchema.parse(input.template);
  const parts: string[] = [];
  const names: string[] = [];
  for (const slot of template.slots) {
    const fragment = input.fragments[slot];
    if (!fragment) continue;
    const parsed = PromptFragmentSchema.parse(fragment);
    if (parsed.kind !== slot) {
      throw new Error(`fragment kind ${parsed.kind} does not match slot ${slot}`);
    }
    parts.push(parsed.text);
    names.push(slot);
  }
  const joined = removeControlCharacters(parts.join('\n\n'));
  const instructions = joined.trim();
  const rendered = parts.map((part, index) =>
    removeControlCharacters(`${index ? '\n\n' : ''}${part}`)
  );
  const start = joined.length - joined.trimStart().length;
  const end = start + instructions.length;
  let offset = 0;
  const fragments = rendered.map((text, index) => {
    const from = Math.max(0, start - offset);
    const to = Math.max(from, Math.min(text.length, end - offset));
    offset += text.length;
    return { name: names[index] ?? 'instructions (opaque)', text: text.slice(from, to) };
  });
  return { instructions, fragments };
}
