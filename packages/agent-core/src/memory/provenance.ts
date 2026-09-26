// WHO authored a remembered fact — the capture-side half of memory fencing
// (implementation plan §3.2-13, §7 W0b item 10).
//
// The discriminator itself (`taught | derived | external`), its fail-closed
// default, and the monotonic `leastTrustedProvenance` rule live in
// `@worksmith/protocol` (entities/memory-provenance.ts) because the wire, the
// store, and the prompt all have to agree on one spelling. THIS module is the
// part only the capture path can answer: given a tool result about to become
// evidence, which of the three origins is it?
//
// The rule, stated once: bytes somebody OUTSIDE this workspace authored are
// `external`; the agent's own work over local material is `derived`. A fetched
// page, a SaaS record read through a connector, and a message another agent sent
// are all authored elsewhere, so they cannot be laundered into `derived` by
// passing through a tool the agent chose to call. Reading a local file or
// running a local command is the agent working on the user's own machine, which
// is the weaker claim `derived` names.
//
// The classification is deliberately NAME-based rather than inferred from the
// result payload: a payload heuristic ("does this look like a web page?") fails
// open on the interesting cases, and the tool names are a closed, reviewable set
// that a new external tool has to be added to on purpose.

import type { MemoryProvenanceKind } from '@worksmith/protocol';
import type { ToolEvidenceSummaryKind } from '../capability-boundary/tool-evidence.js';

/**
 * Tools whose successful result is, by construction, content from outside this
 * workspace.
 *
 *  - `web.fetch`            — a page somebody else published.
 *  - `search_capabilities` /
 *    `execute_capability`   — the ENTIRE model-facing surface of every connected
 *                             app; whatever comes back was authored in Gmail,
 *                             Notion, Linear, or whichever SaaS answered.
 *  - `message_agent`        — another agent's prose. A2A content is fenced at the
 *                             thread seam (tools/a2a/thread-context.ts) precisely
 *                             because it is not ours; a memory row minted from it
 *                             inherits that.
 *  - `request_from_agent`   — the same, with the colleague's answer returned as
 *                             the call's own result (L8-1).
 */
const EXTERNAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'web.fetch',
  'search_capabilities',
  'execute_capability',
  'message_agent',
  'request_from_agent',
]);

/**
 * Connector tools are named by the provider, not by us, and the set grows
 * without this file changing. Every `COMPOSIO_*` call reaches a third-party
 * account, so the prefix — not an enumeration — is the honest test.
 */
const EXTERNAL_TOOL_NAME_PREFIXES: readonly string[] = ['COMPOSIO_'];

/** A `saas_object` summary names a record this workspace did not author. */
const EXTERNAL_SUMMARY_KINDS: ReadonlySet<ToolEvidenceSummaryKind> = new Set(['saas_object']);

export interface ToolEvidenceProvenanceInput {
  readonly toolName: string;
  readonly summaryKind?: ToolEvidenceSummaryKind | undefined;
  /** Connected apps the summary attributed the result to. */
  readonly apps?: readonly string[] | undefined;
  /** Third-party record ids the summary carried. */
  readonly externalIds?: readonly string[] | undefined;
}

/**
 * Classify one successful tool result's origin. Never returns `taught`: a tool
 * result is not the user speaking, whatever the tool read.
 *
 * Any single external signal wins, because the signals are evidence OF external
 * authorship rather than votes about it: a tool the name test does not know can
 * still have reported an app or a third-party id, and the safe direction on a
 * disagreement is the less-trusted one.
 */
export function classifyToolEvidenceProvenance(
  input: ToolEvidenceProvenanceInput
): MemoryProvenanceKind {
  if (EXTERNAL_TOOL_NAMES.has(input.toolName)) return 'external';
  if (EXTERNAL_TOOL_NAME_PREFIXES.some((prefix) => input.toolName.startsWith(prefix))) {
    return 'external';
  }
  if (input.summaryKind !== undefined && EXTERNAL_SUMMARY_KINDS.has(input.summaryKind)) {
    return 'external';
  }
  if (input.apps !== undefined && input.apps.length > 0) return 'external';
  if (input.externalIds !== undefined && input.externalIds.length > 0) return 'external';
  return 'derived';
}
