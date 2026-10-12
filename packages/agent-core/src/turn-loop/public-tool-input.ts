import {
  boundedPayloadSchema,
  fileNameLabel,
  RUNTIME_LIMITS,
  utf8ByteLength,
} from '@worksmith/protocol';
import type { UIMessageChunk } from 'ai';
import { redactSensitiveDetailed } from '../memory/redact-sensitive.js';
import { PRIVATE_PATH_PLACEHOLDER, redactPrivatePaths } from './private-path-redaction.js';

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

/**
 * WHICH FILE A CALL IS ON, WITHOUT WHERE IT IS (crisp CR-5).
 *
 * Every file-system tool takes an absolute `path`, and the public stream hides
 * each private path whole (PRIV-1), so the chat's live line could only ever say
 * "Reading a file". The Log already names the file — "Read harrow-bakery.md" —
 * by its last segment, through the product's secret mask. This puts that SAME
 * name on the public copy of the call, beside the still-redacted path:
 *
 *   `{ path: '[REDACTED_PATH]', pathName: 'harrow-bakery.md' }`
 *
 * Only the public projection gets it. The tool runs, and the checkpoint keeps,
 * the model's own input, so a resumed call re-dispatches exactly what was asked.
 */

/** The public input's key for the masked base name of a `path` the stream redacted. */
const PUBLIC_PATH_NAME_KEY = 'pathName';

/** The tools whose `path` is the file or folder the call acts on: read, write, list, search. */
const FILE_PATH_TOOLS: ReadonlySet<string> = new Set([
  'fs.read',
  'fs.write',
  'fs.edit',
  'fs.list',
  'fs.search',
  'fs.write_sheet',
  'sheet.read',
  'doc.read',
  'doc.create',
  'pdf.read_text',
  'pdf.create',
]);

/** The folders whose children are people's home folders, as the Log's home rule reads them. */
const HOME_PARENTS: ReadonlySet<string> = new Set(['users', 'home', 'homes']);

/**
 * The Log's mask: `desk-surface-store.ts` builds the Log's reader with
 * `displayTitleFor(text).title`, which is this.
 */
const logMask = (text: string): string => redactSensitiveDetailed(text).value;

/**
 * Whether the path ends AT a home folder (`/Users/priya`, `~priya`), whose name
 * is a username. The Log never names one, so neither does the live line.
 */
function endsAtHome(path: string): boolean {
  const segments = path.split(/[/\\]+/u).filter((segment) => segment.length > 0);
  const parent = segments.at(-2)?.normalize('NFKC').toLowerCase();
  return (
    segments.at(-1)?.startsWith('~') === true || (parent !== undefined && HOME_PARENTS.has(parent))
  );
}

/** The masked base name for a private `path`, or null when the Log would not name it. */
function publicPathName(path: string): string | null {
  if (redactPrivatePaths(path) !== PRIVATE_PATH_PLACEHOLDER || endsAtHome(path)) return null;
  return fileNameLabel(path, logMask);
}

/**
 * `chunk` with {@link PUBLIC_PATH_NAME_KEY} added to its input when it is a
 * file-system call whose `path` the public pass will redact, and the Log's rule
 * names it. Every other chunk comes back as it was. Runs on the RAW chunk, just
 * before the public pass, which then treats the name like any other field.
 */
export function withPublicPathName(chunk: UIMessageChunk): UIMessageChunk {
  if (chunk.type !== 'tool-input-available' && chunk.type !== 'tool-input-error') return chunk;
  if (!FILE_PATH_TOOLS.has(chunk.toolName)) return chunk;
  const input: unknown = chunk.input;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return chunk;
  const path: unknown = (input as { readonly path?: unknown }).path;
  if (typeof path !== 'string') return chunk;
  const name = publicPathName(path);
  return name === null ? chunk : { ...chunk, input: { ...input, [PUBLIC_PATH_NAME_KEY]: name } };
}
