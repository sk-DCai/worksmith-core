// Provenance: ported from revsmith memory/evidence-capture.ts; employee renamed to agent and org tenancy removed.
import type { MemoryProvenanceKind } from '@worksmith/protocol';
import type { ToolResultEvidenceSummary } from '../capability-boundary/tool-evidence.js';
import { redactSecrets } from '../shared/redact-secrets.js';
import { err, ok, type Result } from '../shared/result.js';
import { classifyToolEvidenceProvenance } from './provenance.js';

const TITLE_LIMIT = 240;
const TEXT_LIMIT = 6_000;
const ANCHOR_LIMIT = 512;
const EVIDENCE_TTL_MS = 14 * 24 * 60 * 60 * 1_000;

export type EvidenceKind =
  | 'message'
  | 'tool_trace'
  | 'file_event'
  | 'artifact'
  | 'command_run'
  | 'saas_object';

export interface EvidenceSourceRefInput {
  readonly kind:
    | 'message'
    | 'tool_call'
    | 'result_ref'
    | 'artifact'
    | 'file_event'
    | 'command_run'
    | 'saas_object'
    | 'part';
  readonly id: string;
  readonly partId?: string;
}

export interface EvidenceCaptureInput {
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId?: string;
  readonly kind: EvidenceKind;
  readonly title: string;
  readonly text: string;
  readonly paths?: readonly string[];
  readonly apps?: readonly string[];
  readonly externalIds?: readonly string[];
  readonly sourceRefs: readonly EvidenceSourceRefInput[];
  readonly sourceKey: string;
  /**
   * WHO authored the bytes this row carries (§3.2-13). Stamped at capture and
   * REQUIRED, not optional: an evidence row whose origin the capture path did
   * not state is one the digest cannot fence correctly, and the two projections
   * below are the only constructors, so there is no caller left to default for.
   *
   * `sourceRefs[].kind` does NOT answer this question — it classifies the source
   * OBJECT (`message`, `tool_call`, …), not its author. See
   * `@worksmith/protocol` entities/memory-provenance.ts.
   */
  readonly provenance: MemoryProvenanceKind;
  readonly createdAt?: number;
  readonly expiresAt: number;
  readonly curationStatus?: 'uncurated' | 'promoted' | 'ignored';
}

export interface EvidenceCaptureError {
  readonly kind: 'evidence_failed';
  readonly message: string;
  readonly cause?: unknown;
}

export interface EvidenceCapturePort {
  upsert(input: EvidenceCaptureInput): Promise<Result<void, EvidenceCaptureError>>;
}

export interface EvidenceToolCallFinishEvent {
  readonly stepNumber?: number;
  readonly toolCall: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: unknown;
  };
  readonly durationMs?: number;
  readonly partId?: string;
  readonly success: boolean;
  readonly output?: unknown;
  readonly error?: unknown;
}

function sanitize(value: string, limit: number): string {
  const redacted = redactSecrets(value).trim();
  return (redacted || 'unknown').slice(0, limit);
}

function firstLine(value: string): string {
  const line = value.split(/\r?\n/u, 1)[0] ?? value;
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

function inputAnchors(value: unknown): readonly string[] {
  if (typeof value !== 'object' || value === null) return [];
  const anchors: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string' && /path|file|name|title|query|id/iu.test(key)) {
      anchors.push(sanitize(child, ANCHOR_LIMIT));
    }
  }
  return [...new Set(anchors)].slice(0, 24);
}

function resultRefIds(value: unknown): readonly string[] {
  if (typeof value !== 'object' || value === null) return [];
  const ids: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (!/^(?:result_?ref_?ids?|ref_?ids?)$/iu.test(key)) continue;
    if (typeof child === 'string') ids.push(sanitize(child, ANCHOR_LIMIT));
    if (Array.isArray(child)) {
      ids.push(
        ...child
          .filter((item): item is string => typeof item === 'string')
          .map((item) => sanitize(item, ANCHOR_LIMIT))
      );
    }
  }
  return [...new Set(ids)].slice(0, 8);
}

export function projectUserMessageEvidence(input: {
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId?: string;
  readonly messageId: string;
  readonly prompt: string;
  readonly hasAttachments: boolean;
  readonly createdAt: number;
}): EvidenceCaptureInput {
  const prompt = input.prompt.trim();
  const anchor =
    prompt || (input.hasAttachments ? 'attachment-only user message' : 'empty user message');
  return {
    agentId: input.agentId,
    conversationId: input.conversationId,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    kind: 'message',
    title: sanitize(`User message: ${firstLine(anchor)}`, TITLE_LIMIT),
    text: sanitize(`User said: ${anchor}`, TEXT_LIMIT),
    sourceRefs: [{ kind: 'message', id: input.messageId }],
    // The user's own turn — the ONE origin the digest may render unfenced. This
    // is the teach flow the backfill policy calls "identifiable by origin"; it is
    // first-class here so nothing downstream has to re-derive it from `kind`.
    provenance: 'taught',
    sourceKey: `message:${input.messageId}`,
    createdAt: input.createdAt,
    expiresAt: input.createdAt + EVIDENCE_TTL_MS,
    curationStatus: 'uncurated',
  };
}

export function projectToolFinishEvidence(input: {
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId?: string;
  readonly agentRunId: string;
  readonly event: EvidenceToolCallFinishEvent;
  readonly summary?: ToolResultEvidenceSummary | null;
  readonly createdAt: number;
}): EvidenceCaptureInput | null {
  if (!input.event.success) return null;
  const anchors = inputAnchors(input.event.toolCall.input);
  const refs: EvidenceSourceRefInput[] = [
    {
      kind: 'tool_call',
      id: input.event.toolCall.toolCallId,
      ...(input.event.partId ? { partId: input.event.partId } : {}),
    },
    ...resultRefIds(input.event.output).map((id) => ({
      kind: 'result_ref' as const,
      id,
      ...(input.event.partId ? { partId: input.event.partId } : {}),
    })),
  ];
  const summary = input.summary ?? null;
  const toolName = input.event.toolCall.toolName;
  const paths = summary?.paths ?? anchors.filter((value) => /[/\\]/u.test(value));
  return {
    agentId: input.agentId,
    conversationId: input.conversationId,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    kind: summary?.kind ?? 'tool_trace',
    title: sanitize(summary?.title ?? `Tool ${toolName} succeeded`, TITLE_LIMIT),
    text: sanitize(
      summary?.text ??
        (anchors.length > 0
          ? `Tool ${toolName} succeeded. Input anchors: ${anchors.join(', ')}`
          : `Tool ${toolName} succeeded.`),
      TEXT_LIMIT
    ),
    ...(paths.length > 0 ? { paths: [...new Set(paths)] } : {}),
    ...(summary?.apps ? { apps: [...new Set(summary.apps)] } : {}),
    ...(summary?.externalIds ? { externalIds: [...new Set(summary.externalIds)] } : {}),
    // Never `taught`: a tool result is the agent working, not the user speaking.
    // `external` when the bytes were authored outside this workspace (a fetched
    // page, a connector record, another agent's message), `derived` when the
    // agent read the user's own machine.
    provenance: classifyToolEvidenceProvenance({
      toolName,
      summaryKind: summary?.kind,
      apps: summary?.apps,
      externalIds: summary?.externalIds,
    }),
    sourceRefs: refs,
    sourceKey: `tool_call:${input.agentRunId}:${input.event.toolCall.toolCallId}`,
    createdAt: input.createdAt,
    expiresAt: input.createdAt + EVIDENCE_TTL_MS,
    curationStatus: 'uncurated',
  };
}

export function evidenceCaptureFailure(
  message: string,
  cause?: unknown
): Result<void, EvidenceCaptureError> {
  return err({
    kind: 'evidence_failed',
    message,
    ...(cause !== undefined ? { cause } : {}),
  });
}

export function evidenceCaptureSuccess(): Result<void, EvidenceCaptureError> {
  return ok(undefined);
}
