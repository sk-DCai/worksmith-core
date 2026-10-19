import { z } from 'zod';
import { nonnegativeSafeIntegerSchema } from '../entities/common.js';
import {
  ARTIFACT_DOCUMENT_MAX_BYTES,
  artifactDocumentRefusalSchema,
  artifactDocumentSchema,
} from './artifact-document.js';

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

/** Inline text/base64 ceiling, sized to fit the 512 KiB JSON transport cap.
 * Production bitmap, audio and video previews use URLs with independent limits.
 */
export const ARTIFACT_PREVIEW_MAX_BYTES = 256 * 1024;
/** Media travels over a range-capable URL, never as large IPC/base64 payloads. */
export const ARTIFACT_IMAGE_MAX_BYTES = 32 * 1024 * 1024;
export const ARTIFACT_MEDIA_MAX_BYTES = 512 * 1024 * 1024;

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
 * `footprints.readArtifact`'s request, declared beside the response it is
 * answered with. Two halves of one contract in one place, so a change to what
 * may be asked for cannot be made without seeing what comes back.
 */
export const artifactReadRequestSchema = z
  .object({ taskId: z.string().min(1).max(128), target: artifactTargetSchema })
  .strict();

/**
 * How `content` is encoded. `utf8` is the text itself; `base64` is the raw
 * bytes, used only for the image kinds the panel renders as a `data:` URL
 * (index.html's CSP allows `img-src data:`). Nothing is ever executed.
 *
 * `url` is a main-issued, range-capable worksmith-attachment: URL for bitmap,
 * audio and video players. It carries no file bytes over IPC.
 *
 * `document` is the parsed family and it carries NO bytes at all — the file is
 * parsed in main and only the bounded projection in `artifact-document.ts`
 * crosses. It appears here so one policy table can answer "how is this path
 * read" for every extension the panel understands; the `ready` arm below is not
 * where a document lands.
 */
export const artifactPreviewEncodingSchema = z.enum(['utf8', 'base64', 'document', 'url']);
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
      /** MIME type for a bitmap or audio/video player. */
      mediaType: z.string().min(1).max(255).nullable(),
      /** Size of the FILE in bytes (not of `content`). */
      byteLength: nonnegativeSafeIntegerSchema.max(ARTIFACT_MEDIA_MAX_BYTES),
      content: z.string().max(ARTIFACT_PREVIEW_MAX_CONTENT_CHARS),
      /**
       * The identity of these exact bytes, as the write precondition compares
       * it — the base a subsequent edit sends back (W6). `null` whenever the
       * file is not editable, so a viewer cannot construct a save request for a
       * file it was never told it could save.
       */
      contentHash: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .nullable(),
      /**
       * Whether the panel may offer to SAVE this file.
       *
       * True only for text whose bytes are plain UTF-8 — no BOM, no UTF-16.
       * A file whose bytes had to be transcoded to be displayed cannot be
       * written back from the displayed string without changing its encoding,
       * and silently re-encoding somebody's Shift-JIS or UTF-16 file is the
       * same class of harm as overwriting it.
       */
      editable: z.boolean(),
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
  /**
   * A PARSED document. Added in W6 for `.xlsx`, `.docx` and `.pdf`, whose bytes
   * deliberately never reach the renderer (see `artifact-document.ts`).
   *
   * It is a third arm rather than a variant of `ready` because the two carry
   * genuinely different things — `ready` is the file, this is a derivative of
   * it — and a viewer that had to check `encoding` before knowing whether
   * `content` meant anything is a viewer that will one day forget to.
   */
  z
    .object({
      status: z.literal('document'),
      target: artifactTargetSchema,
      /** Size of the FILE in bytes. The projection's size is not stated. */
      byteLength: nonnegativeSafeIntegerSchema.max(ARTIFACT_DOCUMENT_MAX_BYTES),
      document: artifactDocumentSchema,
    })
    .strict(),
  /**
   * The file is a document we have a reader for, and the reader REFUSED it — a
   * password-protected workbook, a decompression bomb, a truncated PDF. Kept
   * apart from `refused` above because those reasons are about the CHANNEL's
   * limits and these are about the FILE, and the panel says different things
   * about each. Both offer the escape hatch.
   */
  z
    .object({
      status: z.literal('document_refused'),
      target: artifactTargetSchema,
      reason: artifactDocumentRefusalSchema,
      byteLength: nonnegativeSafeIntegerSchema.nullable(),
    })
    .strict(),
]);
export type ArtifactContent = z.infer<typeof artifactContentSchema>;

/**
 * Why the person cannot open a handed-over file (L5-5b). Each is a different
 * sentence in the panel:
 * - `not_attached`: that message does not carry exactly that version;
 * - `not_granted`: the recipient's read grant is gone (revoked), or never was;
 * - `folder`: a folder version, which the panel does not open yet;
 * - `unavailable`: Worksmith no longer holds the version's bytes intact.
 */
export const handedOverRefusalReasonSchema = z.enum([
  'not_attached',
  'not_granted',
  'folder',
  'unavailable',
]);
export type HandedOverRefusalReason = z.infer<typeof handedOverRefusalReasonSchema>;

const [
  artifactReadySchema,
  artifactRefusedSchema,
  artifactDocumentSchema_,
  artifactDocumentRefusedSchema,
] = artifactContentSchema.options;

/**
 * What the panel gets for a handed-over file: the same content the file panel
 * draws, or a hand-over refusal. The ready arm is NARROWED so the boundary
 * itself refuses an editable hand-over: `editable` is always false and no edit
 * base (`contentHash`) is ever sent, because a handed-over version is not the
 * person's file to save. `target` is the file's registered name; no path is
 * ever sent.
 */
export const handedOverContentSchema = z.discriminatedUnion('status', [
  artifactReadySchema.extend({ editable: z.literal(false), contentHash: z.null() }),
  artifactRefusedSchema,
  artifactDocumentSchema_,
  artifactDocumentRefusedSchema,
  z
    .object({
      status: z.literal('handover_refused'),
      target: artifactTargetSchema,
      reason: handedOverRefusalReasonSchema,
    })
    .strict(),
]);
export type HandedOverContent = z.infer<typeof handedOverContentSchema>;

/**
 * The formats the panel can actually render, keyed by lowercase extension.
 *
 * This is a POLICY table shared by both ends so they cannot disagree: main uses
 * it to decide whether to read at all and how to encode; the renderer receives
 * the resulting `encoding`/`mediaType` and never re-guesses.
 *
 * What is absent matters as much as what is present. SVG is excluded from the
 * image arm on purpose: it is a document, not a bitmap, and it is the one image
 * extension that can carry markup.
 *
 * `.xlsx`, `.docx` and `.pdf` were absent here until W6 for a stated reason —
 * "there is no xlsx, pdf, or docx parser anywhere in this repo". There is now
 * (`@worksmith/documents`), so they join the table under the `document`
 * encoding, which means main parses them and sends a projection rather than
 * bytes. `.pptx` is still absent, deliberately: we have no presentation reader,
 * and the honest answer for one is the open-with/reveal escape hatch that now
 * accompanies every refusal (plan §7 W6 acceptance 3).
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

/**
 * The formats read by a PARSER rather than by a decoder. Their bytes stop in
 * main; the renderer receives the bounded projection.
 */
const DOCUMENT_MEDIA_TYPES: Readonly<Record<string, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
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
  const playable: Readonly<Record<string, string>> = {
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
  };
  if (playable[extension]) return { encoding: 'url', mediaType: playable[extension] as string };
  const document = DOCUMENT_MEDIA_TYPES[extension];
  if (document !== undefined) return { encoding: 'document', mediaType: document };
  return null;
}

/**
 * The file ceiling for this format: bounded projections for documents, small
 * inline text, and larger streamed media with no increase to the IPC cap.
 *
 * Exported so the relay and its tests read the same number the schema does. A
 * second copy of "how big may this be" is how a channel ends up refusing a file
 * its own schema would have accepted.
 */
export function artifactReadLimitFor(path: string): number {
  const media = artifactPreviewMediaFor(path);
  if (media?.encoding === 'document') return ARTIFACT_DOCUMENT_MAX_BYTES;
  if (media?.encoding === 'base64') return ARTIFACT_IMAGE_MAX_BYTES;
  if (media?.encoding === 'url') return ARTIFACT_MEDIA_MAX_BYTES;
  return ARTIFACT_PREVIEW_MAX_BYTES;
}
