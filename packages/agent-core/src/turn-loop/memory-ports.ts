import type { MemoryProvenanceKind } from '@worksmith/protocol';
import type {
  MemoryItem,
  MemoryItemDraft,
  MemorySearchParams,
} from '../memory/memory-store-port.js';
import type { MemoryScope } from '../memory/scope.js';
import type { MemoryWriteRedaction } from '../memory/write-authority.js';
import type { Result } from '../shared/result.js';

// The memory recall/write port family (W4 §D8) — extracted from types.ts at the
// ceiling, along the seam it already formed: everything here is the memory
// system's contract and nothing else's.

export interface MemorySourceRef {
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
  readonly partId?: string | null;
}

export interface DurableMemorySnippet {
  readonly kind?: 'durable';
  readonly text: string;
  readonly score?: number;
  /** Explicit user pins bypass automated junk filtering. */
  readonly pinnedByUser?: boolean;
  /**
   * WHO authored this fact (§3.2-13). Set by the digest builder at freeze time;
   * the prompt renders `taught` unfenced and delimiter-fences everything else.
   * Optional only for snapshots frozen before the column existed — those read
   * back as the fail-closed default and are fenced.
   */
  readonly provenanceKind?: MemoryProvenanceKind;
  /**
   * L8-4: set on a fact shared on the run's project, naming the agent it was
   * taught to (`self` when that is the recalling agent). The prompt renders
   * these in their own block, fenced and attributed; absent on the agent's own.
   */
  readonly sharedBy?: { readonly agentName: string; readonly self: boolean };
}

export interface EvidenceMemorySnippet {
  readonly kind: 'evidence';
  readonly text: string;
  readonly title?: string;
  readonly score?: number;
  readonly evidenceKind?:
    | 'message'
    | 'tool_trace'
    | 'file_event'
    | 'artifact'
    | 'command_run'
    | 'saas_object';
  readonly paths?: readonly string[];
  readonly apps?: readonly string[];
  readonly externalIds?: readonly string[];
  readonly sourceRefs?: readonly MemorySourceRef[];
  readonly createdAt?: number;
  readonly conversationId?: string;
  readonly taskId?: string | null;
  /** See {@link DurableMemorySnippet.provenanceKind}. */
  readonly provenanceKind?: MemoryProvenanceKind;
}

export type MemoryRecallSnippet = DurableMemorySnippet | EvidenceMemorySnippet;

export interface MemoryReadPort {
  recallDigest(input: {
    readonly scope: MemoryScope;
    readonly query: string;
    readonly limit: number;
    readonly conversationId?: string;
    readonly taskId?: string;
    readonly projectId?: string;
    readonly channel?: string;
  }): Promise<readonly MemoryRecallSnippet[]>;
  search(params: MemorySearchParams): Promise<readonly MemoryItem[]>;
}

/**
 * What a durable write did to the draft it was handed. `redaction` is the only
 * channel through which the mask announces itself: it is applied inside the
 * write authority, after the model has spoken, so nothing else in the turn can
 * tell that the stored row differs from what was asked for.
 */
export interface MemoryWriteReceipt {
  readonly redaction: MemoryWriteRedaction;
}

export interface MemoryWritePort {
  upsert(input: {
    readonly draft: MemoryItemDraft;
  }): Promise<Result<MemoryWriteReceipt, { kind: 'memory_failed'; message: string }>>;
}
