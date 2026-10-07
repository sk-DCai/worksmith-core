// `publish_copy` (L8-2b): an agent saves its OWN copy of a file another agent
// handed over to it, so it can build on it.
//
// A HAND-OVER IS READ-ONLY. `read_handover` opens the exact version that was
// handed over, and nothing can change it. To edit, the agent publishes a copy
// into one of its own folders: C2 registers it as this agent's own output,
// from the handed-over version's retained bytes (never the producer's working
// file), as a create-only publication under the call's C1 intent. Its
// provenance (which agent made it, which artifact, which version) rides on
// that intent.
//
// JUDGED AS A FILE WRITE. The call is gated as `fs.write` on its destination
// `path`, so it asks exactly as saving any new file does and a folder grant or
// Full access covers it the same way. There is no new permission key. An
// existing file or folder at the destination is refused, never replaced
// (CL-162).
//
// NEVER PASSED ON. A copy can't be handed to another agent by the agent that
// holds it; only the person can share it (C2 refuses the grant, and the
// hand-over refuses to name it).

import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { type FsSummaryContext, summarizeWrite } from '../fs/summaries.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';

export const PUBLISH_COPY_TOOL_NAME = 'publish_copy';

const publishCopyInputSchema = z
  .object({
    /** As the hand-over listed it. */
    artifactId: z.string().min(1).max(128),
    version: z.number().int().positive(),
    /** Where the copy is saved: a new file inside one of this agent's own folders. */
    path: z.string().min(1).max(4_096),
  })
  .strict();

export type PublishCopyInput = z.infer<typeof publishCopyInputSchema>;

/** Why a copy was not saved; each has a sentence the model can act on. */
export type PublishCopyRefusal =
  | 'not_granted'
  | 'own_file'
  | 'folder_unsupported'
  | 'unavailable'
  | 'out_of_grant'
  | 'target_conflict'
  | 'not_saved';

export type PublishCopyResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly artifactId: string;
      readonly version: number;
    }
  | { readonly ok: false; readonly reason: PublishCopyRefusal };

/** The trusted half, bound to the running agent and run by composition, never by the model. */
export interface PublishCopyPort {
  publish(input: PublishCopyInput & { readonly toolCallId: string }): Promise<PublishCopyResult>;
}

const PUBLISH_COPY_DESCRIPTION = `Save your own copy of a file another agent handed over to you, so you can change or build on it. Give the artifactId and version exactly as the hand-over listed them, and path: where to save the copy, as a new file inside one of your folders. The copy is yours; the handed-over version stays as it was. You can't pass a copy on to another agent; only the user can share it.`;

const REFUSAL_NOTES: Readonly<Record<PublishCopyRefusal, string>> = {
  not_granted:
    'That version was not handed to you, or the hand-over was withdrawn. Check the artifactId and version in the message.',
  own_file: 'That file is already yours, so there is nothing to copy.',
  folder_unsupported:
    'That is a folder version, and copying a handed-over folder is not available yet. Tell the user what you could not copy.',
  unavailable:
    'Worksmith no longer holds the bytes of that version, so it cannot be copied. Ask the agent that sent it for a fresh copy.',
  out_of_grant: 'That path is not inside a folder you can write to. Choose a path in your folders.',
  target_conflict:
    'Something already exists at that path, and a copy never replaces it. Choose a new file name.',
  not_saved: 'The copy could not be saved. Try again, or tell the user.',
};

/**
 * The `publish_copy` tool over a port bound to the running agent. `context` is
 * the fs tools' own card context (home folder and live grants), so the card
 * names the destination folder exactly as a new file's card does.
 */
export function buildPublishCopyTools(
  port: PublishCopyPort,
  context: FsSummaryContext = {}
): ToolSet {
  const publishCopy = tool({
    description: PUBLISH_COPY_DESCRIPTION,
    inputSchema: publishCopyInputSchema,
    async execute(input, options?: { readonly toolCallId?: string }) {
      const result = await port.publish({ ...input, toolCallId: options?.toolCallId ?? '' });
      if (!result.ok)
        return { ok: false, reason: result.reason, note: REFUSAL_NOTES[result.reason] };
      // `created` and `path` leave the same footprint a new file's write does.
      return {
        ok: true,
        created: true,
        path: result.path,
        artifactId: result.artifactId,
        version: result.version,
      };
    },
  });
  return {
    [PUBLISH_COPY_TOOL_NAME]: attachGatedToolMetadata(publishCopy, {
      permissionKey: 'fs.write',
      riskProfile: 'medium',
      // A read-only share or an existing destination is refused before any card.
      newFileOnly: true,
      // Never reclassified to `fs.overwrite`: a copy onto an existing file is
      // refused before the card (`newFileOnly`), so the question is always about
      // a new file.
      summarize: (input) => {
        const parsed = publishCopyInputSchema.safeParse(input);
        const path = parsed.success ? parsed.data.path : '(unknown file)';
        const card = summarizeWrite(path, context);
        return {
          ...card,
          question: card.question.replace(
            /^Save a new file /u,
            'Save a copy of a file another agent handed over, as '
          ),
        };
      },
    }),
  };
}
