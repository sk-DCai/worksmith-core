const originalExecuteSources = new WeakMap<object, string>();
const schemaSemanticIdentities = new WeakMap<object, string>();
const opaqueSchemaInstanceIdentities = new WeakMap<object, string>();
const opaqueSchemaProcessNonce = globalThis.crypto.randomUUID();
let nextOpaqueSchemaInstance = 0;

export function registerOriginalToolExecute(
  wrappedDefinition: object,
  originalExecute: (...args: never[]) => unknown
): void {
  originalExecuteSources.set(wrappedDefinition, String(originalExecute));
}

export function originalToolExecuteSource(definition: object): string | null {
  return originalExecuteSources.get(definition) ?? null;
}

/**
 * Bind a stable, developer-owned semantic identity to a runtime-validating tool
 * schema. Provider JSON Schema cannot represent refinements, transforms, lazy
 * validators, or the closed-over values those functions read. Such schemas are
 * deliberately non-resumable across rebuilt instances unless their constructor
 * registers an immutable identity here; change the identity whenever accepted
 * inputs or parsed outputs change.
 */
export function registerToolSchemaSemanticIdentity<TSchema extends object>(
  schema: TSchema,
  identity: string
): TSchema {
  if (identity.length === 0 || identity.length > 512) {
    throw new RangeError('Tool schema semantic identity must contain 1-512 characters');
  }
  schemaSemanticIdentities.set(schema, identity);
  return schema;
}

export function toolSchemaSemanticIdentity(schema: object): string | null {
  return schemaSemanticIdentities.get(schema) ?? null;
}

/** Process-unique fail-closed identity for an opaque validator without a stable ID. */
export function opaqueToolSchemaInstanceIdentity(schema: object): string {
  const existing = opaqueSchemaInstanceIdentities.get(schema);
  if (existing) return existing;
  nextOpaqueSchemaInstance += 1;
  const identity = `${opaqueSchemaProcessNonce}:${nextOpaqueSchemaInstance}`;
  opaqueSchemaInstanceIdentities.set(schema, identity);
  return identity;
}
