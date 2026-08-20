import { uiMessageChunkSchema } from '@worksmith/protocol';
import type { UIMessageChunk } from 'ai';

/**
 * Validate a chunk we construct ourselves against the protocol mirror, then hand
 * it to a vendor-typed stream.
 *
 * The mirror and `ai`'s `UIMessageChunk` describe the same wire values but are
 * not mutually assignable, and never will be: the protocol's JSON model is
 * deeply `readonly`, while the vendor's `JSONArray`/`JSONObject` are mutable and
 * admit `undefined` values. Neither direction is a subtype of the other.
 *
 * The parse is the real check — the mirror, not the vendor's type, decides what
 * may cross the W1 boundary — so the variance is asserted away in this one
 * place instead of at each construction site. Anything that fails the mirror
 * throws here rather than reaching the stream.
 */
export function vendorChunkFromMirror(value: unknown): UIMessageChunk {
  return uiMessageChunkSchema.parse(value) as UIMessageChunk;
}
