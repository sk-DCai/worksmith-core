import { z } from 'zod';

import { immutableSnapshot } from '../shared/immutable-snapshot.js';
import { PromptFragmentKindSchema } from './prompt-fragment.js';

export const PromptTemplateSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z][a-z0-9_-]*$/u)
      .max(128),
    description: z.string().max(500).optional(),
    slots: z
      .array(PromptFragmentKindSchema)
      .min(1)
      .max(32)
      .refine((slots) => new Set(slots).size === slots.length),
  })
  .strict();
export type PromptTemplate = z.infer<typeof PromptTemplateSchema>;

export const DEFAULT_AGENT_TEMPLATE = immutableSnapshot(
  PromptTemplateSchema.parse({
    id: 'worksmith_default_agent',
    description: 'Default Worksmith runtime-neutral agent prompt.',
    // Order is the security property here, so it is stated once, in this list.
    //
    // The base rules lead. The agent's own configured instructions sit directly
    // under them and above every context block: trusted product configuration,
    // not recalled or model-authored content. Everything after that is context —
    // and `skill_context` is last, furthest from the rules it must never
    // override, because until F-60 it was FIRST, ahead of both (D-08).
    //
    // `messaging_voice` (D-64) sits directly AFTER the persona and before every
    // context block, and the position is the decision: read after the persona it
    // flavours what that persona already established rather than replacing it,
    // and read before the context blocks it is a rule about the reply rather
    // than one more thing recalled about the world. It carries its own
    // precedence clause for the same reason the persona heading does.
    //
    // L2-3: this template is the STABLE block the provider caches, so every
    // slot here must be the same bytes from turn to turn. The clock
    // (`current_time`) and the recalled memory (`memory_digest`) change per turn,
    // so they moved to the volatile block appended to the newest user message
    // (`default-prompt-builder.ts`); `skill_context` is now the attached-skill
    // INDEX, with bodies read on demand.
    slots: ['system_rules', 'agent_persona', 'messaging_voice', 'design_system', 'skill_context'],
  })
);

export interface PromptRegistry {
  readonly register: (template: PromptTemplate) => void;
  readonly get: (id: string) => PromptTemplate | undefined;
  readonly list: () => readonly PromptTemplate[];
}

export function createPromptRegistry(initial: readonly PromptTemplate[] = []): PromptRegistry {
  const templates = new Map<string, PromptTemplate>();
  const register = (template: PromptTemplate): void => {
    const parsed = PromptTemplateSchema.parse(template);
    if (templates.has(parsed.id)) {
      throw new Error(`prompt template already registered: ${parsed.id}`);
    }
    templates.set(parsed.id, immutableSnapshot(parsed));
  };
  for (const template of initial) register(template);
  return {
    register,
    get: (id) => {
      const template = templates.get(id);
      return template ? immutableSnapshot(template) : undefined;
    },
    list: () =>
      immutableSnapshot(
        [...templates.values()].sort((left, right) => left.id.localeCompare(right.id))
      ),
  };
}
