// `read_handover` — how an agent opens a file another agent handed it (L5-5).
//
// WHY A TOOL OF ITS OWN, and not `fs.read` on the sender's path. A hand-over is
// a read grant on ONE exact registered version, not access to the sender's
// folder: the recipient has no grant on that folder and must never gain one. So
// this tool names the version (artifact id and number, as the message listed
// it), and the port reads that version's retained bytes under the recipient's
// own principal, checking the grant on every call. It never touches the file
// tools or a working path, and a later version of the same file is simply not
// readable through an earlier grant.

import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import type { HandoverReadPort, HandoverReadRefusal } from './handover-port.js';
import {
  ARTIFACT_READ_PERMISSION_KEY,
  artifactVersionTarget,
  READ_HANDOVER_TOOL_NAME,
} from './permission-keys.js';

const readHandoverInputSchema = z
  .object({
    /** As the hand-over message listed it. */
    artifactId: z.string().min(1).max(128),
    version: z.number().int().positive(),
    /**
     * One file inside a folder version, by its path within the folder. Named
     * `member`, not `path`: this tool never addresses a place on disk.
     */
    member: z.string().min(1).max(1024).optional(),
  })
  .strict();

const READ_HANDOVER_DESCRIPTION = `Read a file another agent handed over to you with a message. Give the artifactId and version exactly as the message listed them. You can read only the exact versions that were handed to you, and nothing else of that agent's files. The result is the file's text (a spreadsheet comes back as its sheets' cells, one row per line).`;

const REFUSAL_NOTES: Readonly<Record<HandoverReadRefusal, string>> = {
  not_granted:
    'That version was not handed to you, or the hand-over was withdrawn. Check the artifactId and version in the message; if they match, ask the agent that sent it to hand it over again.',
  not_found:
    'That file version does not exist. Check the artifactId and version in the message again.',
  unavailable:
    'Worksmith no longer holds the bytes of that version, so it cannot be read. Ask the agent that sent it for a fresh copy.',
  folder_member_unsupported:
    'That is a folder version, and reading a handed-over folder or a file inside one is not available yet. Tell the user what you could not open.',
};

/** Card copy: which version, never its content (a consent surface is not a payload viewer). */
function summarizeHandoverRead(input: unknown) {
  const parsed = readHandoverInputSchema.safeParse(input);
  const version = parsed.success ? parsed.data : undefined;
  return {
    question:
      version === undefined
        ? 'Let this agent read a file another agent handed over to it?'
        : `Let this agent read version ${version.version} of a file another agent handed over to it?`,
    redactedArgs:
      version === undefined ? {} : { artifactId: version.artifactId, version: version.version },
    // Reads bytes the producer already shared with exactly this agent, and
    // changes nothing: the same rung as `capability.search`.
    riskProfile: 'low' as const,
    ...(version === undefined
      ? {}
      : { target: artifactVersionTarget(version.artifactId, version.version) }),
  };
}

/** The `read_handover` tool over a port bound to the running agent. */
export function buildHandoverReadTools(handover: HandoverReadPort): ToolSet {
  const readHandover = tool({
    description: READ_HANDOVER_DESCRIPTION,
    inputSchema: readHandoverInputSchema,
    async execute(input) {
      const request = {
        artifactId: input.artifactId,
        version: input.version,
        ...(input.member === undefined ? {} : { member: input.member }),
      };
      const result = await handover.read(request);
      if (result.kind === 'refused') {
        return {
          ok: false as const,
          reason: result.reason,
          note: REFUSAL_NOTES[result.reason],
        };
      }
      if (result.kind === 'binary') {
        return {
          ok: true as const,
          name: result.name,
          version: input.version,
          mimeType: result.mimeType,
          sizeBytes: result.sizeBytes,
          note: 'This file is not text, so its content cannot be shown here. Describe it by its name and type, and tell the user if you needed its content.',
        };
      }
      return {
        ok: true as const,
        name: result.name,
        version: input.version,
        mimeType: result.mimeType,
        content: result.text,
        truncated: result.truncated,
        ...(result.truncated
          ? { note: 'The file is longer than can be shown; this is its beginning only.' }
          : {}),
      };
    },
  });
  return {
    [READ_HANDOVER_TOOL_NAME]: attachGatedToolMetadata(readHandover, {
      permissionKey: ARTIFACT_READ_PERMISSION_KEY,
      riskProfile: 'low',
      // A version is an addressable thing that is not a place: `capability`,
      // for the reason `message_agent` gives. A filesystem kind would send the
      // gate looking for `input.path` inside a grant and refuse every call.
      targetKind: 'capability',
      summarize: summarizeHandoverRead,
    }),
  };
}
