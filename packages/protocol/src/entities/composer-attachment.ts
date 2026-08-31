import { z } from 'zod';
import { nonnegativeSafeIntegerSchema } from './common.js';
import { TRANSCRIPT_LIMITS, type TranscriptAttachment } from './transcript-message.js';

/**
 * What a person can put in a draft, and the ONE table that says what each
 * format becomes (L1 B2).
 *
 * The durable manifest (`transcriptAttachmentSchema`) already spells what an
 * attachment IS once it is stored: content-addressed and denormalized beside
 * the message. The composer intentionally admits only its existing image,
 * document and text subset; channel-owned audio enters through a trusted rail,
 * never this public intake.
 *
 * What did not exist is the vocabulary for the step before
 * that — the composer's own three kinds, one of which (`text-blob`) has no file
 * behind it at all, because it was pasted.
 *
 * The extension table lived in four places before this file (the composer's
 * accept list, main's staging service, the utility's import commands, and the
 * picker's `accept` attribute). Four copies of "what Worksmith accepts" is four
 * chances for the composer to hold a file the importer then refuses, which the
 * person experiences as a send that vanishes. It is spelled once, here, for the
 * same reason the append-key vocabulary is.
 */

/** The composer's kinds. `text-blob` is pasted text with no file behind it. */
export const composerAttachmentKindSchema = z.enum(['image', 'text-blob', 'file']);
export type ComposerAttachmentKind = z.infer<typeof composerAttachmentKindSchema>;

/**
 * Extension → what it becomes durably. Bytes are ALWAYS content-addressed on
 * disk (`artifact_versions.path`, hashed); nothing here ever inlines content
 * into a row, so the numbers below bound one IPC hop, not storage.
 */
export const ATTACHMENT_FORMATS = {
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.pdf': { kind: 'pdf', mimeType: 'application/pdf' },
  '.txt': { kind: 'text', mimeType: 'text/plain' },
  '.md': { kind: 'text', mimeType: 'text/markdown' },
  '.csv': { kind: 'text', mimeType: 'text/csv' },
  '.json': { kind: 'text', mimeType: 'application/json' },
  '.yaml': { kind: 'text', mimeType: 'application/yaml' },
  '.yml': { kind: 'text', mimeType: 'application/yaml' },
  '.xml': { kind: 'text', mimeType: 'application/xml' },
  '.log': { kind: 'text', mimeType: 'text/plain' },
} as const satisfies Readonly<
  Record<string, { readonly kind: TranscriptAttachment['kind']; readonly mimeType: string }>
>;

export type AttachmentExtension = keyof typeof ATTACHMENT_FORMATS;
export type AttachmentFormat = (typeof ATTACHMENT_FORMATS)[AttachmentExtension];

export const ATTACHMENT_EXTENSIONS = Object.keys(
  ATTACHMENT_FORMATS
) as readonly AttachmentExtension[];

/** The `accept` attribute for a file picker, derived from the one table above. */
export const ATTACHMENT_ACCEPT = ATTACHMENT_EXTENSIONS.join(',');

/** The name a paste of long text is filed under — a real `.txt`, so one path serves both. */
export const PASTED_TEXT_ATTACHMENT_NAME = 'Pasted text.txt';

/** The name a clipboard image is filed under. PNG is what every platform hands over. */
export const PASTED_IMAGE_ATTACHMENT_NAME = 'Pasted image.png';

export const COMPOSER_ATTACHMENT_LIMITS = {
  /**
   * Bytes ONE clipboard payload may carry across the renderer→main hop. Lower
   * than the 25 MiB durable per-file bound on purpose: a paste is a copy in
   * memory, base64 inflates it by a third, and a screenshot is single-digit MiB.
   * A dropped FILE still gets the full 25 MiB — it travels as a path, not bytes.
   */
  inlineBytes: 10 * 1_024 * 1_024,
  /**
   * Characters of pasted text above which the paste becomes a chip instead of
   * inline text (ChatGPT/Grok behavior; lanes doc L1a).
   */
  pastedTextThreshold: 1_500,
  nameCharacters: 255,
} as const;

/** Base64 is 4 characters per 3 bytes, plus padding. */
const inlineBase64Ceiling = Math.ceil(COMPOSER_ATTACHMENT_LIMITS.inlineBytes / 3) * 4 + 4;

const UNSAFE_NAME_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{2028}\u{2029}/\\]/gu;

/**
 * A name safe to render and safe to write (verification A4).
 *
 * Three separate hazards, one pass: bidi overrides (`U+202E` turns
 * `😀‮gnp.exe` into something that reads as `.png` in every list), path
 * separators and traversal (`../`), and control characters that break a row's
 * layout. The extension survives the length clamp because it is what decides
 * the format — a 300-character name truncated head-first would lose it.
 */
export function sanitizeAttachmentName(raw: string, fallback = 'attachment'): string {
  // Whitespace collapses FIRST: a newline is a control character, and stripping
  // it before collapsing would silently join two words into one name.
  const stripped = raw.replaceAll(/\s+/gu, ' ').replaceAll(UNSAFE_NAME_CHARACTERS, '').trim();
  if (stripped.length === 0 || stripped === '.' || stripped === '..') return fallback;
  if (stripped.length <= COMPOSER_ATTACHMENT_LIMITS.nameCharacters) return stripped;
  const dot = stripped.lastIndexOf('.');
  const extension = dot > 0 && stripped.length - dot <= 12 ? stripped.slice(dot) : '';
  return (
    stripped.slice(0, COMPOSER_ATTACHMENT_LIMITS.nameCharacters - extension.length) + extension
  );
}

/**
 * The format a lowercased extension (dot included) resolves to, or `undefined`
 * when Worksmith does not accept it. The union it returns keeps the literal
 * `kind`/`mimeType` of the one table, so a caller that has already excluded
 * text is left holding only mimes the shared signature table can prove.
 *
 * A caller holding a PATH must take its extension with `extname` first: the
 * last dot of `/photos/v1.2/note` is not an extension.
 *
 * Own-property only. `attachmentFormatForName` could rely on its argument
 * carrying a leading dot; this one takes whatever a caller has, and a plain
 * index would hand back `Object.prototype.constructor` for the extension
 * `constructor` — a function returned from a signature that promises a format.
 */
export function attachmentFormatForExtension(extension: string): AttachmentFormat | undefined {
  if (!Object.hasOwn(ATTACHMENT_FORMATS, extension)) return undefined;
  return (ATTACHMENT_FORMATS as Readonly<Record<string, AttachmentFormat>>)[extension];
}

/** The format a name resolves to, or `undefined` when Worksmith does not accept it. */
export function attachmentFormatForName(name: string): AttachmentFormat | undefined {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return attachmentFormatForExtension(name.slice(dot).toLowerCase());
}

/**
 * The extension Worksmith files a declared MIME type under, or `undefined` when
 * it accepts none — the answer for a clipboard payload whose NAME says nothing
 * (`image.` prefixed, or empty). It is a reverse read of the one table above, so
 * a type that is not in it can never be given an extension that is: inventing
 * one is how `image.svg` became `Pasted file.txt` and walked past the allowlist.
 * Where a type has several extensions the table's first wins (`.jpg`, `.txt`).
 */
export function attachmentExtensionForMimeType(mimeType: string): AttachmentExtension | undefined {
  const normalized = mimeType.trim().toLowerCase();
  if (normalized.length === 0) return undefined;
  return ATTACHMENT_EXTENSIONS.find(
    (extension) => ATTACHMENT_FORMATS[extension].mimeType === normalized
  );
}

/** The size a person reads. Bytes are meaningless at a glance; KiB/MiB are not.
 *  ONE formatter, beside the rest of the shared attachment vocabulary: a chip
 *  and the sent-message card describing the same file differently is a bug. */
export function attachmentSizeLabel(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KiB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MiB`;
}

/**
 * The composer kind a name presents as. `text-blob` is not derivable from a
 * name — it is what the CLIPBOARD said — so it is the caller's to assert; this
 * answers for everything that arrived as a file.
 */
export function composerAttachmentKindForName(name: string): ComposerAttachmentKind | undefined {
  const format = attachmentFormatForName(name);
  if (format === undefined) return undefined;
  return format.kind === 'image' ? 'image' : 'file';
}

/**
 * One clipboard payload on its way to main.
 *
 * `name` decides the format, exactly as a dropped file's name does, so pasted
 * bytes and dropped bytes take ONE validation path instead of two. Main
 * sanitizes again on arrival: this schema bounds a renderer, it does not trust
 * one.
 */
export const inlineAttachmentSchema = z
  .object({
    name: z.string().min(1).max(COMPOSER_ATTACHMENT_LIMITS.nameCharacters),
    base64: z.string().min(1).max(inlineBase64Ceiling),
  })
  .strict()
  .readonly();
export type InlineAttachment = z.infer<typeof inlineAttachmentSchema>;

/**
 * One attachment the composer is HOLDING, before send.
 *
 * The `handle` is the main-issued file capability; the composer never holds
 * bytes or a path. `previewText` exists only for a pasted blob, so its chip can
 * open to what it contains without a round trip.
 */
export const composerAttachmentDraftSchema = z
  .object({
    handle: z.string().min(32).max(128),
    kind: composerAttachmentKindSchema,
    name: z.string().min(1).max(COMPOSER_ATTACHMENT_LIMITS.nameCharacters),
    bytes: nonnegativeSafeIntegerSchema.max(TRANSCRIPT_LIMITS.attachmentBytes),
    previewText: z.string().max(TRANSCRIPT_LIMITS.bodyBytes).optional(),
  })
  .strict()
  .readonly();
export type ComposerAttachmentDraft = z.infer<typeof composerAttachmentDraftSchema>;

export type ComposerAttachmentRejection = { readonly reason: string } | null;

/**
 * Why ONE candidate cannot be attached, or `null` when it can — checked before
 * a capability is issued, so a file the composer would refuse is never read.
 */
export function composerAttachmentRejection(candidate: {
  readonly name: string;
  readonly bytes: number;
  readonly inline?: boolean;
}): ComposerAttachmentRejection {
  if (attachmentFormatForName(candidate.name) === undefined) {
    return { reason: `${candidate.name} is not an image, PDF, or supported text file.` };
  }
  if (candidate.inline === true && candidate.bytes > COMPOSER_ATTACHMENT_LIMITS.inlineBytes) {
    return { reason: `${candidate.name} is larger than 10 MiB. Attach it as a file instead.` };
  }
  if (candidate.bytes > TRANSCRIPT_LIMITS.attachmentBytes) {
    return { reason: `${candidate.name} is larger than 25 MiB.` };
  }
  return null;
}

/**
 * Whether a paste of this length belongs in a chip rather than in the box.
 * One number, so the composer and any test of it cannot disagree.
 */
export function pastedTextBelongsInAttachment(text: string): boolean {
  return text.length > COMPOSER_ATTACHMENT_LIMITS.pastedTextThreshold;
}
