import { z } from 'zod';
import {
  boundedTextSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  utf8ByteLength,
} from '../runtime/limits.js';
import { capabilityGrantsSchema } from './agent-key.js';
import { channelPlatformSchema } from './channel.js';
import { isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';

/**
 * One durable transcript message on the wire, and the versioned envelope its
 * body is carried in (transcript RFC §1, §3, §4, §5 — C-1..C-15).
 *
 * The transcript is the app's spine: one conversation per agent (or room, or
 * thread, or A2A pair) that outlives every task, every run and the agent itself.
 * What lives HERE rather than in `@worksmith/db` is everything four independent
 * writers — the composer, the turn loop, the automation drain and A2A delivery —
 * must spell identically: the conversation-id derivation, the append-key
 * vocabulary, the body envelope and its size bound. A writer that composes its
 * own key or its own conversation id is a writer that duplicates messages, which
 * is the failure the natural key exists to make impossible.
 */

/** `conversation_kind` — "one transcript per agent" is a kind, not the only kind (C-3). */
export const transcriptConversationKindSchema = z.enum(['agent', 'group', 'thread', 'a2a']);
export type TranscriptConversationKind = z.infer<typeof transcriptConversationKindSchema>;

/** What a row IS: a chat line, a work-unit receipt, or a system event (C-1). */
export const transcriptMessageKindSchema = z.enum(['chat', 'work_unit', 'system_event']);
export type TranscriptMessageKind = z.infer<typeof transcriptMessageKindSchema>;

/** WHO spoke, as a class. Always accompanied by an `authorId` (C-8). */
export const transcriptAuthorKindSchema = z.enum(['user', 'agent', 'routine', 'a2a', 'system']);
export type TranscriptAuthorKind = z.infer<typeof transcriptAuthorKindSchema>;

/**
 * The CLOSED `system:*` vocabulary (C-10). An open system-author space becomes a
 * junk drawer that the export and the model context must both interpret; day and
 * session dividers are derived from the window rendered, never stored as rows.
 */
export const TRANSCRIPT_WORK_UNIT_AUTHOR_ID = 'system:work-unit';
export const TRANSCRIPT_SYSTEM_AUTHOR_IDS = [
  'system:migration',
  TRANSCRIPT_WORK_UNIT_AUTHOR_ID,
  'system:compaction',
  'system:crash-repair',
  'system:capability-epoch',
] as const;
export const transcriptSystemAuthorIdSchema = z.enum(TRANSCRIPT_SYSTEM_AUTHOR_IDS);
export type TranscriptSystemAuthorId = z.infer<typeof transcriptSystemAuthorIdSchema>;

/** There is no users table, so the single local person has one durable id (C-8). */
export const TRANSCRIPT_LOCAL_USER_AUTHOR_ID = 'local-user';

/** The prefix per conversation kind. `conversation_id` carries no foreign key (C-3). */
export const TRANSCRIPT_CONVERSATION_PREFIXES = {
  agent: 'conv-agent-',
  group: 'conv-group-',
  thread: 'conv-thread-',
  a2a: 'conv-a2a-',
} as const satisfies Readonly<Record<TranscriptConversationKind, string>>;

/**
 * The transcript's conversation id, derived (C-3) — never the runtime's.
 *
 * Admission mints `stableId('conversation', request.taskId)` per TASK (C-4);
 * copying that id gives every chat its own "forever transcript", which is the
 * thing W1 exists to end. `ownerId` is the agent, the room, the thread root, or
 * the A2A **pair** — never the direction.
 */
export function transcriptConversationId(
  kind: TranscriptConversationKind,
  ownerId: string
): string {
  if (ownerId.length === 0) throw new RangeError('A conversation owner id must not be empty');
  return `${TRANSCRIPT_CONVERSATION_PREFIXES[kind]}${ownerId}`;
}

/** Per-message bounds. One number governs the body: the runtime's own text cap (C-12). */
export const TRANSCRIPT_LIMITS = {
  /** 64 KiB — `RUNTIME_LIMITS.textBytes`, 2x the legacy assistant cap (C-12). */
  bodyBytes: RUNTIME_LIMITS.textBytes,
  partsPerMessage: RUNTIME_LIMITS.jsonArrayItems,
  /** The bound `message_timeline.idempotency_key` already uses (C-15). */
  appendKeyCharacters: 256,
  /** One "Show earlier" page (C-26). */
  windowPageMessages: 60,
  /** Q3, corrected by C-31: attachments are denormalized beside the message. */
  attachmentsPerMessage: 5,
  attachmentBytes: 25 * 1_024 * 1_024,
  attachmentBytesPerMessage: 50 * 1_024 * 1_024,
} as const;

/** The envelope version readers compare against. A row above it is refused, never guessed (C-11). */
export const TRANSCRIPT_BODY_VERSION = 1;

/** The disclosure part a capped body carries beside its `truncated` field (C-12). */
export const TRANSCRIPT_TRUNCATION_PART_TYPE = 'truncation';

export const transcriptTruncationSchema = z
  .object({
    droppedBytes: nonnegativeSafeIntegerSchema,
    reason: z.enum(['body_cap']),
  })
  .strict();
export type TranscriptTruncation = z.infer<typeof transcriptTruncationSchema>;

/**
 * What redaction leaves behind (C-14). The retained size and hash are what let a
 * user verify a redacted message against their own export; the row, its id and
 * its ordinal survive so every reply, thread root and compaction range that
 * referenced it keeps resolving.
 */
export const transcriptRedactionSchema = z
  .object({
    at: isoTimestampSchema,
    by: z.enum(['user']),
    bytes: nonnegativeSafeIntegerSchema,
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();
export type TranscriptRedaction = z.infer<typeof transcriptRedactionSchema>;

/**
 * The capability epoch stamped on assistant messages (C-38), carried with its
 * algorithm version so a later change to the epoch's input set is one announced
 * rebuild rather than a silent cache bust of every transcript. Open by design:
 * W1b adds fields here without a migration, under C-13's preservation rule.
 */
export const transcriptProvenanceSchema = z
  .object({
    epoch: z.string().min(1).max(RUNTIME_LIMITS.idCharacters).optional(),
    epochAlgo: nonnegativeSafeIntegerSchema.optional(),
  })
  .passthrough();
export type TranscriptProvenance = z.infer<typeof transcriptProvenanceSchema>;

/**
 * One body part, typed only by its `type` (C-13).
 *
 * Unknown parts are DATA, not errors: W3 adds attachment, choice-card and
 * connector-card parts, and a W1-era reader that dropped them on a
 * read-modify-write would turn a forward-compatible store into a lossy one. Only
 * a message's owning writer replaces a whole envelope; every other consumer
 * treats the body as opaque and re-emits what it did not recognise, in order.
 */
export const transcriptPartSchema = z
  .object({ type: z.string().min(1).max(RUNTIME_LIMITS.jsonKeyCharacters) })
  .passthrough();
export type TranscriptPart = z.infer<typeof transcriptPartSchema>;

/**
 * The card vocabulary's own caps, exported so the `ask_user` tool (agent-core)
 * validates against the SAME numbers this schema enforces. A tool that admitted
 * a longer prompt than the durable schema would not fail loudly — the card
 * would be silently dropped at normalization, which is the worst of the three
 * outcomes (refused, rendered, lost).
 */
export const TRANSCRIPT_CHOICE_LIMITS = {
  /** One card string: the prompt, or one option's label. */
  textCharacters: 1_024,
  optionsPerCard: 12,
} as const;

const transcriptCardTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(TRANSCRIPT_CHOICE_LIMITS.textCharacters);
const transcriptChoiceOptionSchema = z.union([
  transcriptCardTextSchema,
  z.object({ label: transcriptCardTextSchema }).strict(),
]);

export const transcriptChoicePartSchema = z
  .object({
    type: z.enum(['choice', 'question']),
    prompt: transcriptCardTextSchema,
    options: z
      .array(transcriptChoiceOptionSchema)
      .min(1)
      .max(TRANSCRIPT_CHOICE_LIMITS.optionsPerCard),
    allowFreeText: z.boolean().default(true),
  })
  .strict();
export type TranscriptChoicePart = z.infer<typeof transcriptChoicePartSchema>;

export const transcriptConnectorCardPartSchema = z
  .object({
    type: z.literal('connector-card'),
    toolkitSlug: z.string().trim().min(1).max(128),
    name: transcriptCardTextSchema,
    description: transcriptCardTextSchema.optional(),
    status: z.enum(['connect', 'authorize', 'connected', 'review-access']).default('connect'),
    /** Present on trusted bot-access cards; absent on legacy navigation cards. */
    agentId: runtimeIdSchema.optional(),
    connectionId: runtimeIdSchema.optional(),
    access: z.enum(['not-connected', 'not-granted', 'granted']).optional(),
    accountLabel: transcriptCardTextSchema.optional(),
    capabilities: capabilityGrantsSchema.optional(),
    workspaceCapabilities: capabilityGrantsSchema.optional(),
    readOnlyMode: z.boolean().optional(),
    grantSource: z.enum(['bot', 'workspace']).optional(),
  })
  .strict();
export type TranscriptConnectorCardPart = z.infer<typeof transcriptConnectorCardPartSchema>;

export const transcriptInteractivePartSchema = z.union([
  transcriptChoicePartSchema,
  transcriptConnectorCardPartSchema,
]);
export type TranscriptInteractivePart = z.infer<typeof transcriptInteractivePartSchema>;

/**
 * The `ask_user` tool's identity, spelled ONCE so the tool (agent-core), the
 * normalization below and every registration site agree. The UI part type is
 * derived exactly the way the AI SDK derives it from a static tool's name
 * (`tool-${name}`); a second hand-spelled copy is how the producer and the
 * promotion seam drift apart and the card silently stops landing.
 */
export const ASK_USER_TOOL_NAME = 'ask_user';
export const ASK_USER_TOOL_UI_PART_TYPE = `tool-${ASK_USER_TOOL_NAME}` as const;

/** Bounded card output fits a durable message; live reads can list all accounts. */
export const APP_CONNECTION_CARDS_PER_SUGGESTION = 12;
export const SUGGEST_APP_CONNECTION_TOOL_NAME = 'suggest_app_connection';
export const SUGGEST_APP_CONNECTION_TOOL_UI_PART_TYPE =
  `tool-${SUGGEST_APP_CONNECTION_TOOL_NAME}` as const;

/**
 * The only AI-SDK UI parts the transcript projection may promote to cards:
 * the closed `data-*` vocabulary, plus settled question and connection-card
 * tool outputs. The input wrappers are deliberately
 * strict and the durable schemas strip no fields: unknown tool/provider values
 * are omitted rather than persisted.
 */
export function transcriptInteractivePartFromUiPart(
  input: unknown
): TranscriptInteractivePart | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const record = input as {
    readonly type?: unknown;
    readonly data?: unknown;
    readonly state?: unknown;
    readonly output?: unknown;
  };
  // The ask_user tool's OUTPUT part. Promoted only once the call settled with a
  // result (`output-available`): a call that was denied at the gate or errored
  // put nothing in front of the user, so promoting its input would durably
  // record a question nobody was asked. The card fields ride under `output.card`
  // rather than at the output's top level so the model-facing result fields
  // (`ok`, `note`) can never leak into the strict durable schema's parse.
  if (record.type === ASK_USER_TOOL_UI_PART_TYPE) {
    if (record.state !== 'output-available') return null;
    const output = record.output;
    if (output === null || typeof output !== 'object' || Array.isArray(output)) return null;
    const card = (output as { readonly card?: unknown }).card;
    if (card === null || typeof card !== 'object' || Array.isArray(card)) return null;
    // `question`, not `choice`: the tool asks and ends the turn, which is what
    // lets run-notifications classify the finished run as a question to answer.
    const parsed = transcriptChoicePartSchema.safeParse({ ...(card as object), type: 'question' });
    return parsed.success ? parsed.data : null;
  }
  if (record.data === null || typeof record.data !== 'object' || Array.isArray(record.data)) {
    return null;
  }
  if (record.type === 'data-choice' || record.type === 'data-question') {
    const parsed = transcriptChoicePartSchema.safeParse({
      ...(record.data as object),
      type: record.type === 'data-choice' ? 'choice' : 'question',
    });
    return parsed.success ? parsed.data : null;
  }
  if (record.type === 'data-connector-card') {
    const parsed = transcriptConnectorCardPartSchema.safeParse({
      ...(record.data as object),
      type: 'connector-card',
    });
    return parsed.success ? parsed.data : null;
  }
  return null;
}

export function transcriptInteractivePartsFromUiParts(
  parts: readonly unknown[]
): readonly TranscriptInteractivePart[] {
  return parts.flatMap((part) => {
    if (
      part !== null &&
      typeof part === 'object' &&
      'type' in part &&
      part.type === SUGGEST_APP_CONNECTION_TOOL_UI_PART_TYPE
    ) {
      const result = part as { state?: unknown; output?: { cards?: unknown } };
      if (result.state !== 'output-available') return [];
      const cards = z
        .array(transcriptConnectorCardPartSchema)
        .max(APP_CONNECTION_CARDS_PER_SUGGESTION)
        .safeParse(result.output?.cards);
      return cards.success ? cards.data : [];
    }
    const normalized = transcriptInteractivePartFromUiPart(part);
    return normalized === null ? [] : [normalized];
  });
}

/**
 * The versioned body envelope (C-11). `passthrough` for the same reason parts
 * are preserved: a reader that silently drops a key it does not know is how a
 * downgrade destroys content.
 */
export const transcriptBodySchema = z
  .object({
    v: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    parts: z.array(transcriptPartSchema).max(TRANSCRIPT_LIMITS.partsPerMessage),
    text: boundedTextSchema(TRANSCRIPT_LIMITS.bodyBytes).optional(),
    truncated: transcriptTruncationSchema.optional(),
    provenance: transcriptProvenanceSchema.optional(),
    redacted: transcriptRedactionSchema.optional(),
    /** C-9: in an A2A conversation the author is the SENDER; this names the recipient. */
    a2a: z.object({ to_agent_id: runtimeIdSchema }).passthrough().optional(),
  })
  .passthrough();
export type TranscriptBody = z.infer<typeof transcriptBodySchema>;

/**
 * The envelope a writer COMPOSES, before the cap is applied — same shape, with
 * the text bound lifted.
 *
 * The distinction is the whole point of C-12: content arrives over-cap (a long
 * answer, a clamped legacy snapshot) and the boundary's job is to cut it down
 * and say so, not to reject the message. A draft is an in-process value; only a
 * `TranscriptBody` — the output of {@link capTranscriptBody} — is ever stored or
 * put on the wire.
 */
export const transcriptBodyDraftSchema = transcriptBodySchema.extend({
  text: boundedTextSchema(Number.MAX_SAFE_INTEGER).optional(),
});
export type TranscriptBodyDraft = z.infer<typeof transcriptBodyDraftSchema>;

const serializedBodyBytes = (body: TranscriptBodyDraft): number => {
  const encoded = JSON.stringify(body);
  return encoded === undefined ? Number.POSITIVE_INFINITY : utf8ByteLength(encoded);
};

const withTruncationDisclosed = (
  body: TranscriptBodyDraft,
  keptText: string,
  droppedBytes: number
): TranscriptBodyDraft => {
  const truncated = { droppedBytes, reason: 'body_cap' } as const;
  const parts = [
    ...body.parts.filter((part) => part.type !== TRANSCRIPT_TRUNCATION_PART_TYPE),
    { type: TRANSCRIPT_TRUNCATION_PART_TYPE, ...truncated },
  ];
  const disclosed = { ...body, parts, truncated };
  if (keptText.length > 0) return { ...disclosed, text: keptText };
  const { text: _omitted, ...withoutText } = disclosed;
  return withoutText;
};

/**
 * The 64 KiB bound, applied with the truncation DISCLOSED (C-12).
 *
 * Over-cap content is cut head-ward — the tail of a message is what was said
 * last — and the loss is recorded twice: as `truncated` for a reader that only
 * looks at the envelope, and as a part for a renderer that walks them. The
 * authoritative bytes stay in `runtime_stream_events` either way.
 *
 * A body whose non-text remainder alone exceeds the cap throws rather than
 * silently dropping parts: parts are the writer's own structured content, and a
 * writer that produced 64 KiB of them has a bug this must not hide.
 */
export function capTranscriptBody(body: TranscriptBodyDraft): TranscriptBody {
  if (serializedBodyBytes(body) <= TRANSCRIPT_LIMITS.bodyBytes) {
    return transcriptBodySchema.parse(body);
  }
  const characters = [...(body.text ?? '')];
  const totalTextBytes = utf8ByteLength(body.text ?? '');
  const dropped = (kept: number): number =>
    totalTextBytes - utf8ByteLength(characters.slice(characters.length - kept).join(''));
  const candidate = (kept: number): TranscriptBodyDraft =>
    withTruncationDisclosed(
      body,
      characters.slice(characters.length - kept).join(''),
      dropped(kept)
    );
  if (serializedBodyBytes(candidate(0)) > TRANSCRIPT_LIMITS.bodyBytes) {
    throw new RangeError(
      `A transcript body without text still exceeds ${TRANSCRIPT_LIMITS.bodyBytes} bytes`
    );
  }
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (serializedBodyBytes(candidate(middle)) <= TRANSCRIPT_LIMITS.bodyBytes) low = middle;
    else high = middle - 1;
  }
  return transcriptBodySchema.parse(candidate(low));
}

/** The envelope redaction leaves in place of a body (C-14). */
export function redactedTranscriptBody(input: {
  readonly at: string;
  readonly bytes: number;
  readonly sha256: string;
}): TranscriptBody {
  return transcriptBodySchema.parse({
    v: TRANSCRIPT_BODY_VERSION,
    parts: [],
    redacted: { at: input.at, by: 'user', bytes: input.bytes, sha256: input.sha256 },
  });
}

export type TranscriptBodyRead =
  | { readonly status: 'ok'; readonly body: TranscriptBody }
  | { readonly status: 'unsupported_version'; readonly version: number }
  | { readonly status: 'unreadable' };

/**
 * Read a stored body, failing CLOSED on a newer version (C-11).
 *
 * The version is read before the document is parsed, because one integer at a
 * fixed path is the only signal a reader can find without first understanding
 * the document. A row above this build's version is never parsed best-effort and
 * never rewritten — it renders as "written by a newer version of Worksmith" and
 * is excluded from `loadHistory`. This is the row-level twin of the store's
 * `user_version` guard.
 */
export function readTranscriptBody(bodyJson: string): TranscriptBodyRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyJson);
  } catch {
    return { status: 'unreadable' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'unreadable' };
  }
  const version = (parsed as { readonly v?: unknown }).v;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { status: 'unreadable' };
  }
  if (version > TRANSCRIPT_BODY_VERSION) return { status: 'unsupported_version', version };
  const result = transcriptBodySchema.safeParse(parsed);
  return result.success ? { status: 'ok', body: result.data } : { status: 'unreadable' };
}

/** The FTS projection of a body: what a person typed or an agent said (C-27). */
export function transcriptSearchText(body: TranscriptBody): string {
  return body.redacted === undefined ? (body.text ?? '') : '';
}

/**
 * The user-requested model-context boundary (C-10, D-40b), spelled ONCE.
 *
 * Three consumers have to agree on this row byte for byte: the utility that
 * writes it, the store that reads it as `loadHistory`'s lower bound, and the
 * renderer that draws the boundary in the transcript. Each carrying its own
 * copy of "author `system:compaction`, exactly one `{context-reset, user}`
 * part" is three chances to disagree about where a conversation restarted —
 * and a reader that recognised a marker the writer did not emit (or missed one
 * it did) would put a different history in front of the model than the one on
 * screen.
 */
export const TRANSCRIPT_COMPACTION_AUTHOR_ID = 'system:compaction';
export const TRANSCRIPT_CONTEXT_RESET_PART_TYPE = 'context-reset';

/** The body a context reset is written with. The utility owns it; nobody else composes one. */
export function transcriptContextResetParts(): readonly TranscriptPart[] {
  return [{ type: TRANSCRIPT_CONTEXT_RESET_PART_TYPE, requestedBy: 'user' }];
}

/**
 * Whether a body's parts are EXACTLY one user-requested context reset.
 *
 * Strict on purpose: an extra key, an extra part or another `requestedBy` is a
 * row this vocabulary did not write, and treating it as a boundary would let a
 * future part type silently truncate a model's history.
 */
export function isTranscriptContextResetParts(parts: readonly TranscriptPart[]): boolean {
  if (parts.length !== 1) return false;
  const [part] = parts;
  return (
    part !== undefined &&
    Object.keys(part).length === 2 &&
    part.type === TRANSCRIPT_CONTEXT_RESET_PART_TYPE &&
    (part as { readonly requestedBy?: unknown }).requestedBy === 'user'
  );
}

export const transcriptAppendKeySchema = z
  .string()
  .min(1)
  .max(TRANSCRIPT_LIMITS.appendKeyCharacters);

/**
 * The append-key vocabulary (C-15). Four independent writers target one
 * conversation; without a NATURAL key a resumed run appends the same message
 * twice. Spelled once, here, so no writer invents its own dialect.
 */
export const transcriptAppendKey = {
  /** One generated music attachment, idempotent across an approved tool replay. */
  music: (input: { readonly runId: string; readonly toolCallId: string }): string =>
    `music:${input.runId}:${input.toolCallId}`,
  mediaEdit: (input: { readonly runId: string; readonly toolCallId: string }): string =>
    `media-edit:${input.runId}:${input.toolCallId}`,
  /** The runtime's own assistant message, keyed by the run and the UI message. */
  runtimeAssistant: (input: { readonly runId: string; readonly uiMessageId: string }): string =>
    `run:${input.runId}:msg:${input.uiMessageId}`,
  /** One durable managed-model substitution notice per admitted runtime run. */
  modelRemap: (runtimeRunId: string): string => `run:${runtimeRunId}:model-remap`,
  /** One durable own-key override notice per admitted runtime run (D-2 / B14c). */
  providerOverride: (runtimeRunId: string): string => `run:${runtimeRunId}:provider-override`,
  /** A composer send, keyed by the client request that carried it. */
  composer: (clientRequestId: string): string => `client:${clientRequestId}`,
  /** One user-requested model-context reset; replaying the request is a no-op. */
  compaction: (clientRequestId: string): string => `compaction:${clientRequestId}`,
  /** One firing of one automation. */
  routine: (input: { readonly automationId: string; readonly firedAtIso: string }): string =>
    `routine:${input.automationId}:${input.firedAtIso}`,
  /** One durable attention event emitted when an autonomous run stops for intervention. */
  routineAttention: (input: {
    readonly runId: string;
    readonly attention: 'failure' | 'needs-you';
  }): string => `routine-attention:${input.runId}:${input.attention}`,
  /**
   * One deliberate `notify_user` ping from an automation-origin run, posted as
   * a routine's own words.
   *
   * Keyed by the TOOL CALL rather than by the body: a run may say the same
   * sentence twice on purpose, and a resumed call re-executes under the id it
   * already had — so this collapses the replay and keeps the repeat.
   */
  routinePing: (input: { readonly runId: string; readonly toolCallId: string }): string =>
    `routine-ping:${input.runId}:${input.toolCallId}`,
  /**
   * One auto-pause of one routine, keyed by the run it is waiting on — so the
   * scheduler may re-derive the pause on every tick and still say it once.
   */
  routinePaused: (input: { readonly automationId: string; readonly runId: string }): string =>
    `routine-paused:${input.automationId}:${input.runId}`,
  /**
   * One parked run settled because its routine was removed. Keyed by the RUN:
   * a routine may leave several runs parked, and each of them is a task the
   * reader is still being asked about.
   */
  routineRemoved: (input: { readonly automationId: string; readonly runId: string }): string =>
    `routine-removed:${input.automationId}:${input.runId}`,
  /**
   * One applied `configure_self` call (L7-5): the agent changed its own name,
   * description or instructions. Keyed by the CALL, so a replayed call writes
   * the note once and a second, deliberate change writes its own.
   */
  agentConfigured: (input: { readonly runId: string; readonly toolCallId: string }): string =>
    `agent-config:${input.runId}:${input.toolCallId}`,
  /**
   * One set-up card Worksmith drew for an agent (L7-2). Keyed by the agent and
   * the card, so the driver can re-draw it on every start and it lands once.
   */
  onboardingCard: (input: { readonly agentId: string; readonly cardId: string }): string =>
    `onboarding-card:${input.agentId}:${input.cardId}`,
  /**
   * The person's one answer to that card (L7-2). Its existence is what makes
   * the card answered, so a replayed click lands once.
   */
  onboardingAnswer: (input: { readonly agentId: string; readonly cardId: string }): string =>
    `onboarding-answer:${input.agentId}:${input.cardId}`,
  /** One delivered agent-to-agent message. */
  a2a: (threadMessageId: string): string => `a2a:${threadMessageId}`,
  /**
   * One repaired tool call of one run (§3.2-7, C-10).
   *
   * Keyed by the CALL, not by the repair: crash repair is idempotent by
   * construction — a second resume re-classifies the same open calls — so the
   * key has to make the second write a no-op rather than a second notice.
   */
  crashRepair: (input: { readonly runId: string; readonly toolCallId: string }): string =>
    `repair:${input.runId}:${input.toolCallId}`,
  /** One member's share of one room fan-out batch (C-23). */
  groupFanOut: (input: {
    readonly groupId: string;
    readonly batchKey: string;
    readonly memberAgentId: string;
  }): string => `group:${input.groupId}:${input.batchKey}:${input.memberAgentId}`,
  /** One legacy turn's user or assistant half (C-20). Versioned, so a v2 re-runs clean. */
  backfill: (input: {
    readonly taskId: string;
    readonly runId: string;
    readonly slot: 'user' | 'assistant';
  }): string => `backfill:v1:${input.taskId}:${input.runId}:${input.slot}`,
} as const;

/** One durable kind vocabulary shared by the wire, trusted staging and SQLite. */
export const transcriptAttachmentKindSchema = z.enum(['image', 'pdf', 'text', 'audio', 'video']);
export type TranscriptAttachmentKind = z.infer<typeof transcriptAttachmentKindSchema>;

/**
 * An attachment as the transcript renders it (C-31). `artifactId` carries NO
 * foreign key and `bytes`/`sha256`/`name` are denormalized, so a message renders
 * and verifies even after the artifact it pointed at is gone.
 */
export const transcriptAttachmentSchema = z
  .object({
    artifactId: runtimeIdSchema,
    kind: transcriptAttachmentKindSchema,
    bytes: nonnegativeSafeIntegerSchema.max(TRANSCRIPT_LIMITS.attachmentBytes),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    name: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(255).nullable(),
    createdAt: isoTimestampSchema,
  })
  .strict();
export type TranscriptAttachment = z.infer<typeof transcriptAttachmentSchema>;

/** A durable reaction as readers receive it. Public W3 writes are human-only. */
export const transcriptReactionSchema = z
  .object({
    actorKind: z.enum(['user', 'agent']),
    actorId: runtimeIdSchema,
    emoji: z.string().min(1).max(32),
    createdAt: isoTimestampSchema,
  })
  .strict();
export type TranscriptReaction = z.infer<typeof transcriptReactionSchema>;

/**
 * Where a message crossed a phone channel: the platform it arrived from (a
 * user's message relayed in from WhatsApp or Telegram) or the one its reply
 * was sent to. Absent for everything typed and answered here. Derived from the
 * run the message belongs to — see `run_channel_provenance` — so the chat can
 * mark the message without the write path minting a second id for it.
 */
export const transcriptChannelProvenanceSchema = z
  .object({
    platform: channelPlatformSchema,
    direction: z.enum(['inbound', 'outbound']),
  })
  .strict();
export type TranscriptChannelProvenance = z.infer<typeof transcriptChannelProvenanceSchema>;

/**
 * Everything a message is EXCEPT its body, so the durable record and the read
 * view below cannot drift apart: they differ in exactly one field, and one
 * refinement governs both.
 */
const transcriptMessageIdentity = {
  id: runtimeIdSchema,
  conversationKind: transcriptConversationKindSchema,
  conversationId: runtimeIdSchema,
  ordinal: nonnegativeSafeIntegerSchema,
  kind: transcriptMessageKindSchema,
  authorKind: transcriptAuthorKindSchema,
  authorId: runtimeIdSchema,
  appendKey: transcriptAppendKeySchema,
  runId: runtimeIdSchema.nullable(),
  taskId: runtimeIdSchema.nullable(),
  replyToId: runtimeIdSchema.nullable(),
  threadRootId: runtimeIdSchema.nullable(),
  supersedesId: runtimeIdSchema.nullable(),
  supersededById: runtimeIdSchema.nullable(),
  createdAt: isoTimestampSchema,
  attachments: z.array(transcriptAttachmentSchema).max(TRANSCRIPT_LIMITS.attachmentsPerMessage),
  channel: transcriptChannelProvenanceSchema.optional(),
} as const;

const refineMessageScope = (
  message: {
    readonly conversationKind: TranscriptConversationKind;
    readonly conversationId: string;
    readonly authorKind: TranscriptAuthorKind;
    readonly authorId: string;
  },
  context: z.RefinementCtx
): void => {
  const prefix = TRANSCRIPT_CONVERSATION_PREFIXES[message.conversationKind];
  if (
    !message.conversationId.startsWith(prefix) ||
    message.conversationId.length === prefix.length
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['conversationId'],
      message: `A ${message.conversationKind} conversation id must start with "${prefix}"`,
    });
  }
  const isSystemAuthorId = (TRANSCRIPT_SYSTEM_AUTHOR_IDS as readonly string[]).includes(
    message.authorId
  );
  if ((message.authorKind === 'system') !== isSystemAuthorId) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['authorId'],
      message: 'Only a system message may carry a system author id, and it must carry one',
    });
  }
};

/** One message with a body that has already been read successfully. */
export const transcriptMessageSchema = z
  .object({ ...transcriptMessageIdentity, body: transcriptBodySchema })
  .strict()
  .superRefine(refineMessageScope);
export type TranscriptMessage = z.infer<typeof transcriptMessageSchema>;

/** {@link TranscriptBodyRead} on the wire — the three answers a read can give. */
export const transcriptBodyReadSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), body: transcriptBodySchema }).strict(),
  z
    .object({
      status: z.literal('unsupported_version'),
      version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
  z.object({ status: z.literal('unreadable') }).strict(),
]);

/**
 * One message as a READER receives it (C-11).
 *
 * The body is a read RESULT rather than an envelope, because "written by a newer
 * version of Worksmith" is a legitimate answer a surface has to render — and a
 * read model that could only carry a parsed envelope would force every caller
 * back into best-effort parsing, which is the thing C-11 forbids.
 */
export const transcriptMessageViewSchema = z
  .object({
    ...transcriptMessageIdentity,
    body: transcriptBodyReadSchema,
    reactions: z.array(transcriptReactionSchema).max(1_000).optional(),
  })
  .strict()
  .superRefine(refineMessageScope);
export type TranscriptMessageView = z.infer<typeof transcriptMessageViewSchema>;

/** Bounded FTS result. Snippets are plain text; the renderer supplies highlighting. */
export const transcriptSearchHitSchema = z
  .object({
    messageId: runtimeIdSchema,
    conversationKind: transcriptConversationKindSchema,
    conversationId: runtimeIdSchema,
    ordinal: nonnegativeSafeIntegerSchema,
    authorKind: transcriptAuthorKindSchema,
    authorId: runtimeIdSchema,
    text: boundedTextSchema(512),
    taskId: runtimeIdSchema.nullable(),
    createdAt: isoTimestampSchema,
  })
  .strict();
export type TranscriptSearchHit = z.infer<typeof transcriptSearchHitSchema>;

export const agentTranscriptStateSchema = z
  .object({
    agentId: runtimeIdSchema,
    lastReadMessageId: runtimeIdSchema.nullable(),
    lastReadOrdinal: nonnegativeSafeIntegerSchema.nullable(),
    newestOrdinal: nonnegativeSafeIntegerSchema.nullable(),
    unreadCount: nonnegativeSafeIntegerSchema,
    pinned: z.boolean(),
    hidden: z.boolean(),
    updatedAt: isoTimestampSchema.nullable(),
  })
  .strict();
export type AgentTranscriptState = z.infer<typeof agentTranscriptStateSchema>;

export const transcriptThreadSummarySchema = z
  .object({
    root: transcriptMessageViewSchema,
    replyCount: nonnegativeSafeIntegerSchema,
    lastReplyAt: isoTimestampSchema,
    lastReplyOrdinal: nonnegativeSafeIntegerSchema,
  })
  .strict();
export type TranscriptThreadSummary = z.infer<typeof transcriptThreadSummarySchema>;
