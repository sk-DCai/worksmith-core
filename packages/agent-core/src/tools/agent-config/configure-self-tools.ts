// `configure_self` (L7-5): an agent sets its own name, description and
// instructions mid-conversation, and nothing else about itself.
//
// THREE FIELDS, BY CONSTRUCTION. The input schema is strict and names only
// `name`, `description` and `instructions`, each bounded by the roster's own
// field schema, so posture, model, folders, skills, apps, pause and the identity
// mark are refused before the gate sees the call. The port it hands the change
// to (the desktop's configure-self-port.ts) writes only those three columns.
//
// SEEN, EVERY TIME. The call asks by default, with a card showing each field's
// before and after; each applied change leaves a quiet system row in the
// conversation ("Renamed to Atlas"), keyed by the call so a replay writes it
// once.

import { agentDescriptionSchema, agentNameSchema, agentPersonaSchema } from '@worksmith/protocol';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { registerToolSchemaSemanticIdentity } from '../../turn-loop/tool-definition-fingerprint.js';
import { echoToolArgument } from '../fs/summaries.js';
import { attachGatedToolMetadata, type ToolSummary } from '../tool-metadata.js';
import {
  AGENT_CONFIGURE_PERMISSION_KEY,
  AGENT_CONFIGURE_PERSONA_PERMISSION_KEY,
  CONFIGURE_SELF_TARGET,
  CONFIGURE_SELF_TOOL_NAME,
} from './permission-keys.js';

/**
 * "At least one field" is a refinement, which the tool fingerprint cannot see,
 * so the schema carries a semantic identity (CL-531); bump it when the accepted
 * input changes.
 */
export const configureSelfInputSchema = registerToolSchemaSemanticIdentity(
  z
    .object({
      name: agentNameSchema.optional(),
      description: agentDescriptionSchema.optional(),
      /** The agent's instructions: its persona, as the roster edits it. */
      instructions: agentPersonaSchema.optional(),
    })
    .strict()
    .refine((input) => Object.values(input).some((value) => value !== undefined), {
      message: 'Set at least one of name, description or instructions.',
    }),
  'configure_self.input@v1'
);

/** The change a call asks for: only the three fields, only those it set. */
export type ConfigureSelfChange = z.infer<typeof configureSelfInputSchema>;
type ConfigureSelfField = keyof ConfigureSelfChange;

/** What the agent is now, for the card's "before". */
export interface ConfigureSelfProfile {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
}

export type ConfigureSelfOutcome =
  | { readonly applied: true; readonly changed: readonly ConfigureSelfField[] }
  | { readonly applied: false; readonly reason: 'unavailable' };

/**
 * The trusted port, bound to ONE run's agent at tool-build time. `apply` writes
 * the fields and the system row together, idempotently per tool call.
 */
export interface ConfigureSelfToolContext {
  /** Null when the run has no agent it may change (no product identity). */
  current(): ConfigureSelfProfile | null;
  apply(toolCallId: string, change: ConfigureSelfChange): ConfigureSelfOutcome;
}

const DESCRIPTION = [
  'Change your own name, one-line description or instructions when the person asks you to,',
  'or when they have agreed what you should be called or do. Set only the fields that change.',
  'Nothing else about you (model, folders, permissions, apps) can change this way.',
].join(' ');

/** How much of a value the card shows on each side of the arrow. */
const ECHO_CHARS = { name: 60, description: 200, instructions: 280 } as const;
/** New instructions are shown whole (the persona's own bound), never excerpted. */
const INSTRUCTIONS_CHARS = 2_000;

/** `old → new`, or just the new value when the old one is unknown or the same. */
function changeLine(
  field: ConfigureSelfField,
  before: string | null,
  after: unknown
): string | null {
  const next = echoToolArgument(after, ECHO_CHARS[field]);
  if (next === null) return null;
  const previous = echoToolArgument(before, ECHO_CHARS[field]);
  return previous === null || previous === next ? next : `${previous} → ${next}`;
}

/**
 * The card. A name or description shows `before → after`. New instructions are
 * shown WHOLE, with an excerpt of the old ones beside them, and move the call to
 * `agent.configure.persona`, which always asks (CL-577): the person reads exactly
 * what the agent wants to tell itself for every later run. Never throws.
 */
export function summarizeConfigureSelf(
  input: unknown,
  current: ConfigureSelfProfile | null
): ToolSummary {
  const source =
    typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const redactedArgs: Record<string, string> = {};
  for (const field of ['name', 'description'] as const) {
    const line = changeLine(field, current?.[field] ?? null, source[field]);
    if (line !== null) redactedArgs[field] = line;
  }
  const instructions = echoToolArgument(source.instructions, INSTRUCTIONS_CHARS);
  if (instructions !== null) {
    redactedArgs.instructions = instructions;
    const before = echoToolArgument(current?.instructions, ECHO_CHARS.instructions);
    if (before !== null) redactedArgs.instructionsBefore = before;
  }
  return {
    question:
      instructions === null
        ? 'Let this agent change its own name or description?'
        : 'Let this agent rewrite its own instructions? It follows them in every later conversation.',
    redactedArgs,
    // The whole new text and the other lines fit in 8 KB of card JSON.
    ...(instructions === null
      ? {}
      : { permissionKey: AGENT_CONFIGURE_PERSONA_PERMISSION_KEY, redactedArgsBytes: 8_192 }),
    // Medium, argued: nothing leaves the machine and nothing runs, but the
    // instructions steer every later run of this agent, which is more than a
    // ping (low) and less than starting other work.
    riskProfile: 'medium',
    target: CONFIGURE_SELF_TARGET,
  };
}

export function buildConfigureSelfTools(context: ConfigureSelfToolContext): ToolSet {
  const configureSelf = tool({
    description: DESCRIPTION,
    inputSchema: configureSelfInputSchema,
    async execute(input: ConfigureSelfChange, options: { readonly toolCallId: string }) {
      const change: ConfigureSelfChange = {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
      };
      const outcome = context.apply(options.toolCallId, change);
      if (!outcome.applied) {
        return {
          ok: false as const,
          reason: outcome.reason,
          note: 'Nothing changed: this conversation cannot change or show your profile.',
        };
      }
      return {
        ok: true as const,
        changed: outcome.changed,
        note:
          outcome.changed.length === 0
            ? 'Nothing changed: those are already your settings.'
            : 'Changed. The person sees a note of it in the conversation.',
      };
    },
  });
  return {
    [CONFIGURE_SELF_TOOL_NAME]: attachGatedToolMetadata(configureSelf, {
      permissionKey: AGENT_CONFIGURE_PERMISSION_KEY,
      riskProfile: 'medium',
      // Not a filesystem target: without this the fs preflight would look for a
      // `path` the call never carries and refuse every call out of grant.
      targetKind: 'capability',
      summarize: (toolInput) => summarizeConfigureSelf(toolInput, context.current()),
    }),
  };
}

export { CONFIGURE_SELF_TOOL_NAME };
