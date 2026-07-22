// Provenance: ported from revsmith memory/in-memory-memory-store.ts; this W1 fake is not the W4 storage implementation.
import {
  type ListByScopeOptions,
  type MemoryItem,
  type MemoryItemDraft,
  MemoryItemDraftSchema,
  MemoryItemSchema,
  type MemorySearchParams,
  MemorySearchParamsSchema,
  type MemoryStorePort,
  type SupersedeResult,
} from './memory-store-port.js';
import { type MemoryScope, memoryNamespace } from './scope.js';

const DEFAULT_SEARCH_LIMIT = 10;

export interface InMemoryMemoryStoreOptions {
  readonly now?: () => number;
  readonly idFactory?: () => string;
}

function matchesScope(item: MemoryItem, scope: MemoryScope): boolean {
  return memoryNamespace(item.scope) === memoryNamespace(scope);
}

function queryTokens(query: string): readonly string[] {
  return query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
}

function queryMatches(item: MemoryItem, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = [item.content, item.entity ?? '', item.source ?? ''].join(' ').toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function immutableMemoryItem(value: MemoryItem): MemoryItem {
  const item = MemoryItemSchema.parse(value);
  return Object.freeze({
    ...item,
    scope: Object.freeze({ ...item.scope }),
  });
}

export function createInMemoryMemoryStore(
  seed: readonly MemoryItem[] = [],
  options: InMemoryMemoryStoreOptions = {}
): MemoryStorePort {
  const rows = new Map<string, MemoryItem>();
  const now = options.now ?? Date.now;
  let sequence = 0;
  const idFactory =
    options.idFactory ??
    (() => {
      sequence += 1;
      return `memory-${now()}-${sequence}`;
    });

  for (const item of seed) {
    const parsed = immutableMemoryItem(item);
    if (rows.has(parsed.id)) {
      throw new Error(`duplicate memory seed id: ${parsed.id}`);
    }
    rows.set(parsed.id, parsed);
  }

  function immutableSet(item: MemoryItem): MemoryItem {
    const validated = immutableMemoryItem(item);
    rows.set(validated.id, validated);
    return validated;
  }

  return {
    async getById(id) {
      return rows.get(id) ?? null;
    },

    async listByScope(scope, listOptions?: ListByScopeOptions) {
      const activeOnly = listOptions?.activeOnly ?? true;
      const items = [...rows.values()]
        .filter((item) => matchesScope(item, scope))
        .filter((item) => item.supersededAt === null)
        .filter((item) => !activeOnly || item.isActive)
        .sort((left, right) => right.updatedAt - left.updatedAt);
      return Object.freeze(
        listOptions?.limit === undefined ? items : items.slice(0, listOptions.limit)
      );
    },

    async search(scope, rawParams: MemorySearchParams) {
      const params = MemorySearchParamsSchema.parse(rawParams);
      const tokens = queryTokens(params.query);
      const items = [...rows.values()]
        .filter((item) => matchesScope(item, scope))
        .filter((item) => item.isActive && item.supersededAt === null)
        .filter((item) => params.type == null || item.type === params.type)
        .filter((item) => queryMatches(item, tokens))
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .slice(0, params.limit ?? DEFAULT_SEARCH_LIMIT);
      return Object.freeze(items);
    },

    async write(rawDraft: MemoryItemDraft) {
      const draft = MemoryItemDraftSchema.parse(rawDraft);
      const timestamp = now();
      const id = idFactory();
      if (rows.has(id)) throw new Error(`memory id collision: ${id}`);
      return immutableSet({
        ...draft,
        id,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastConfirmedAt: timestamp,
        supersededAt: null,
        supersededBy: null,
      });
    },

    async supersede(id, rawReplacement): Promise<SupersedeResult> {
      const existing = rows.get(id);
      if (!existing) throw new Error(`memory item not found: ${id}`);
      const replacementDraft = MemoryItemDraftSchema.parse(rawReplacement);
      if (!matchesScope(existing, replacementDraft.scope)) {
        throw new Error('replacement memory must stay in the same scope');
      }
      const timestamp = now();
      const replacementId = idFactory();
      if (rows.has(replacementId)) {
        throw new Error(`memory id collision: ${replacementId}`);
      }
      const replacement = immutableSet({
        ...replacementDraft,
        id: replacementId,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastConfirmedAt: timestamp,
        supersededAt: null,
        supersededBy: null,
      });
      const superseded = immutableSet({
        ...existing,
        isActive: false,
        updatedAt: timestamp,
        supersededAt: timestamp,
        supersededBy: replacementId,
      });
      return { superseded, replacement };
    },

    async reinforce(id, timestamp, reinforceOptions) {
      const existing = rows.get(id);
      if (!existing) throw new Error(`memory item not found: ${id}`);
      const nextConfidence =
        reinforceOptions?.confidence !== undefined
          ? Math.max(existing.confidence, reinforceOptions.confidence)
          : existing.confidence;
      return immutableSet({
        ...existing,
        confidence: nextConfidence,
        lastConfirmedAt: timestamp,
        updatedAt: timestamp,
      });
    },

    async setActive(id, isActive) {
      const existing = rows.get(id);
      if (!existing) throw new Error(`memory item not found: ${id}`);
      return immutableSet({ ...existing, isActive, updatedAt: now() });
    },

    async setPinned(id, pinnedByUser, timestamp) {
      const existing = rows.get(id);
      if (!existing) throw new Error(`memory item not found: ${id}`);
      return immutableSet({
        ...existing,
        pinnedByUser,
        pinnedAt: pinnedByUser ? timestamp : null,
        updatedAt: timestamp,
      });
    },
  };
}
