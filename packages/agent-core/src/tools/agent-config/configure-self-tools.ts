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

import {
  agentDescriptionSchema,
  agentNameSchema,
  agentPersonaSchema,
  isDisallowedTextControlCharacter,
} from '@worksmith/protocol';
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
 * How much JSON the approval card may carry for one call (the gate's own cap for
 * a card that asks for room, `approval-args-guard.ts`).
 */
export const CONFIGURE_SELF_CARD_BYTES = 8_192;

/** How much of a value the card shows on each side of the arrow. */
const ECHO_CHARS = { name: 60, description: 200, instructions: 280 } as const;
/** New instructions are shown whole (the persona's own bound), never excerpted. */
const INSTRUCTIONS_CHARS = 2_000;

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/**
 * The most the NEW side of a line can take on the card: the value at its echo
 * bound, every UTF-16 unit three bytes (exact for well-formed text), an
 * ellipsis, and its key. The OLD side is what the agent is called now, which
 * the schema cannot see; the card measures it for real and shortens it to fit
 * (`summarizeConfigureSelf`), never the new text.
 */
const worstLineBytes = (field: 'name' | 'description'): number =>
  byteLength(`,"${field}":""`) + ECHO_CHARS[field] * 3 + byteLength('…');

/**
 * Whether a call's card can show its new instructions WHOLE beside the lines it
 * must also show (CL-617). Checked at the schema, so a call that could only be
 * asked about with a cut text is refused before anything is asked.
 */
export function personaCardFits(
  input: {
    readonly name?: unknown;
    readonly description?: unknown;
    readonly instructions?: unknown;
  },
  budget: number
): boolean {
  if (input.instructions === undefined) return true;
  const instructions = echoToolArgument(input.instructions, INSTRUCTIONS_CHARS) ?? '';
  const lines =
    (input.name === undefined ? 0 : worstLineBytes('name')) +
    (input.description === undefined ? 0 : worstLineBytes('description'));
  return byteLength(JSON.stringify({ instructions })) + lines <= budget;
}

/**
 * No unpaired surrogate (CL-620). JSON writes one as a six-byte `\uXXXX` escape,
 * so an ill-formed value would beat the card's three-byte budget. In `u` mode
 * `\p{Cs}` matches only a LONE surrogate, so this is `String.prototype.isWellFormed`
 * (ES2024, which the desktop's ES2023 lib does not type).
 */
const wellFormed = (value: string): boolean => !/\p{Cs}/u.test(value);
const WELL_FORMED = { message: 'Use plain text: this contains a broken character.' };

/** Nothing a reader would see: whitespace, control and format (zero-width) characters. */
const INVISIBLE = /[\s\p{Cc}\p{Cf}]/gu;

/**
 * Instructions that say something (CL-617, CL-620): the persona's own bound,
 * well formed, no control characters, and not made only of invisible ones, so
 * "   ", "\u0001" or a zero-width space cannot wipe the persona while echoing to
 * nothing on the card.
 */
const instructionsSchema = agentPersonaSchema
  .refine(wellFormed, WELL_FORMED)
  .refine(
    (value) =>
      value.replace(INVISIBLE, '').length > 0 && ![...value].some(isDisallowedTextControlCharacter),
    { message: 'Instructions need some words, and no control characters.' }
  );

/**
 * The refinements ("at least one field", the instructions' content, the card's
 * room) are invisible to the tool fingerprint, so the schema carries a semantic
 * identity (CL-531), bumped whenever the accepted input changes.
 */
export const configureSelfInputSchema = registerToolSchemaSemanticIdentity(
  z
    .object({
      name: agentNameSchema.refine(wellFormed, WELL_FORMED).optional(),
      description: agentDescriptionSchema.refine(wellFormed, WELL_FORMED).optional(),
      /** The agent's instructions: its persona, as the roster edits it. */
      instructions: instructionsSchema.optional(),
    })
    .strict()
    .refine((input) => Object.values(input).some((value) => value !== undefined), {
      message: 'Set at least one of name, description or instructions.',
    })
    .refine((input) => personaCardFits(input, CONFIGURE_SELF_CARD_BYTES), {
      message:
        'Change your instructions on their own: with your new name or description they are too long to show whole on the approval card.',
      path: ['instructions'],
    }),
  'configure_self.input@v2'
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
  'Your current name is already applied: do not repeat it or ask to rename yourself to the name already requested at creation.',
  'Nothing else about you (model, folders, permissions, apps) can change this way.',
].join(' ');

/**
 * `old → new`, or just the new value when the old one is unknown, the same, or
 * given no room (`oldChars` 0). The old side is context; the new side is what
 * is approved, so only the old side is ever shortened.
 */
function changeLine(
  field: ConfigureSelfField,
  before: string | null,
  after: unknown,
  oldChars: number = ECHO_CHARS[field]
): string | null {
  const next = echoToolArgument(after, ECHO_CHARS[field]);
  if (next === null) return null;
  const previous = oldChars === 0 ? null : echoToolArgument(before, oldChars);
  return previous === null || previous === next ? next : `${previous} → ${next}`;
}

/** How much of the OLD name and description the card tries, longest first. */
const OLD_SIDE_CHARS = [undefined, 20, 0] as const;

/**
 * The card. A name or description shows `before → after`. ANY call carrying the
 * instructions field, whatever its value, is judged under
 * `agent.configure.persona`, which always asks (CL-577, CL-617). Its new text
 * comes FIRST and WHOLE: the schema guarantees it fits beside the name and
 * description lines (`personaCardFits`), and the excerpt of the old text is added
 * only while the card still has room. Never throws.
 */
function summarizeConfigureSelf(input: unknown, current: ConfigureSelfProfile | null): ToolSummary {
  const source =
    typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const persona = Object.hasOwn(source, 'instructions');
  const redactedArgs: Record<string, string> = {};
  if (persona) {
    redactedArgs.instructions =
      echoToolArgument(source.instructions, INSTRUCTIONS_CHARS) ?? '(no words)';
  }
  // The real card lines, measured as the row stores them: the old side is
  // shortened, then dropped, until the whole card fits (CL-620).
  for (const oldChars of OLD_SIDE_CHARS) {
    for (const field of ['name', 'description'] as const) {
      const line = changeLine(field, current?.[field] ?? null, source[field], oldChars);
      if (line !== null) redactedArgs[field] = line;
    }
    if (byteLength(JSON.stringify(redactedArgs)) <= CONFIGURE_SELF_CARD_BYTES) break;
  }
  const before = echoToolArgument(current?.instructions, ECHO_CHARS.instructions);
  if (persona && before !== null) {
    const withBefore = { ...redactedArgs, instructionsBefore: before };
    if (byteLength(JSON.stringify(withBefore)) <= CONFIGURE_SELF_CARD_BYTES) {
      redactedArgs.instructionsBefore = before;
    }
  }
  return {
    question: persona
      ? 'Let this bot rewrite its own instructions? It follows them in every later conversation.'
      : 'Let this bot change its own name or description?',
    redactedArgs,
    ...(persona
      ? {
          permissionKey: AGENT_CONFIGURE_PERSONA_PERMISSION_KEY,
          redactedArgsBytes: CONFIGURE_SELF_CARD_BYTES,
        }
      : {}),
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
