import { z } from 'zod';
import { footprintSchema, memoryReceiptEntrySchema } from '../entities/index.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { artifactContentSchema, artifactReadRequestSchema } from './artifact-content.js';
import { artifactReadWithOriginalResponseSchema } from './artifact-original.js';
import { defineChannel } from './channel.js';
import { requestCap, responseCap } from './channel-schemas.js';
import { transcriptArtifactReferenceChannel } from './transcript-artifact-reference-channel.js';

/**
 * The footprint read models (W3 §D9): the per-task Files ledger and the
 * per-run Outputs/Sources summary. Read-only; utility-backed like the rest.
 *
 * `readArtifact` extends the namespace from "what did this task touch" to
 * "and what does that file SAY" (E2E-SCENARIOS §D2). It lives here, beside
 * `listForTask`, because a footprint of the requested task is the only thing
 * it will read: the authorization subject is the footprint, not the path.
 * Unlike its neighbours it is NOT a plain relay — main authorizes it against
 * the run's own folder grants and canonicalizes the path before reading (see
 * main/artifact-content-relay.ts).
 */
const footprintsChannelDefinitions = {
  readArtifact: defineChannel({
    request: requestCap(artifactReadRequestSchema, 'Artifact-read request'),
    response: publicResponseSchema(artifactContentSchema),
  }),
  // Requests use the ordinary JSON boundary; responses use structured clone
  // so original bytes never inflate into JSON or base64 in the renderer.
  readArtifactWithOriginal: defineChannel({
    request: requestCap(artifactReadRequestSchema, 'Artifact-read request'),
    response: artifactReadWithOriginalResponseSchema,
  }),
  listForTask: defineChannel({
    request: requestCap(z.object({ taskId: runtimeIdSchema }).strict(), 'Footprint-list request'),
    response: responseCap(
      z.object({ footprints: z.array(footprintSchema).max(1_000) }).strict(),
      'Footprint-list response'
    ),
  }),
  listTranscriptArtifacts: transcriptArtifactReferenceChannel,
  summaryForRun: defineChannel({
    request: requestCap(z.object({ runId: runtimeIdSchema }).strict(), 'Footprint-summary request'),
    response: responseCap(
      z
        .object({
          outputs: z.array(footprintSchema).max(1_000),
          sources: z.array(footprintSchema).max(1_000),
          counts: z
            .object({
              approvalsAsked: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
              approvalsGranted: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            })
            .strict(),
          /**
           * Memory the run's curation produced or reinforced (INTENT: "Memory
           * extraction is a consequence, so it appears on the task receipt").
           * OPTIONAL and additive: a producer without a memory runtime wired
           * omits it and the receipt renders exactly as before.
           */
          memory: z.array(memoryReceiptEntrySchema).max(16).optional(),
        })
        .strict(),
      'Footprint-summary response'
    ),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const footprintsChannels: Readonly<typeof footprintsChannelDefinitions> =
  footprintsChannelDefinitions;
