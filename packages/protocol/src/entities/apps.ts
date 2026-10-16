import { z } from 'zod';
import {
  type CapabilityAction,
  type CapabilityGrants,
  capabilityGrantsSchema,
} from './agent-key.js';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';
import { connectionStatusSchema, vendorAccountIdSchema } from './connection.js';
import { workspaceAppPolicySchema } from './workspace-app-policy.js';

/**
 * The Apps chip contracts (D-A4/D-A9/D-A10): Composio toolkits granted per
 * agent, with policy attached to each TOOL rather than to the app.
 *
 * Two things are deliberately NOT here. There is no per-toolkit tool surface
 * for the model — the agent still sees the two-tool capability façade
 * (`search_capabilities` + `execute_capability`), and this catalog is what the
 * PERSON reads. And there is no new grants table on the wire: bucket policy
 * lives on the existing `agent_keys` row (read/write/send/delete ×
 * allow|ask|block) and only the per-tool OVERRIDE is new.
 */

/**
 * The four labels a tool carries, one per capability class on the agent's key:
 * `read` → read, `write_edit` → write, `send` → send, `destructive` → delete.
 *
 * `send` is its own label rather than a member of `destructive` (F-R15-7). The
 * two used to share a bucket that took the STRICTER of send and delete, so a
 * person who set send to "ask" and delete to "block" — the ordinary careful
 * grant — had an agent that could never send: every send tool computed `deny`
 * and no card was ever raised. A label that maps to exactly one class cannot
 * misreport the grant it inherits. The Apps matrix may still DISPLAY send and
 * delete under one heading; that grouping is the renderer's and never feeds the
 * gate.
 */
export const appToolLabelSchema = z.enum(['read', 'write_edit', 'send', 'destructive']);
export type AppToolLabel = z.infer<typeof appToolLabelSchema>;

/** Which class of the agent's key each label inherits — one each, no merging. */
export const APP_TOOL_LABEL_CLASS: Readonly<Record<AppToolLabel, keyof CapabilityGrants>> = {
  read: 'read',
  write_edit: 'write',
  send: 'send',
  destructive: 'delete',
};

/**
 * What a call to a tool of a CONNECTED app the agent holds no key for does: it
 * asks. The person is put the ordinary card (Allow once · Always allow · Deny),
 * exactly as for a folder the agent has no grant on, and their answer is the
 * decision. Never `allow` — a missing key is not a grant — and not `deny`
 * (F-R15-5): a silent refusal settled as "You didn’t approve this" about a
 * question nobody was asked.
 */
export const NO_KEY_TOOL_MODE: AppToolPolicyMode = 'ask';

/** The capability-class vocabulary in the matrix's words (`block` is `deny`). */
export const CAPABILITY_ACTION_MODE: Readonly<Record<CapabilityAction, AppToolPolicyMode>> = {
  allow: 'allow',
  ask: 'ask',
  block: 'deny',
};

/**
 * THE POLICY COLLAPSE for one tool (D-A10): what its label inherits from the
 * agent's key on a connection. ONE function, in the protocol, because three
 * things read it — the ruleset compiler's input (`listAgentToolDecisions`), the
 * Apps matrix the store answers, and the renderer's card tallies and group
 * pills — and a second copy is how the screen and the gate came to disagree
 * (review of #302: the renderer still said no key → Never and destructive =
 * stricter of send/delete after the store had moved on).
 *
 * Read-only mode pins every non-read label to `deny`. A missing key asks for
 * everything; see {@link NO_KEY_TOOL_MODE}.
 */
export function appToolBucketModeFor(
  label: AppToolLabel,
  capabilities: CapabilityGrants | null,
  readOnlyMode: boolean
): AppToolPolicyMode {
  if (capabilities === null) return NO_KEY_TOOL_MODE;
  if (label === 'read') return CAPABILITY_ACTION_MODE[capabilities.read];
  if (readOnlyMode) return 'deny';
  return CAPABILITY_ACTION_MODE[capabilities[APP_TOOL_LABEL_CLASS[label]]];
}

/**
 * Where a tool's label came from, carried so the UI can be honest about a
 * guess. `classifier` is the ported static risk table, `heuristic` the verb
 * fallback for a tool the table does not name, `llm` the (later) dual-consensus
 * labeler, and `manual` a human correction — which no automatic sync overwrites.
 */
export const appToolLabelSourceSchema = z.enum(['classifier', 'heuristic', 'llm', 'manual']);
export type AppToolLabelSource = z.infer<typeof appToolLabelSourceSchema>;

/**
 * A per-tool policy decision. `deny` rather than `block` because this is the
 * user-facing vocabulary of the matrix; the ruleset compiler reads it as the
 * same verdict the capability classes spell `block`.
 */
export const appToolPolicyModeSchema = z.enum(['allow', 'ask', 'deny']);
export type AppToolPolicyMode = z.infer<typeof appToolPolicyModeSchema>;

/**
 * The shelf an app sits on in the Apps surfaces, from a FIXED set rather than
 * the vendor's own category string.
 *
 * Composio spells one shelf several ways — Notion is "notes", Google Docs is
 * "documents", Confluence is "team collaboration", Airtable is "productivity" —
 * so a filter strip built from whatever a sync happened to send would grow a
 * near-duplicate tab per app. Twelve shelves, in the order a person scans them:
 * the things they do with other people first, the specialist tools last.
 *
 * The order of the members IS the order of the strip (`appCategorySchema.options`),
 * so there is no second list to keep in step with this one.
 */
export const appCategorySchema = z.enum([
  'email',
  'calendar',
  'files',
  'chat',
  'project',
  'crm',
  'finance',
  'support',
  'marketing',
  'developer',
  'design',
  'data',
]);
export type AppCategory = z.infer<typeof appCategorySchema>;

const APP_CATEGORY_LABELS: Readonly<Record<AppCategory, string>> = {
  email: 'Email',
  calendar: 'Calendar',
  files: 'Files & docs',
  chat: 'Chat',
  project: 'Project management',
  crm: 'CRM & sales',
  finance: 'Finance',
  support: 'Support',
  marketing: 'Marketing',
  developer: 'Developer',
  design: 'Design',
  data: 'Data',
};

/** The words a surface prints for a category. Sentence case, never a token. */
export function appCategoryLabel(category: AppCategory): string {
  return APP_CATEGORY_LABELS[category];
}

export const APP_LIMITS = {
  toolkits: 500,
  tools: 2_000,
  connections: 500,
  slugCharacters: 128,
  nameCharacters: 200,
  descriptionCharacters: 1_000,
} as const;

const appSlugSchema = z
  .string()
  .min(1)
  .max(APP_LIMITS.slugCharacters)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/u,
    'Toolkit and tool slugs contain only alphanumerics, dot, underscore and dash'
  );

/**
 * One app whose connected tools are available to an agent.
 *
 * `starterTools` is the complete allowlist for the agent-facing capability
 * index. The wider app catalogue remains a person-facing browse/connect
 * directory; connecting a catalogue-only app does not silently expose every
 * tool the vendor happens to publish.
 */
export const starterAppRegistryEntrySchema = z
  .object({
    appId: appSlugSchema,
    toolkit: appSlugSchema,
    displayName: z.string().min(1).max(APP_LIMITS.nameCharacters),
    icon: appSlugSchema,
    starterTools: z.array(appSlugSchema).min(1).max(APP_LIMITS.tools),
  })
  .strict();
type ParsedStarterAppRegistryEntry = z.infer<typeof starterAppRegistryEntrySchema>;
export type StarterAppRegistryEntry = Readonly<
  Omit<ParsedStarterAppRegistryEntry, 'starterTools'> & {
    readonly starterTools: readonly string[];
  }
>;

export const starterAppRegistrySchema = z.array(starterAppRegistryEntrySchema);

/** The single static starter registry shared by catalogue and capability code. */
export const STARTER_APP_REGISTRY: readonly StarterAppRegistryEntry[] = Object.freeze(
  starterAppRegistrySchema
    .parse([
      {
        appId: 'gmail',
        toolkit: 'gmail',
        displayName: 'Gmail',
        icon: 'gmail',
        starterTools: [
          'GMAIL_FETCH_EMAILS',
          'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',
          'GMAIL_LIST_THREADS',
          'GMAIL_GET_ATTACHMENT',
          'GMAIL_CREATE_EMAIL_DRAFT',
          'GMAIL_ADD_LABEL_TO_EMAIL',
          'GMAIL_SEND_EMAIL',
          'GMAIL_REPLY_TO_THREAD',
          'GMAIL_MOVE_TO_TRASH',
          'GMAIL_DELETE_MESSAGE',
        ],
      },
      {
        appId: 'google-drive',
        toolkit: 'googledrive',
        displayName: 'Google Drive',
        icon: 'drive',
        starterTools: [
          'GOOGLEDRIVE_FIND_FILE',
          'GOOGLEDRIVE_FIND_FOLDER',
          'GOOGLEDRIVE_DOWNLOAD_FILE',
          'GOOGLEDRIVE_CREATE_FILE',
          'GOOGLEDRIVE_UPLOAD_FILE',
          'GOOGLEDRIVE_EDIT_FILE',
          'GOOGLEDRIVE_CREATE_PERMISSION',
          'GOOGLEDRIVE_GOOGLE_DRIVE_DELETE_FOLDER_OR_FILE_ACTION',
        ],
      },
      {
        appId: 'google-calendar',
        toolkit: 'googlecalendar',
        displayName: 'Google Calendar',
        icon: 'calendar',
        starterTools: [
          'GOOGLECALENDAR_FIND_EVENT',
          'GOOGLECALENDAR_EVENTS_LIST',
          'GOOGLECALENDAR_GET_CALENDAR',
          'GOOGLECALENDAR_FIND_FREE_SLOTS',
          'GOOGLECALENDAR_CREATE_EVENT',
          'GOOGLECALENDAR_PATCH_EVENT',
          'GOOGLECALENDAR_QUICK_ADD',
          'GOOGLECALENDAR_DELETE_EVENT',
        ],
      },
      {
        appId: 'slack',
        toolkit: 'slack',
        displayName: 'Slack',
        icon: 'slack',
        starterTools: [
          'SLACK_LIST_ALL_CHANNELS',
          'SLACK_FETCH_CONVERSATION_HISTORY',
          'SLACK_LIST_ALL_USERS',
          'SLACK_SEND_MESSAGE',
          'SLACK_UPDATES_A_SLACK_MESSAGE',
          'SLACK_ADD_REACTION_TO_AN_ITEM',
          'SLACK_CREATE_CHANNEL',
          'SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK',
          'SLACK_DELETES_A_MESSAGE_FROM_A_CHAT',
          'SLACK_ARCHIVE_CONVERSATION',
        ],
      },
    ])
    .map((entry) =>
      Object.freeze({ ...entry, starterTools: Object.freeze([...entry.starterTools]) })
    )
);

/** One cached toolkit (Gmail, Slack, Drive …) as the catalog knows it. */
export const appToolkitSchema = z
  .object({
    slug: appSlugSchema,
    name: z.string().min(1).max(APP_LIMITS.nameCharacters),
    description: z.string().max(APP_LIMITS.descriptionCharacters),
    logoUrl: z.string().max(2_048).nullable(),
    toolCount: nonnegativeSafeIntegerSchema,
    syncedAt: isoTimestampSchema,
    /**
     * The shelf this app sits on, when the catalog knows one.
     *
     * OPTIONAL on the repo's additive convention: a live sync returns the
     * vendor's own category string, which is not one of these, and a required
     * field would force every existing constructor to invent a shelf. Absent
     * means "not filed yet", which a surface shows under no heading rather than
     * under a wrong one.
     */
    category: appCategorySchema.optional(),
    /**
     * True for the handful of apps the marketplace puts first — the ones most
     * people connect. Absent and false mean the same thing.
     */
    featured: z.boolean().optional(),
    /**
     * How many tools the VENDOR offers for this app, which is a different
     * question from `toolCount` above: that one counts what is cached and
     * therefore has a policy row. A catalogue row — the marketplace, a detail
     * header — is describing the app and shows this; a connected card is
     * describing the grid beneath it and shows `toolCount`.
     *
     * Optional, because only a source that knows the vendor's own total can
     * answer it. Absent means "we only know what we hold".
     */
    publishedToolCount: nonnegativeSafeIntegerSchema.optional(),
    /** The connected starter shelf; absent means browse/connect-only. */
    shelf: z.literal('starter').optional(),
  })
  .strict();
export type AppToolkit = z.infer<typeof appToolkitSchema>;

/** One cached tool, carrying the risk label the matrix groups it under. */
export const appToolSchema = z
  .object({
    slug: appSlugSchema,
    toolkitSlug: appSlugSchema,
    name: z.string().min(1).max(APP_LIMITS.nameCharacters),
    description: z.string().max(APP_LIMITS.descriptionCharacters),
    label: appToolLabelSchema,
    labelSource: appToolLabelSourceSchema,
    syncedAt: isoTimestampSchema,
  })
  .strict();
export type AppTool = z.infer<typeof appToolSchema>;

export const appCatalogSchema = z
  .object({
    toolkits: z.array(appToolkitSchema).max(APP_LIMITS.toolkits),
    tools: z.array(appToolSchema).max(APP_LIMITS.tools),
    /**
     * True when no Composio key is configured and the catalog is the offline
     * fixture set. The UI must LABEL this — never render fixtures as real
     * (D-A4).
     */
    offline: z.boolean(),
  })
  .strict();
export type AppCatalog = z.infer<typeof appCatalogSchema>;

/**
 * One workspace-level app connection. This is a projection of the EXISTING
 * `connections` row (the Composio port reuses it rather than adding a grants
 * table), plus the toolkit it belongs to.
 *
 * One row is one VENDOR ACCOUNT, not one toolkit (F8). A workspace may hold a
 * work Gmail and a personal one, so `toolkitSlug` no longer identifies a
 * connection and `vendorAccountId` is what does.
 */
export const appConnectionSchema = z
  .object({
    connectionId: idSchema,
    toolkitSlug: appSlugSchema,
    accountLabel: z.string().min(1).max(APP_LIMITS.nameCharacters),
    /**
     * Which account at the vendor this row is, or `''` when the row predates
     * account identity. Carried on the projection rather than kept main-side so
     * a reader can tell a PINNED connection from an unpinned one — the two
     * behave differently on execute, and a surface that cannot see the
     * difference would have to guess.
     */
    vendorAccountId: vendorAccountIdSchema,
    status: connectionStatusSchema,
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();
export type AppConnection = z.infer<typeof appConnectionSchema>;

/**
 * One row of the per-tool matrix. `effectiveMode` is what would actually happen
 * on a call: the per-tool override when there is one, otherwise the bucket the
 * tool's label maps to. Both are carried so the UI can show an override as an
 * override instead of silently replacing the inherited value.
 */
export const appToolMatrixRowSchema = z
  .object({
    tool: appToolSchema,
    /** The explicit per-tool decision, or null when the tool inherits. */
    policyMode: appToolPolicyModeSchema.nullable(),
    /** What the tool's bucket says on this agent × connection. */
    bucketMode: appToolPolicyModeSchema,
    effectiveMode: appToolPolicyModeSchema,
    workspaceMode: appToolPolicyModeSchema.optional(),
    /**
     * The ARGUMENT-SCOPED exceptions standing beside this tool's own decision
     * (A2, W5): "never email outside the company" is `effectiveMode`, and
     * "except my team" is a row here.
     *
     * On the matrix and not in a second read model because A2's requirement is
     * that the card and the rail stay ONE state: a standing "Always allow"
     * answered on an outbound card writes exactly one of these, so the rail
     * that renders them is showing the same rows the gate compiles. Defaulted
     * to empty, so a caller written before scoping keeps working unchanged.
     */
    scopedPolicies: z
      .array(
        z
          .object({
            /** `<argument>=<pattern>`, e.g. `to=*@acme.com`. */
            argScope: z.string().min(3).max(160),
            mode: appToolPolicyModeSchema,
            effectiveMode: appToolPolicyModeSchema.optional(),
          })
          .strict()
      )
      .max(APP_LIMITS.tools)
      // OPTIONAL rather than defaulted, on the repo's additive convention: a
      // defaulted field is required on the parsed type, so every existing
      // constructor of a matrix row would have to be edited to say "and no
      // exceptions" — churn that teaches nothing. Absent and empty mean the same
      // thing, and a reader that does not know about scoping is unaffected.
      .optional(),
  })
  .strict();
export type AppToolMatrixRow = z.infer<typeof appToolMatrixRowSchema>;

export const appToolMatrixSchema = z
  .object({
    agentId: idSchema,
    connectionId: idSchema,
    toolkitSlug: appSlugSchema,
    /**
     * The agent's bucket grants for this connection, straight off `agent_keys`.
     * Null when the agent has no key for the connection at all — the app is
     * connected to the workspace but not granted to this agent.
     */
    capabilities: capabilityGrantsSchema.nullable(),
    readOnlyMode: z.boolean(),
    workspacePolicy: workspaceAppPolicySchema.optional(),
    rows: z.array(appToolMatrixRowSchema).max(APP_LIMITS.tools),
  })
  .strict();
export type AppToolMatrix = z.infer<typeof appToolMatrixSchema>;

/**
 * Why a connect-arc call could not be completed.
 *
 * Every member is a DIFFERENT next move for the person reading it, which is why
 * they are not flattened into one "could not connect": set a key, wait and
 * re-check, pick a different app, or try again later. `not_implemented` is kept
 * for the arcs no vendor supports rather than removed — an enum member that
 * still describes a reachable state is not dead weight.
 *
 * - `offline`          no Composio key is configured, so nothing can be reached.
 * - `unsupported`      the session cannot manage auth configs or accounts.
 * - `toolkit_unknown`  the vendor does not offer that toolkit.
 * - `not_connected`    the local row for that connection no longer exists.
 * - `authorization_pending` the account exists and has not gone live yet; the
 *                      user has more to do in the browser, and a re-check is
 *                      the whole remedy.
 * - `vendor_error`     the vendor was reached and refused or failed.
 * - `not_implemented`  the arc itself does not exist for this connection kind.
 */
export const appConnectFailureCodeSchema = z.enum([
  'offline',
  'unsupported',
  'toolkit_unknown',
  'not_connected',
  'authorization_pending',
  'vendor_error',
  'not_implemented',
]);
export type AppConnectFailureCode = z.infer<typeof appConnectFailureCodeSchema>;

/**
 * The result of a connect/complete/disconnect attempt. It is an inner envelope
 * INSIDE the ordinary `{ok}` public response: the IPC round trip succeeding and
 * the vendor arc succeeding are two different facts, and collapsing them would
 * force "not implemented yet" to travel as a boundary error the renderer is
 * told to retry.
 */
export const appConnectResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      /** Present once the account is live; null while authorization is pending. */
      connection: appConnectionSchema.nullable(),
      /** The URL the user must visit to authorize, when one is required. */
      authorizationUrl: z.string().min(1).max(2_048).nullable(),
    })
    .strict(),
  z.object({ ok: z.literal(false), code: appConnectFailureCodeSchema }).strict(),
]);
export type AppConnectResult = z.infer<typeof appConnectResultSchema>;

export const setAppToolPolicyRequestSchema = z
  .object({
    agentId: idSchema,
    connectionId: idSchema,
    toolSlug: appSlugSchema,
    /** Null clears the override so the tool inherits its bucket again. */
    mode: appToolPolicyModeSchema.nullable(),
  })
  .strict();
export type SetAppToolPolicyRequest = z.infer<typeof setAppToolPolicyRequestSchema>;
