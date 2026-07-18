import { RuntimeIdentityContextSchema } from '../agents/identity-context.js';
import {
  type PromptFragment,
  type PromptFragmentKind,
  PromptFragmentSchema,
} from './prompt-fragment.js';
import { type PromptTemplate, PromptTemplateSchema } from './prompt-registry.js';

export interface BuildSystemPromptInput {
  readonly identity: unknown;
  readonly template: PromptTemplate;
  readonly fragments: Readonly<Record<PromptFragmentKind, PromptFragment | null>>;
  readonly templateHeader?: string;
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
  RuntimeIdentityContextSchema.parse(input.identity);
  const template = PromptTemplateSchema.parse(input.template);
  const parts: string[] = [];
  const header = input.templateHeader?.trim();
  if (header) parts.push(header.slice(0, 2_000));
  for (const slot of template.slots) {
    const fragment = input.fragments[slot];
    if (!fragment) continue;
    const parsed = PromptFragmentSchema.parse(fragment);
    if (parsed.kind !== slot) {
      throw new Error(`fragment kind ${parsed.kind} does not match slot ${slot}`);
    }
    parts.push(parsed.text);
  }
  return removeControlCharacters(parts.join('\n\n')).trim();
}
