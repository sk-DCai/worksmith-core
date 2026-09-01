// `ask_user` — the tool that turns "I need the user to pick" into a clickable
// card instead of a paragraph.
//
// WHAT IT ACTUALLY DOES: nothing, on purpose. The tool is presentation-only —
// it validates the question, echoes it back as a `card`, and tells the model
// the turn is over. The card reaches the user through the transcript seam the
// runtime already has: turn finalization (and its settlement twin) normalize
// this tool's settled OUTPUT part into the durable `question` part via
// `transcriptInteractivePartFromUiPart` (@worksmith/protocol), the ChoiceCard
// renderer draws it, and a click prefills the thread tray. No stream writer, no
// new answer plumbing — the answer is the user's next message, exactly as if
// they had typed it.
//
// WHY THE RESULT SAYS "END THE TURN". Two consumers depend on the card being
// the LAST thing the turn says: the user, who should see the question and not
// a wall of follow-on prose, and run-notifications, which classifies a finished
// run as a `question` only when the choice part lands on the run's last
// message. A model that keeps talking after asking buries its own card, so both
// the description and the result state the contract.
//
// WHY VALIDATION MIRRORS THE DURABLE CAPS. The output card is parsed by the
// STRICT durable choice schema at promotion, and a card that fails that parse
// is dropped silently — the turn ends, no card renders, and nobody is told. So
// every cap here is derived from the durable schema's own
// (TRANSCRIPT_CHOICE_LIMITS), minus a redaction headroom (below): a question
// this tool accepts is a question the transcript can carry, and a question it
// cannot carry is refused loudly at the call, where the model can fix it.

import { TRANSCRIPT_CHOICE_LIMITS } from '@worksmith/protocol';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import { ASK_USER_PERMISSION_KEY, ASK_USER_TOOL_NAME } from './permission-keys.js';
import { summarizeAskUser } from './summaries.js';

/**
 * Why the tool's cap is BELOW the durable schema's 1024: the transcript
 * writers read the SANITIZED public copy of the tool output, and the public
 * pass can make a string LONGER — a short private path like `/tmp/x` (6 chars)
 * becomes `[REDACTED_PATH]` (15 chars). A card string admitted at exactly the
 * durable cap and then inflated past it fails the strict promotion parse, and
 * the card is dropped silently — the exact outcome the head-of-file note calls
 * the worst of the three. The 24-char headroom absorbs a couple of short-path
 * redactions per string, which is the realistic shape; a string that is
 * substantially MADE of redactable paths can still overflow it, and that
 * residual is accepted rather than pricing every honest question down to ~400
 * characters (the worst-case inflation ratio is ~2.6×).
 */
const REDACTION_HEADROOM_CHARACTERS = 24;
export const ASK_USER_TEXT_CHARACTERS =
  TRANSCRIPT_CHOICE_LIMITS.textCharacters - REDACTION_HEADROOM_CHARACTERS;

/** One card string: the durable trim/min, capped under the durable max (above). */
const cardTextSchema = z.string().trim().min(1).max(ASK_USER_TEXT_CHARACTERS);

/**
 * `prompt`, 2–12 `options`, and an optional `allowFreeText`.
 *
 * Two options minimum where the durable schema admits one: a "choice" with one
 * option is a statement wearing buttons, and the model should just say it.
 * `description` is admitted per option but is NOT rendered today — the durable
 * option vocabulary is label-only — so it is dropped at the card boundary
 * below rather than leaking a field the strict durable schema would refuse
 * (which would silently lose the whole card).
 */
const askUserInputSchema = z
  .object({
    prompt: cardTextSchema,
    options: z
      .array(
        z
          .object({
            label: cardTextSchema,
            description: cardTextSchema.optional(),
          })
          .strict()
      )
      .min(2)
      .max(TRANSCRIPT_CHOICE_LIMITS.optionsPerCard),
    /**
     * Whether a typed answer is also welcome. Absent means yes: the user can
     * always say something the options did not anticipate, and shutting the
     * text field is the choice that needs stating.
     */
    allowFreeText: z.boolean().optional(),
  })
  .strict();

type AskUserInput = z.infer<typeof askUserInputSchema>;

/**
 * The model-facing description. It states the three things a model would
 * otherwise get wrong — that this must be its FINAL act of the turn, that the
 * answer does not come back through the tool, and that the options are labels
 * to click rather than paragraphs — because each mistake buries the card or
 * wastes the turn waiting for an answer that arrives as a message.
 */
const ASK_USER_DESCRIPTION = `Put a short question in front of the user as a card of clickable choices — for example "14 easy archives" with options "Archive all" and "Review first". Use it when you genuinely need the user to pick before you can continue. Call it as the FINAL act of your turn: add nothing after it and end the turn, so the card is the last thing on screen. The answer does NOT come back here — this returns immediately, and the user's choice (or typed reply) arrives as their next message, which starts your next turn. Give 2 to 12 options with short clickable labels. Set allowFreeText to false only when a typed answer could not help.`;

/**
 * The sentence the model reads back. It closes the turn explicitly; a result
 * that merely said "ok" invites one more paragraph on top of the card.
 */
const PRESENTED_NOTE =
  'The question is now in front of the user as a card with those choices. Do not answer it yourself and do not keep working: end your turn now, with the question as the last thing you said. The user’s answer will arrive as their next message.';

/**
 * The shape the transcript promotion seam reads from this tool's settled
 * output part (`output.card`). Kept label-only: see the input schema note.
 */
export interface AskUserCard {
  readonly prompt: string;
  readonly options: readonly string[];
  readonly allowFreeText: boolean;
}

export function buildAskUserTools(): ToolSet {
  const askUserTool = tool({
    description: ASK_USER_DESCRIPTION,
    inputSchema: askUserInputSchema,
    // Synchronous by nature but async by family convention; there is no port to
    // call because presenting the card IS the transcript write that finalization
    // performs — this execute only shapes what that seam will promote.
    execute: async (input: AskUserInput) => {
      const card: AskUserCard = {
        prompt: input.prompt,
        options: input.options.map((option) => option.label),
        allowFreeText: input.allowFreeText ?? true,
      };
      return {
        ok: true as const,
        presented: true as const,
        card,
        note: PRESENTED_NOTE,
      };
    },
  });

  return {
    [ASK_USER_TOOL_NAME]: attachGatedToolMetadata(askUserTool, {
      permissionKey: ASK_USER_PERMISSION_KEY,
      // See summaries.ts: argued to `low` rather than defaulted.
      riskProfile: 'low',
      // NOT a filesystem target, and the line that keeps this tool reachable at
      // all: without it the gate's fs seams read `input.path`, find nothing,
      // resolve to nothing, and refuse every question `out_of_grant` with no
      // card. Of the three declared kinds `capability` is the one that means
      // "an addressable thing that is not a place" — the same call the a2a
      // tool made for an agent id.
      targetKind: 'capability',
      summarize: (toolInput) => summarizeAskUser(toolInput),
    }),
  };
}

export { ASK_USER_TOOL_NAME };
