// The non-model-facing metadata every GATED tool carries, and the plain-language
// summary it authors for its own approval card. Shared by the fs slice and the
// shell slice: the gate finds a tool's metadata by this Symbol and nothing else,
// so a tool that does not carry it is classified `not-applicable` and passes
// through the permission layer entirely ungated.

import type { RiskProfile } from '@worksmith/protocol';
import type { A2APermissionKey, ArtifactPermissionKey } from './a2a/permission-keys.js';
import type { AgentConfigPermissionKey } from './agent-config/permission-keys.js';
import type { AskUserPermissionKey } from './ask-user/permission-keys.js';
import type { CapabilityPermissionKey } from './capabilities/permission-keys.js';
import type { CodePermissionKey } from './code/permission-keys.js';
import type { DelegationPermissionKey } from './delegation/permission-keys.js';
import type { TaskRelayPermissionKey } from './delegation/task-relay-port.js';
import type { FetchPermissionKey } from './fetch/permission-keys.js';
import type { FsPermissionKey, FsTargetFacts } from './fs/permission-keys.js';
import type { MediaPermissionKey } from './media/permission-keys.js';
import type { NotifyPermissionKey } from './notify/permission-keys.js';
import type { SchedulePermissionKey } from './schedules/permission-keys.js';
import type { ShellPermissionKey } from './shell/permission-keys.js';
import type { SkillPermissionKey } from './skills/permission-keys.js';

/**
 * Every key a gated tool call can be judged under. The union is closed on
 * purpose: a typo in a tool's declared key would otherwise compile and then
 * match nothing in the compiled ruleset, which fails to `ask` rather than
 * loudly — the quietest possible way to get a permission wrong.
 */
export type ToolPermissionKey =
  | FsPermissionKey
  | ShellPermissionKey
  | CapabilityPermissionKey
  | CodePermissionKey
  | DelegationPermissionKey
  | TaskRelayPermissionKey
  | FetchPermissionKey
  | A2APermissionKey
  | ArtifactPermissionKey
  | AskUserPermissionKey
  | MediaPermissionKey
  | SchedulePermissionKey
  | NotifyPermissionKey
  | SkillPermissionKey
  | AgentConfigPermissionKey;

/**
 * What KIND of thing a gated tool's target names, and therefore which of the
 * gate's pre-decision steps apply to it.
 *
 * Every gated tool that predates the capability facade targets a filesystem
 * path, and the gate is built accordingly: it reads `input.path`, resolves it
 * against the folder grants, and refuses whatever lands outside them before any
 * effect is reserved. A tool with NO path is not merely unhelped by that — it
 * resolves to nothing, lands outside every grant, and is refused `out_of_grant`
 * on every call. A shipped-but-unreachable backend is worse than an honest gap,
 * so the kind is declared rather than inferred.
 *
 * ABSENT MEANS `filesystem`, and that default is the fail-CLOSED direction: a
 * new gated tool that forgets to declare its kind is refused out of grant,
 * which is loud, rather than skipping the path checks, which would be silent.
 *
 * THE CAPABILITY FACADE AND `web.fetch` FOUND THIS TRAP INDEPENDENTLY, one
 * targeting a capability id and one a URL, and arrived at the same shape. They
 * are one mechanism rather than two: this union names all three kinds, and
 * {@link hasFilesystemTarget} is the single predicate every gate seam asks. The
 * seams deliberately do NOT test `=== 'capability'` one kind at a time —
 * `web.fetch` was the second non-path tool and would have had to be added to
 * each site by hand, which is the kind of edit that gets done in one place and
 * missed in another.
 */
export type ToolTargetKind = 'filesystem' | 'capability' | 'url';

/** The display-safe summary a gated tool attaches to its approval request. */
export interface ToolSummary {
  /** Plain-language question shown verbatim on the approval card. */
  readonly question: string;
  /** Redacted, render-safe argument preview. */
  readonly redactedArgs: Readonly<Record<string, unknown>>;
  readonly riskProfile: RiskProfile;
  /**
   * The permission key THIS call must be judged under, when it differs from the
   * tool's declared key. Absent means "use the tool's key". A write or edit that
   * disk says lands on an existing file reports `fs.overwrite`.
   */
  readonly permissionKey?: ToolPermissionKey;
  /**
   * The permission TARGET this call must be judged against, when the gate's
   * default path extraction cannot produce it. Absent means "read `input.path`"
   * — correct for every filesystem tool and for a command's working directory,
   * and meaningless for a call that names a capability or a website instead of
   * a place. `web.fetch` reports an origin here.
   */
  readonly target?: string;
  /**
   * The room the approval row may give THIS card's arguments, when one value
   * must be shown whole for the decision to be informed (L7-5, CL-577: the new
   * instructions an agent wants to give itself). Absent means the gate's usual
   * compact card; the gate caps it either way.
   */
  readonly redactedArgsBytes?: number;
}

/**
 * Non-model-facing metadata attached to each gated tool, read by the gating
 * layer (S5) via {@link getGatedToolMetadata}. Kept off the AI-SDK tool surface
 * — stored on a non-enumerable Symbol so it is invisible to the model and to
 * JSON.
 */
export interface GatedToolMetadata {
  /** The tool's DECLARED key; a single call may reclassify via the summary. */
  readonly permissionKey: ToolPermissionKey;
  readonly riskProfile: RiskProfile;
  /**
   * See {@link ToolTargetKind}. Absent means `filesystem`, which fails closed.
   * Ask {@link hasFilesystemTarget} rather than reading this directly.
   */
  readonly targetKind?: ToolTargetKind;
  /**
   * The kind THIS call's target is, for a tool whose input names either a place
   * or something that is not one (CL-277 option A: `inspect_output` takes a path
   * or an artifact version). Pure and input-only, like `summarize`. Absent, or
   * asked without an input, the static {@link targetKind} applies — so a seam
   * that forgets to pass the input still runs the filesystem checks (fail
   * closed). The gate keeps sole ownership of the grant checks either way.
   */
  readonly targetKindFor?: (input: unknown) => ToolTargetKind;
  /**
   * The call may only CREATE a file (L8-2b's `publish_copy`): a destination the
   * deepest share makes read-only, or one that already exists, is refused as a
   * result by the gate's folder preflight, before any card is drawn. Never ask a
   * question the act itself will refuse.
   */
  readonly newFileOnly?: boolean;
  /**
   * Author the plain-language approval question from validated tool input plus
   * whatever the gate could learn about the target on disk. `facts` is optional
   * so an un-probed caller keeps the input-only wording.
   */
  summarize(input: unknown, facts?: FsTargetFacts): ToolSummary;
  /**
   * Live, model-facing context this tool contributes to a turn (L2-3), such as
   * the granted-folder list. Read once when the turn is prepared and placed in
   * the volatile block, never in the description: live data in a description
   * moves the cached prompt prefix on every change. May be async, so a note can
   * be checked against the same live boundary the tool enforces.
   */
  readonly turnContext?: () => string | null | Promise<string | null>;
}

const TOOL_METADATA_PROPERTY = Symbol.for('worksmith.tool.fs-metadata');

export function attachGatedToolMetadata<TTool extends object>(
  toolDefinition: TTool,
  metadata: GatedToolMetadata
): TTool {
  return Object.defineProperty({ ...toolDefinition }, TOOL_METADATA_PROPERTY, {
    value: metadata,
    enumerable: false,
    configurable: false,
  }) as TTool;
}

/** Read the non-model-facing gate metadata off a tool, or undefined. */
export function getGatedToolMetadata(toolDefinition: unknown): GatedToolMetadata | undefined {
  if (
    (typeof toolDefinition !== 'object' && typeof toolDefinition !== 'function') ||
    toolDefinition === null
  ) {
    return undefined;
  }
  const value = (toolDefinition as Record<symbol, unknown>)[TOOL_METADATA_PROPERTY];
  return isGatedToolMetadata(value) ? value : undefined;
}

/**
 * Whether the gate's filesystem seams — the target probe and the folder-grant
 * preflight — apply to this tool, or to this CALL when `input` is given. False
 * for a gated tool whose target is not a path; false too for an ungated tool,
 * which those seams already skip.
 *
 * Read this rather than comparing `targetKind` at the call site, so the default
 * lives in exactly one place. Every gate seam passes the call's input, so a
 * tool with {@link GatedToolMetadata.targetKindFor} is judged per call.
 */
export function hasFilesystemTarget(toolDefinition: unknown, input?: unknown): boolean {
  const metadata = getGatedToolMetadata(toolDefinition);
  if (metadata === undefined) return false;
  const kind =
    input !== undefined && metadata.targetKindFor !== undefined
      ? metadata.targetKindFor(input)
      : metadata.targetKind;
  return (kind ?? 'filesystem') === 'filesystem';
}

function isGatedToolMetadata(value: unknown): value is GatedToolMetadata {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as GatedToolMetadata).permissionKey === 'string' &&
    typeof (value as GatedToolMetadata).summarize === 'function'
  );
}
