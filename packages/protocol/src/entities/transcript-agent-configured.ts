import { z } from 'zod';
import { agentNameSchema } from './agent.js';
import { TRANSCRIPT_BODY_VERSION, type TranscriptBody } from './transcript-message.js';

/**
 * The quiet line an agent's own profile change leaves in its conversation (L7-5):
 * "Renamed to Atlas", "Updated its description and instructions".
 *
 * Same discipline as the model-remap line (`transcript-model-remap.ts`), and the
 * same author, `system:work-unit` (CL-559): a closed one-part `system_event`
 * body the renderer recognises exactly, and nothing else. A new author id would
 * need transcript_messages' CHECK rebuilt, which is not worth a label.
 *
 * Only a new NAME is echoed. A description or instructions can be long, and the
 * line is a note that something changed, not a copy of it; the agent's settings
 * show the words.
 */
export const TRANSCRIPT_AGENT_CONFIGURED_PART_TYPE = 'agent-configured';

const agentConfiguredFieldSchema = z.enum(['name', 'description', 'instructions']);
export type AgentConfiguredField = z.infer<typeof agentConfiguredFieldSchema>;

export const transcriptAgentConfiguredPartSchema = z
  .object({
    type: z.literal(TRANSCRIPT_AGENT_CONFIGURED_PART_TYPE),
    changed: z.array(agentConfiguredFieldSchema).min(1).max(3),
    name: agentNameSchema.optional(),
  })
  .strict()
  .refine((part) => new Set(part.changed).size === part.changed.length)
  .refine((part) => part.changed.includes('name') === (part.name !== undefined));
export type TranscriptAgentConfiguredPart = z.infer<typeof transcriptAgentConfiguredPartSchema>;

const transcriptAgentConfiguredBodySchema = z
  .object({
    v: z.literal(TRANSCRIPT_BODY_VERSION),
    parts: z.tuple([transcriptAgentConfiguredPartSchema]),
    text: z.string().min(1).max(200),
  })
  .strict()
  .refine((body) => body.text === agentConfiguredText(body.parts[0]));
export type TranscriptAgentConfiguredBody = z.infer<typeof transcriptAgentConfiguredBodySchema>;

/** The sentence, derived from the part alone, so the two can never disagree. */
function agentConfiguredText(part: Omit<TranscriptAgentConfiguredPart, 'type'>): string {
  const others = part.changed.filter((field) => field !== 'name');
  const updated = others.length === 0 ? null : `updated its ${others.join(' and ')}`;
  if (part.name === undefined) {
    return updated === null ? '' : `${updated.charAt(0).toUpperCase()}${updated.slice(1)}`;
  }
  return updated === null ? `Renamed to ${part.name}` : `Renamed to ${part.name}, and ${updated}`;
}

/** Build the closed body for the fields one call actually changed (in field order). */
export function agentConfiguredBody(change: {
  readonly name?: string;
  readonly description?: string;
  readonly instructions?: string;
}): TranscriptAgentConfiguredBody {
  const changed = agentConfiguredFieldSchema.options.filter((field) => change[field] !== undefined);
  const part = {
    type: TRANSCRIPT_AGENT_CONFIGURED_PART_TYPE,
    changed,
    ...(change.name === undefined ? {} : { name: change.name }),
  };
  return transcriptAgentConfiguredBodySchema.parse({
    v: TRANSCRIPT_BODY_VERSION,
    parts: [part],
    text: agentConfiguredText(part),
  });
}

/** Read only the exact one-part body; anything else is not this event. */
export function readTranscriptAgentConfigured(
  body: TranscriptBody
): TranscriptAgentConfiguredPart | null {
  const parsed = transcriptAgentConfiguredBodySchema.safeParse(body);
  return parsed.success ? parsed.data.parts[0] : null;
}
