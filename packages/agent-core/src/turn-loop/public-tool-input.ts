import { boundedPayloadSchema, RUNTIME_LIMITS, utf8ByteLength } from '@worksmith/protocol';
import type { UIMessageChunk } from 'ai';

/**
 * The durable, public copy of a tool call's input, kept inside the stream's
 * chunk rules.
 *
 * Only the run's durable stream (the transcript, replay and crash repair) sees
 * what this returns. The tool executes with the SDK's own input and the
 * checkpoint keeps the collector's, so a sheet the model wrote in full is
 * written in full whatever the transcript shows (wave 1 tracer rob-t01: a
 * 365-row `fs.write_sheet` call broke these rules and the whole job died).
 */

type ToolInputChunk = Extract<
  UIMessageChunk,
  { type: 'tool-input-available' | 'tool-input-error' }
>;

/** A top-level scalar at most this long is shown as it is; anything larger is summarised. */
const MAX_SHOWN_FIELD_BYTES = 1_024;

/**
 * Splits text into pieces of at most `maximumBytes` UTF-8 bytes, never inside a
 * code point. A delta carries at most `textBytes`; the replay concatenates the
 * pieces back into the one JSON argument.
 */
export function splitUtf8(text: string, maximumBytes: number = RUNTIME_LIMITS.textBytes): string[] {
  const pieces: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const character of text) {
    const bytes = utf8ByteLength(character);
    if (currentBytes + bytes > maximumBytes) {
      pieces.push(current);
      current = '';
      currentBytes = 0;
    }
    current += character;
    currentBytes += bytes;
  }
  if (current.length > 0 || pieces.length === 0) pieces.push(current);
  return pieces;
}

/** `860 B` / `1.4 KB` / `412 KB` — the rounding of the renderer's `formatByteCount`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

function notShown(value: unknown): string {
  return `[not shown here: ${formatBytes(utf8ByteLength(JSON.stringify(value) ?? ''))}]`;
}

/** The rule a public tool input obeys: the protocol's bounded payload. */
function fits(input: unknown): boolean {
  return boundedPayloadSchema.safeParse(input).success;
}

function isShownScalar(value: unknown): boolean {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return true;
  return typeof value === 'string' && utf8ByteLength(value) <= MAX_SHOWN_FIELD_BYTES;
}

/**
 * The input a tool-input chunk may carry durably. Unchanged when it already
 * fits the protocol's payload rules (256 KiB, 256 items per array, 4,096
 * nodes). Otherwise small top-level scalars (a `path`, a sheet name) stay and
 * every other field reads `[not shown here: 412 KB]`; an input that is not
 * an object, or still does not fit, becomes that marker alone. Deterministic,
 * and it names no key the model wrote below the top level.
 */
export function boundedPublicToolInput(chunk: ToolInputChunk): unknown {
  const input: unknown = chunk.input;
  if (fits(input)) return input;
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const shown = Object.fromEntries(
      Object.entries(input).map(([key, value]) => [
        key,
        isShownScalar(value) ? value : notShown(value),
      ])
    );
    if (fits(shown)) return shown;
  }
  return notShown(input);
}
