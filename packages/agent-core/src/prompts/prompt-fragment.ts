import { SKILL_LOADING_LIMITS } from '@worksmith/protocol';
import { z } from 'zod';

export const PROMPT_FRAGMENT_TEXT_MAX_CHARS = 8_000;

export const PromptFragmentKindSchema = z.enum([
  'system_rules',
  'agent_persona',
  'messaging_voice',
  'current_time',
  'design_system',
  'memory_digest',
  'skill_context',
]);
export type PromptFragmentKind = z.infer<typeof PromptFragmentKindSchema>;

export const PromptFragmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('system_rules'), text: z.string().min(1).max(8_000) }),
  z.object({ kind: z.literal('agent_persona'), text: z.string().min(1).max(8_000) }),
  z.object({ kind: z.literal('messaging_voice'), text: z.string().min(1).max(8_000) }),
  z.object({ kind: z.literal('current_time'), text: z.string().min(1).max(8_000) }),
  z.object({ kind: z.literal('design_system'), text: z.string().min(1).max(8_000) }),
  z.object({
    kind: z.literal('memory_digest'),
    text: z.string().min(1).max(8_000),
    itemCount: z.number().int().min(0).max(64),
  }),
  z.object({
    kind: z.literal('skill_context'),
    text: z.string().min(1).max(SKILL_LOADING_LIMITS.fragmentChars),
  }),
]);
export type PromptFragment = z.infer<typeof PromptFragmentSchema>;
