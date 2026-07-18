// Provenance: ported from revsmith approvals/in-memory-connection-lookup.ts; org tenancy removed and employee renamed to agent.
import { immutableSnapshot } from '../shared/immutable-snapshot.js';
import { err, ok, type Result } from '../shared/result.js';
import {
  type ConnectionLookupError,
  type ConnectionLookupPort,
  type ConnectionLookupQuery,
  ConnectionLookupQuerySchema,
  type ConnectionLookupResult,
  ConnectionLookupResultSchema,
} from './connection-lookup-port.js';

export interface InMemoryConnectionLookup extends ConnectionLookupPort {
  seed(query: ConnectionLookupQuery, result: ConnectionLookupResult): void;
  unseed(query: ConnectionLookupQuery): boolean;
  list(): ReadonlyArray<{
    readonly query: ConnectionLookupQuery;
    readonly result: ConnectionLookupResult;
  }>;
}

interface SeedEntry {
  readonly query: ConnectionLookupQuery;
  readonly result: ConnectionLookupResult;
}

function keyOf(query: ConnectionLookupQuery): string {
  return `${query.agentId}:${query.appSlug}`;
}

export function createInMemoryConnectionLookup(): InMemoryConnectionLookup {
  const rows = new Map<string, SeedEntry>();
  return {
    seed(query, result) {
      const parsedQuery = ConnectionLookupQuerySchema.parse(query);
      const parsedResult = ConnectionLookupResultSchema.parse(result);
      rows.set(keyOf(parsedQuery), immutableSnapshot({ query: parsedQuery, result: parsedResult }));
    },
    unseed(query) {
      return rows.delete(keyOf(ConnectionLookupQuerySchema.parse(query)));
    },
    list() {
      return immutableSnapshot([...rows.values()]);
    },
    async lookup(query): Promise<Result<ConnectionLookupResult | null, ConnectionLookupError>> {
      const parsed = ConnectionLookupQuerySchema.safeParse(query);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        const path = first ? first.path.map(String).join('.') : 'query';
        const message = first?.message ?? 'invalid query';
        return err({
          kind: 'validation',
          message: `connection lookup query invalid: ${path}: ${message}`,
        });
      }
      const result = rows.get(keyOf(parsed.data))?.result;
      return ok(result ? immutableSnapshot(result) : null);
    },
  };
}
