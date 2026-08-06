import { z } from 'zod';
import { nonnegativeSafeIntegerSchema } from '../entities/common.js';

/**
 * The wire shape for `footprints.readArtifact` — the ONE channel in the map that
 * carries file bytes off the user's disk into the renderer (E2E-SCENARIOS §D2:
 * "the panel renders the ACTUAL sheet — real rows from the real file").
 *
 * Everything here is deliberately narrow. The channel is not a file-read API:
 * main authorizes each request against the requested task's own footprints and
 * the SAME folder grants the run used, and answers with bytes or with a NAMED
 * refusal. A refusal is a successful response, not an error — the panel has to
 * say *why* it cannot show a file, and `internal_boundary_error` says nothing.
 */

/**
 * The preview ceiling: 256 KiB of FILE bytes.
 *
 * Chosen against the transport, not invented: a public response is capped at
 * `RUNTIME_LIMITS.responseBytes` (512 KiB) after JSON encoding. 256 KiB of raw
 * bytes is ~350 KB once base64-encoded, which still leaves headroom for the
 * envelope; it is also comfortably more than any spreadsheet a run writes
 * through `fs.write` (whose own tool input caps at 1 MB of text). A file past
 * the ceiling is REFUSED with `too_large` and its real size, never streamed
 * into the renderer and never silently truncated into a half-sheet the user
 * would read as the whole file.
 */
export const ARTIFACT_PREVIEW_MAX_BYTES = 256 * 1024;

/**
 * Base64 grows 3 bytes into 4 characters, so this is the widest `content` a
 * ceiling-sized file can produce. UTF-8 text is always shorter (one byte can
 * never become more than one JS character here), so one bound covers both arms.
 */
export const ARTIFACT_PREVIEW_MAX_CONTENT_CHARS = Math.ceil(ARTIFACT_PREVIEW_MAX_BYTES / 3) * 4;

/** Longest absolute path the channel will consider; mirrors the fs tools' bound. */
export const ARTIFACT_TARGET_MAX_CHARS = 4_096;

export const artifactTargetSchema = z.string().min(1).max(ARTIFACT_TARGET_MAX_CHARS);

/**
 * How `content` is encoded. `utf8` is the text itself; `base64` is the raw
 * bytes, used only for the image kinds the panel renders as a `data:` URL
 * (index.html's CSP allows `img-src data:`). Nothing is ever executed.
 */
export const artifactPreviewEncodingSchema = z.enum(['utf8', 'base64']);
export type ArtifactPreviewEncoding = z.infer<typeof artifactPreviewEncodingSchema>;

/**
 * Why the panel is not getting bytes. Every value is something we can say to a
 * person in plain language:
 *
 * - `not_in_task`      — the path is not a file this task's run touched. The
 *                        channel reads the requested task's footprints ONLY;
 *                        an arbitrary path, or another task's file, lands here.
 * - `out_of_grant`     — the path resolves outside every folder the agent was
 *                        granted. Traversal and symlink escapes resolve to this
 *                        too: canonicalization happens BEFORE the grant check.
 * - `unsupported_kind` — we can name the file but have no reader for its format
 *                        (xlsx, pdf, docx…). The honest "can't preview" state.
 * - `unknown_encoding` — a text format whose bytes are neither valid UTF-8 nor
 *                        BOM-marked, so nothing in the file says which
 *                        characters they stand for. Guessing (Latin-1,
 *                        Windows-1252, Shift-JIS…) always DECODES, and a wrong
 *                        guess paints wrong words with no sign they are wrong;
 *                        the honest answer is to say we cannot tell.
 * - `too_large`        — past {@link ARTIFACT_PREVIEW_MAX_BYTES}.
 * - `not_found`        — the file is gone since the run wrote it.
 * - `not_a_file`       — a directory, device, or symlink at the leaf.
 * - `unreadable`       — the read itself failed (permissions, I/O).
 */
export const artifactPreviewRefusalSchema = z.enum([
  'not_in_task',
  'out_of_grant',
  'unsupported_kind',
  'unknown_encoding',
  'too_large',
  'not_found',
  'not_a_file',
  'unreadable',
]);
export type ArtifactPreviewRefusal = z.infer<typeof artifactPreviewRefusalSchema>;

export const artifactContentSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ready'),
      /** The footprint target, verbatim — never the canonical on-disk path. */
      target: artifactTargetSchema,
      encoding: artifactPreviewEncodingSchema,
      /** Best-known MIME type, for the `data:` URL an image preview builds. */
      mediaType: z.string().min(1).max(255).nullable(),
      /** Size of the FILE in bytes (not of `content`). */
      byteLength: nonnegativeSafeIntegerSchema.max(ARTIFACT_PREVIEW_MAX_BYTES),
      content: z.string().max(ARTIFACT_PREVIEW_MAX_CONTENT_CHARS),
    })
    .strict(),
  z
    .object({
      status: z.literal('refused'),
      target: artifactTargetSchema,
      reason: artifactPreviewRefusalSchema,
      /** The real size when we know it (`too_large`); null otherwise. */
      byteLength: nonnegativeSafeIntegerSchema.nullable(),
      limitBytes: nonnegativeSafeIntegerSchema,
    })
    .strict(),
]);
export type ArtifactContent = z.infer<typeof artifactContentSchema>;

/**
 * The formats the panel can actually render, keyed by lowercase extension.
 *
 * This is a POLICY table shared by both ends so they cannot disagree: main uses
 * it to decide whether to read at all and how to encode; the renderer receives
 * the resulting `encoding`/`mediaType` and never re-guesses.
 *
 * What is absent matters as much as what is present. The agent's only file
 * tools (`fs.write`/`fs.edit`) take a TEXT `contents` string, so every
 * spreadsheet a run authors is delimited text — csv/tsv — not xlsx. There is no
 * xlsx, pdf, or docx parser anywhere in this repo, so those extensions are
 * deliberately unlisted and refuse as `unsupported_kind` rather than pretending.
 * SVG is excluded from the image arm on purpose: it is a document, not a
 * bitmap, and it is the one image extension that can carry markup.
 */
const TEXT_MEDIA_TYPES: Readonly<Record<string, string>> = {
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  log: 'text/plain',
  json: 'application/json',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'text/plain',
  ini: 'text/plain',
  xml: 'text/xml',
  html: 'text/html',
  css: 'text/css',
  sql: 'text/plain',
  sh: 'text/plain',
  py: 'text/plain',
  rb: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  ts: 'text/plain',
  tsx: 'text/plain',
  js: 'text/plain',
  jsx: 'text/plain',
};

const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

export interface ArtifactPreviewMedia {
  readonly encoding: ArtifactPreviewEncoding;
  readonly mediaType: string;
}

/** The lowercase extension of a path, or '' when it has none. */
export function artifactExtension(path: string): string {
  const name =
    path
      .split(/[/\\]+/)
      .filter(Boolean)
      .at(-1) ?? path;
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

/**
 * How this path should be read, or `null` when we have no reader for it. Null
 * is the whole `unsupported_kind` decision — main never opens a file it cannot
 * render, so an unreadable format costs no disk I/O at all.
 */
export function artifactPreviewMediaFor(path: string): ArtifactPreviewMedia | null {
  const extension = artifactExtension(path);
  const text = TEXT_MEDIA_TYPES[extension];
  if (text !== undefined) return { encoding: 'utf8', mediaType: text };
  const image = IMAGE_MEDIA_TYPES[extension];
  if (image !== undefined) return { encoding: 'base64', mediaType: image };
  return null;
}
