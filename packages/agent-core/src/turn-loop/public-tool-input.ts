import { boundedPayloadSchema, RUNTIME_LIMITS, utf8ByteLength } from '@worksmith/protocol';

/**
 * The durable, public copy of a tool call's input and a tool's output, kept
 * inside the stream's chunk rules.
 *
 * Only the run's durable stream (the transcript, replay and crash repair) sees
 * what this returns. The tool executes with the SDK's own input, the model reads
 * the SDK's own output, and the checkpoint keeps both, so a sheet the model
 * wrote in full is written in full whatever the transcript shows (wave 1 tracer
 * rob-t01: a 365-row `fs.write_sheet` call broke these rules and the whole job
 * died; the live rerun then hit the same rule on a 400-row `sheet.read`).
 */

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
 * The value a tool chunk may carry durably: a tool call's `input`, or a tool's
 * `output`. Unchanged when it already fits the protocol's payload rules (256
 * KiB, 256 items per array, 4,096 nodes). Otherwise small top-level scalars (a
 * `path`, `ok`, `bytesWritten`) stay and every other field reads
 * `[not shown here: 412 KB]`; a value that is not an object, or still does not
 * fit, becomes that marker alone. Deterministic, and it names no key the model
 * or tool wrote below the top level.
 */
export function boundedPublicPayload(value: unknown): unknown {
  if (fits(value)) return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const shown = Object.fromEntries(
      Object.entries(value).map(([key, field]) => [
        key,
        isShownScalar(field) ? field : notShown(field),
      ])
    );
    if (fits(shown)) return shown;
  }
  return notShown(value);
}
