import { z } from 'zod';
import { approvalPostureSchema, DEFAULT_AGENT_ID } from '../entities/agent.js';
import { USAGE_FRAGMENT_NAME_MAX } from '../entities/run-usage-observation.js';
import { skillDefinitionSchema } from '../entities/skill-definition.js';
import { TRANSCRIPT_LIMITS } from '../entities/transcript-message.js';
import {
  boundedTextSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  withSerializedByteCap,
} from './limits.js';
import { providerSelectionSchema } from './provider-descriptor.js';

/**
 * Opaque main-issued attachment selections. The renderer can return a handle
 * it received from main, but no host path or utility staging path can enter the
 * public run contract. Main consumes each bounded handle at the IPC boundary.
 */
/** Main-issued, URL-safe opaque capability; host paths cannot satisfy this shape. */
export const fileCapabilityHandleSchema = z
  .string()
  .min(32)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/u);

export const startRunAttachmentHandlesSchema = z
  .array(fileCapabilityHandleSchema)
  .min(1)
  .max(TRANSCRIPT_LIMITS.attachmentsPerMessage)
  .refine((handles) => new Set(handles).size === handles.length, {
    message: 'Attachment handles must be unique',
  });

/**
 * How many folders one chat may narrow itself to. A chat scope is a SUBSET of
 * the agent's own grants, and an agent with more granted folders than this has a
 * settings problem the composer cannot fix; the cap keeps a hostile renderer
 * from handing admission an unbounded path list to canonicalize.
 */
const MAXIMUM_RUN_SCOPE_PATHS = 64;

/**
 * The per-chat folder scope one run is asked to work under (agent-desk plan §1
 * invariant 4: "agent-level defaults plus per-chat on/off overrides in the
 * composer folder chip; 'work with no folder' is legal").
 *
 * The renderer PROPOSES; admission DISPOSES. `subset` names paths the composer
 * showed the user from that agent's own grants, and admission accepts them only
 * when each one is still an exact granted path — a scope can therefore narrow
 * the run's grants and never widen them. An ABSENT field means `inherit`, which
 * is exactly today's behaviour, so every pre-existing caller is unchanged.
 */
export const runFolderScopeSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('inherit') }).strict(),
  z.object({ mode: z.literal('none') }).strict(),
  z
    .object({
      mode: z.literal('subset'),
      paths: z.array(z.string().min(1).max(4_096)).min(1).max(MAXIMUM_RUN_SCOPE_PATHS),
    })
    .strict(),
]);
export type RunFolderScope = z.infer<typeof runFolderScopeSchema>;

/** The producer and admission share this prefix; names must fit durable usage observations. */
export const SKILL_REFUSAL_FRAGMENT_PREFIX = 'volatile:skill-refused:';
export const SKILL_FRAGMENT_ID_MAX = USAGE_FRAGMENT_NAME_MAX - SKILL_REFUSAL_FRAGMENT_PREFIX.length;
export const START_RUN_SKILL_IDS_MAX = 16;

/** Keep unavailable choices representable so the turn can record each refusal. */
export const startRunSkillIdsSchema = z
  .array(skillDefinitionSchema.shape.id.max(SKILL_FRAGMENT_ID_MAX))
  .max(START_RUN_SKILL_IDS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, 'Skill ids must be unique');

export const startRunRequestSchema = withSerializedByteCap(
  z
    .object({
      clientRequestId: runtimeIdSchema,
      taskId: runtimeIdSchema,
      /** Renderer-selected project identity only; roots/paths remain trusted-side data. */
      projectId: runtimeIdSchema.nullable().default(null),
      inputMessageId: runtimeIdSchema,
      content: boundedTextSchema(),
      provider: providerSelectionSchema,
      /** Resolve durable bot settings at admission; absent preserves explicit legacy starts. */
      modelActivity: z.enum(['chat', 'tasks', 'all-work']).optional(),
      /** W5 A1: roster identity; omission defaults to the trusted built-in assistant. */
      agentId: runtimeIdSchema.default(DEFAULT_AGENT_ID),
      /** Room identity survives a refused first binding; admission binds it atomically. */
      groupId: runtimeIdSchema.optional(),
      threadRootId: runtimeIdSchema.optional(),
      /**
       * The message this send ANSWERS, in the same conversation (the finalised
       * design's quote-reply, P:191; UI audit 2026-09-08). The user's durable
       * row is written with it as `reply_to_id`, which is what draws the quote
       * line above the sent bubble on this machine and on a later read.
       *
       * A HINT, not an instruction: preparation resolves the id and keeps it
       * only when it names a message in the very conversation this run posts
       * into, and otherwise drops it and starts the run anyway. A quote whose
       * target was compacted away is a missing decoration; refusing the send
       * would lose the words the person actually typed.
       *
       * Distinct from `threadRootId`, which moves the whole message into a
       * SEPARATE conversation. Sending both is a contradiction — a thread reply
       * already names its own parent — and preparation ignores this one there.
       */
      replyToId: runtimeIdSchema.optional(),
      attachmentHandles: startRunAttachmentHandlesSchema.optional(),
      /**
       * M13b (D-06): the user has been shown the credential warning for THIS
       * message and chose to send it anyway.
       *
       * A credential typed into a chat lands verbatim in nine durable columns
       * and none of them can be masked at rest — the crash-recovery contract
       * fences every model attempt on a canonical hash of `messages`, so masking
       * either kills a resume or makes the resumed run answer a different
       * question. Admission is therefore the last point where those writes can
       * be PREVENTED rather than corrupted, and this flag is the only way past
       * it. Defaults to false, so a caller that has not shown the warning
       * cannot accidentally suppress it; an omitting (pre-M13b) caller behaves
       * exactly as a first attempt.
       *
       * Setting it does not make the message safe. It records that the user was
       * told and proceeded: a speed bump with a receipt, not a wall.
       */
      acknowledgeSensitiveContent: z.boolean().default(false),
      /**
       * B3 (additive; absent = today): the folder scope THIS run works under.
       * Omitted means `inherit` — the agent's own grants, unchanged — so no
       * existing caller changes behaviour by not sending it. See
       * {@link runFolderScopeSchema} for why a subset can only narrow.
       */
      folderScope: runFolderScopeSchema.optional(),
      /** Present, including [], is authoritative over slash mentions in the text. */
      skillIds: startRunSkillIdsSchema.optional(),
      /**
       * B3 (additive; absent = today): the approval posture THIS run is gated
       * under (agent-desk plan §1 invariant 5 — approval posture is per chat).
       *
       * It is a RUN-SCOPED override, never a write: the agent's stored posture
       * is untouched, a concurrent run of the same agent keeps that posture, and
       * the next run without the field is gated by it again. Per-tool policy and
       * the hardline blocklist still win — a posture cannot unlock either.
       */
      approvalPosture: approvalPostureSchema.optional(),
    })
    .strict(),
  RUNTIME_LIMITS.requestBytes,
  'Start-run request'
);
export type StartRunRequest = z.infer<typeof startRunRequestSchema>;
