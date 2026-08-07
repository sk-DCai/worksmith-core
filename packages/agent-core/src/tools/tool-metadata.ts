// The non-model-facing metadata every GATED tool carries, and the plain-language
// summary it authors for its own approval card. Shared by the fs slice and the
// shell slice: the gate finds a tool's metadata by this Symbol and nothing else,
// so a tool that does not carry it is classified `not-applicable` and passes
// through the permission layer entirely ungated.

import type { RiskProfile } from '@worksmith/protocol';
import type { FsPermissionKey, FsTargetFacts } from './fs/permission-keys.js';
import type { ShellPermissionKey } from './shell/permission-keys.js';

/**
 * Every key a gated tool call can be judged under. The union is closed on
 * purpose: a typo in a tool's declared key would otherwise compile and then
 * match nothing in the compiled ruleset, which fails to `ask` rather than
 * loudly — the quietest possible way to get a permission wrong.
 */
export type ToolPermissionKey = FsPermissionKey | ShellPermissionKey;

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
   * Author the plain-language approval question from validated tool input plus
   * whatever the gate could learn about the target on disk. `facts` is optional
   * so an un-probed caller keeps the input-only wording.
   */
  summarize(input: unknown, facts?: FsTargetFacts): ToolSummary;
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

function isGatedToolMetadata(value: unknown): value is GatedToolMetadata {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as GatedToolMetadata).permissionKey === 'string' &&
    typeof (value as GatedToolMetadata).summarize === 'function'
  );
}
