import { z } from 'zod';
import { RUNTIME_LIMITS } from '../runtime/limits.js';
import {
  TRANSCRIPT_BODY_VERSION,
  type TranscriptBody,
  type TranscriptBodyDraft,
} from './transcript-message.js';

/**
 * The `system:crash-repair` notice (transcript RFC C-10; plan §3.2-7).
 *
 * WHAT IT IS FOR. A resume that finds tool calls the crash left open tells the
 * MODEL what happened, inside the repaired checkpoint. Until this file the
 * PERSON — whose file write may or may not have landed — was told nothing at
 * all: `AgentRuntimeHooks.onToolCallsRepaired` had no production implementer,
 * and `system:crash-repair` had no producer, so C-10 named an author id nothing
 * ever wrote.
 *
 * WHY IT LIVES IN THE PROTOCOL. Two processes read this row from opposite ends —
 * the utility writes it through `TranscriptStore`, and the Log projects it back
 * out of `transcript_messages` — and a notice whose shape were spelled twice is
 * a notice the reader can silently stop recognising. Exactly the reasoning
 * behind `transcriptAppendKey`: the derivations several writers must agree on
 * live here, and nowhere else.
 *
 * NO SCHEMA WORK. `transcriptPartSchema` is typed only by `type` and passes
 * everything else through (C-13), so the notice rides an ordinary part of an
 * ordinary body. The guidance is the body's `text`, which is what makes the row
 * legible to every existing reader — the export, the FTS projection, and a
 * renderer that knows nothing about crash repair.
 */

/** The part type the notice's structured half rides on. */
export const TRANSCRIPT_CRASH_REPAIR_PART_TYPE = 'crash-repair';

/**
 * The guidance bound. The two shipped sentences are ~250 characters; the cap is
 * here so a future one cannot turn a bookkeeping row into a paragraph on a
 * surface that renders it as a line.
 */
const CRASH_REPAIR_GUIDANCE_CHARACTERS = 1_024;

/**
 * `code` is a STRING here, not the runtime's `CrashRepairCode` union.
 *
 * The protocol may not depend on `@worksmith/agent-core` (the dependency runs
 * the other way), and a durable row must survive a build that has since renamed
 * or added a code — the same fail-open rule C-13 applies to parts. The writer
 * passes its own union through; readers treat it as the label it is.
 */
export const transcriptCrashRepairNoticeSchema = z
  .object({
    toolName: z.string().min(1).max(RUNTIME_LIMITS.idCharacters),
    code: z.string().min(1).max(RUNTIME_LIMITS.idCharacters),
    /** What the model was told, verbatim — and what the Log prints as the reason. */
    guidance: z.string().min(1).max(CRASH_REPAIR_GUIDANCE_CHARACTERS),
  })
  .strict();
export type TranscriptCrashRepairNotice = z.infer<typeof transcriptCrashRepairNoticeSchema>;

/**
 * The body one repaired tool call is recorded as.
 *
 * The guidance is BOTH the part's field and the body's `text`: the part is what
 * the Log reads structurally, and the text is what every reader that has never
 * heard of crash repair shows. A row that carried only the structured half would
 * render as an empty message on any surface that walks `text`.
 */
export function crashRepairNoticeBody(notice: TranscriptCrashRepairNotice): TranscriptBodyDraft {
  const parsed = transcriptCrashRepairNoticeSchema.parse(notice);
  return {
    v: TRANSCRIPT_BODY_VERSION,
    parts: [{ type: TRANSCRIPT_CRASH_REPAIR_PART_TYPE, ...parsed }],
    text: parsed.guidance,
  };
}

/**
 * The notice a stored body carries, or `null` when it is not one.
 *
 * The three fields are lifted OUT of the part before they are validated, rather
 * than the part being validated as the notice: a part carries its own `type`
 * (and, under C-13, whatever a newer build added beside it), and a strict parse
 * of the whole part would refuse every row it was meant to read.
 */
export function readCrashRepairNotice(body: TranscriptBody): TranscriptCrashRepairNotice | null {
  for (const part of body.parts) {
    if (part.type !== TRANSCRIPT_CRASH_REPAIR_PART_TYPE) continue;
    const candidate = part as Record<string, unknown>;
    const parsed = transcriptCrashRepairNoticeSchema.safeParse({
      toolName: candidate.toolName,
      code: candidate.code,
      guidance: candidate.guidance,
    });
    if (parsed.success) return parsed.data;
  }
  return null;
}
