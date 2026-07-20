export async function canonicalHash(value: unknown): Promise<string> {
  return `sha256:${await canonicalSha256Hex(value)}`;
}

/** Raw lowercase digest for persistence contracts that store SHA-256 without an algorithm tag. */
export async function canonicalSha256Hex(value: unknown): Promise<string> {
  const encoded = new TextEncoder().encode(canonicalStringify(value));
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function canonicalStringify(value: unknown): string {
  return JSON.stringify(normalize(value, new Set<object>()));
}

function normalize(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite numbers are not canonical JSON');
    return value;
  }
  if (typeof value !== 'object')
    throw new Error(`unsupported canonical JSON type: ${typeof value}`);
  if (seen.has(value)) throw new Error('cyclic values are not canonical JSON');
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => normalize(item, seen));
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      throw new Error('only plain objects can be canonicalized');
    }
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, normalize(item, seen)])
    );
  } finally {
    seen.delete(value);
  }
}
