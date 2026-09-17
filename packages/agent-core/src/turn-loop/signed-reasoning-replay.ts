import { managedThinkingMetadataSchema } from '@worksmith/protocol';

const own = (value: object, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
};

/**
 * The continuity fields a provider replays on a later turn: the thinking
 * signature, the legacy `redactedReasoning.data` blob, and Bedrock's documented
 * opaque `redactedContent`. Each is copied exactly as received and never
 * decoded, renamed or projected as text.
 */
const CONTINUITY_FIELDS = ['signature', 'redactedData', 'redactedContent'] as const;

/** Thinking signatures authenticate exact text, so private replay cannot edit it.
 * This is continuity data, not a credential or arbitrary provider-options escape. */
export function signedReasoningReplay(value: object): Record<string, unknown> | null {
  if (own(value, 'type') !== 'reasoning' || typeof own(value, 'text') !== 'string') return null;
  const result: Record<string, unknown> = {};
  for (const key of ['providerOptions', 'providerMetadata']) {
    const metadata = own(value, key);
    if (!metadata || typeof metadata !== 'object') continue;
    const selected: Record<string, unknown> = {};
    for (const namespace of ['anthropic', 'amazonBedrock', 'bedrock']) {
      const source = own(metadata, namespace);
      if (!source || typeof source !== 'object') continue;
      const continuity = Object.fromEntries(
        CONTINUITY_FIELDS.flatMap((field) => {
          const found = own(source, field);
          return typeof found === 'string' ? [[field, found] as const] : [];
        })
      );
      if (Object.keys(continuity).length === 0) continue;
      selected[namespace] = continuity;
    }
    const parsed = managedThinkingMetadataSchema.safeParse(selected);
    if (parsed.success && Object.keys(parsed.data).length > 0) result[key] = parsed.data;
  }
  if (Object.keys(result).length === 0) return null;
  return { ...result, text: own(value, 'text') };
}
