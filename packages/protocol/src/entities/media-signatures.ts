import { TRANSCRIPT_LIMITS } from './transcript-message.js';

/**
 * What bytes must PROVE before anything reads them (L6, D-62).
 *
 * This table lived in three places before this file — main's staging service,
 * the utility's import commands, and the attachment protocol handler — each
 * spelling PNG/JPEG/GIF/WEBP/PDF in its own dialect. Three copies of "what a
 * PNG looks like" is three chances for one to drift into accepting bytes the
 * next one refuses, and the channel media plane needs a FOURTH reader for
 * inbound voice. It is spelled once here, for the same reason the extension
 * table beside it is.
 *
 * Every signature below is the container spec's own header, with the reason
 * those exact bytes exist; none of it is a guess about the format. Text formats
 * are deliberately absent: they have no header, so their truth is decodability
 * (UTF-8, fatal), which each call site checks where a decoder exists.
 */

/**
 * What a blob IS on the channel media plane. `voice` and `audio` share codecs
 * and differ only in intent — a voice note is what the platform flagged as one
 * — so a mime below can present as either, and the ceiling table treats them
 * separately.
 */
export type MediaKind = 'image' | 'voice' | 'audio' | 'document';

/**
 * One fixed-position claim about a header, written the way the spec writes it:
 * `ascii` where the spec quotes characters, `bytes` where it quotes octets.
 * `mask` compares only the bits that carry meaning (MP3's frame sync).
 */
export type MediaMagicClause =
  | { readonly offset: number; readonly ascii: string }
  | {
      readonly offset: number;
      readonly bytes: readonly number[];
      readonly mask?: readonly number[];
    };

/**
 * A format matches when ANY variant matches, and a variant matches when ALL of
 * its clauses do. Real containers need both axes: WEBP is RIFF *and* WEBP, GIF
 * is 87a *or* 89a, an MP3 is an ID3 tag *or* a bare frame header.
 */
export interface MediaFormat {
  readonly kinds: readonly MediaKind[];
  readonly variants: readonly (readonly MediaMagicClause[])[];
}

export const MEDIA_SIGNATURES = {
  /**
   * PNG (ISO 15948 §5.2): a high-bit byte so a 7-bit transfer corrupts it,
   * "PNG", then CRLF/EOF/LF so CRLF↔LF mangling is detectable too.
   */
  'image/png': {
    kinds: ['image'],
    variants: [[{ offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }]],
  },
  /**
   * JPEG (ITU T.81 §B.1): SOI (`FFD8`) followed by the `FF` that opens the next
   * marker — three bytes, because `FFD8` alone is two bytes of anything.
   */
  'image/jpeg': { kinds: ['image'], variants: [[{ offset: 0, bytes: [0xff, 0xd8, 0xff] }]] },
  /** GIF (GIF89a spec §17): 3-byte signature + 3-byte version, both versions live. */
  'image/gif': {
    kinds: ['image'],
    variants: [[{ offset: 0, ascii: 'GIF87a' }], [{ offset: 0, ascii: 'GIF89a' }]],
  },
  /**
   * WebP (WebP Container Spec §"RIFF file format"): a RIFF file whose FourCC at
   * byte 8 is `WEBP`; bytes 4..7 are the little-endian chunk size, so they are
   * skipped rather than checked.
   */
  'image/webp': {
    kinds: ['image'],
    variants: [
      [
        { offset: 0, ascii: 'RIFF' },
        { offset: 8, ascii: 'WEBP' },
      ],
    ],
  },
  /**
   * PDF (ISO 32000-1 §7.5.2). At offset 0 only: attachment intake is stricter
   * than `packages/documents`' reader, which tolerates the leading padding some
   * producers emit, because intake decides what a file IS rather than parsing
   * one it already accepted.
   */
  'application/pdf': { kinds: ['document'], variants: [[{ offset: 0, ascii: '%PDF-' }]] },
  /**
   * Ogg (RFC 3533 §6): every page begins with the `OggS` capture pattern. This
   * is what a WhatsApp or Telegram voice note is — Ogg-encapsulated Opus — so
   * it carries both audio kinds.
   */
  'audio/ogg': { kinds: ['voice', 'audio'], variants: [[{ offset: 0, ascii: 'OggS' }]] },
  /**
   * MP3, two lawful openings: an ID3v2 tag (ID3v2.4 §3.1 — the identifier is
   * literally "ID3"), or a bare frame header whose 11-bit sync word is all ones
   * (ISO 11172-3 §2.4.2.3), i.e. `FF` then the top three bits of the next byte.
   * Checked at offset 0 only — scanning for a sync word anywhere would match
   * almost any binary.
   */
  'audio/mpeg': {
    kinds: ['audio'],
    variants: [
      [{ offset: 0, ascii: 'ID3' }],
      [{ offset: 0, bytes: [0xff, 0xe0], mask: [0xff, 0xe0] }],
    ],
  },
  /**
   * M4A / MP4 audio (ISO/IEC 14496-12 §4.3): the File Type Box is a 4-byte size
   * then `ftyp`, so the identifier sits at offset 4 and the major brand at 8.
   * `M4A ` (trailing space) is the audio-only brand; `mp42`/`isom` are what
   * phone recorders emit for the same payload.
   */
  'audio/mp4': {
    kinds: ['voice', 'audio'],
    variants: [
      [
        { offset: 4, ascii: 'ftyp' },
        { offset: 8, ascii: 'M4A ' },
      ],
      [
        { offset: 4, ascii: 'ftyp' },
        { offset: 8, ascii: 'mp42' },
      ],
      [
        { offset: 4, ascii: 'ftyp' },
        { offset: 8, ascii: 'isom' },
      ],
    ],
  },
  /**
   * WAV (Microsoft/IBM Multimedia Programming Interface, RIFF §"WAVE"): the
   * same RIFF container as WebP with `WAVE` at byte 8 — which is exactly why
   * the FourCC must be checked and not just the `RIFF` prefix.
   */
  'audio/wav': {
    kinds: ['audio'],
    variants: [
      [
        { offset: 0, ascii: 'RIFF' },
        { offset: 8, ascii: 'WAVE' },
      ],
    ],
  },
} as const satisfies Readonly<Record<string, MediaFormat>>;

/** Every mime this repo can prove. Nothing else may be read as media. */
export type MediaMimeType = keyof typeof MEDIA_SIGNATURES;

/**
 * The mimes of ONE kind, as a type — so a call site that admits only images
 * gets `'image/png' | 'image/jpeg' | ...` back and cannot be handed an audio
 * mime by a widened caller.
 */
export type MediaMimeTypeOf<K extends MediaKind> = {
  [M in MediaMimeType]: K extends (typeof MEDIA_SIGNATURES)[M]['kinds'][number] ? M : never;
}[MediaMimeType];

function asciiBytes(text: string): readonly number[] {
  return Array.from(text, (character) => character.charCodeAt(0));
}

function clauseMatches(bytes: Uint8Array, clause: MediaMagicClause): boolean {
  const expected = 'ascii' in clause ? asciiBytes(clause.ascii) : clause.bytes;
  const mask = 'ascii' in clause ? undefined : clause.mask;
  return expected.every((byte, index) => {
    const actual = bytes[clause.offset + index];
    // A short read fails rather than passes: the bytes never made the claim.
    if (actual === undefined) return false;
    const bits = mask?.[index] ?? 0xff;
    return (actual & bits) === (byte & bits);
  });
}

/**
 * Whether these bytes are what the declared mime says they are.
 *
 * Comparison is exact per octet. The three call sites this replaced compared
 * `subarray(...).toString('ascii')`, and Node's `ascii` decoder MASKS the high
 * bit — `C7 C9 C6 B8 B7 E1` decodes to "GIF87a" — so bytes that are not a GIF
 * could present as one. Reading octets closes that.
 */
export function matchesMediaSignature(bytes: Uint8Array, mimeType: MediaMimeType): boolean {
  const format: MediaFormat = MEDIA_SIGNATURES[mimeType];
  return format.variants.some((variant) => variant.every((clause) => clauseMatches(bytes, clause)));
}

/**
 * The mime a declared type resolves to, narrowed to the kinds this call site
 * admits — the seam that keeps the audio signatures out of attachment intake,
 * which takes images and documents only.
 *
 * The lookup is EXACT: no lowercasing, no parameter stripping. A transport that
 * receives `audio/ogg; codecs=opus` normalizes at its own boundary, because a
 * verifier that quietly rewrites what it was told is a verifier that can be
 * argued with.
 *
 * `declared` is arbitrary attacker-influenceable text — a manifest field, a
 * webhook's content type — so the lookup is OWN-PROPERTY only. A plain index
 * resolves `constructor`, `toString`, `__proto__` and their five siblings
 * through `Object.prototype` to a value that is not `undefined` and has no
 * `kinds`, which turns this function's contract ("the mime, or `undefined`")
 * into a `TypeError` on eight specific strings.
 */
export function mediaMimeTypeOfKind<K extends MediaKind>(
  declared: string | null | undefined,
  admit: readonly K[]
): MediaMimeTypeOf<K> | undefined {
  if (declared === null || declared === undefined) return undefined;
  if (!Object.hasOwn(MEDIA_SIGNATURES, declared)) return undefined;
  const format = (MEDIA_SIGNATURES as Readonly<Record<string, MediaFormat>>)[declared];
  if (format === undefined) return undefined;
  const admitted = admit.some((kind) => format.kinds.some((candidate) => candidate === kind));
  return admitted ? (declared as MediaMimeTypeOf<K>) : undefined;
}

/**
 * No media of any kind may exceed the durable per-file bound: everything that
 * lands ends up in `message_attachments`/`artifact_versions`, so a transfer
 * larger than that could only ever be refused after the fact.
 */
export const MEDIA_ABSOLUTE_BYTE_CEILING = TRANSCRIPT_LIMITS.attachmentBytes;

/**
 * What each kind may weigh (D-62 §4). Images are held far below the absolute
 * bound because a chat image is single-digit MiB and the ones that are not are
 * screenshots of screenshots; voice and audio get the platform-shaped 16 MiB.
 */
export const MEDIA_BYTE_CEILINGS = {
  image: 5 * 1_024 * 1_024,
  voice: 16 * 1_024 * 1_024,
  audio: 16 * 1_024 * 1_024,
  document: TRANSCRIPT_LIMITS.attachmentBytes,
} as const satisfies Readonly<Record<MediaKind, number>>;

/**
 * Where a platform is STRICTER than the kind above, as data. The effective
 * ceiling is the smallest of (absolute, kind, platform); nothing here widens
 * anything, and every number below is <= its kind's.
 *
 * The keys mirror `channelPlatformSchema` in `@worksmith/channels`, which
 * cannot be imported here (protocol sits below channels).
 */
export const PLATFORM_MEDIA_BYTE_CEILINGS = {
  whatsapp: {
    /** Cloud API image limit is 5 MB decimal — smaller than 5 MiB, so it wins. */
    image: 5_000_000,
    /** Cloud API audio limit, 16 MB decimal. */
    voice: 16_000_000,
    audio: 16_000_000,
    /** The Cloud API allows 100 MB; the durable per-file bound is what binds. */
    document: TRANSCRIPT_LIMITS.attachmentBytes,
  },
  telegram: {
    /** Bot API photos may reach 10 MB; the kind ceiling is stricter. */
    image: MEDIA_BYTE_CEILINGS.image,
    voice: MEDIA_BYTE_CEILINGS.voice,
    audio: MEDIA_BYTE_CEILINGS.audio,
    /** `getFile` refuses to serve anything past 20 MB, so nothing larger arrives. */
    document: 20_000_000,
  },
} as const satisfies Readonly<Record<string, Readonly<Record<MediaKind, number>>>>;

/** The platforms with a ceiling row of their own. */
export type MediaPlatform = keyof typeof PLATFORM_MEDIA_BYTE_CEILINGS;

/**
 * The most bytes this kind may weigh, on this platform if one is named.
 *
 * The `min` lives HERE and not at each ingest/egress site for the same reason
 * the signature table does: three call sites each writing their own
 * `Math.min(absolute, kind, platform)` is three chances for one to forget a
 * term, and the term most easily forgotten is the absolute bound — the only one
 * whose breach cannot be refused politely, because the row is already written.
 * A platform without a row of its own is not stricter than its kind.
 */
export function mediaByteCeiling(kind: MediaKind, platform?: MediaPlatform): number {
  const platformCeiling =
    platform === undefined
      ? MEDIA_ABSOLUTE_BYTE_CEILING
      : PLATFORM_MEDIA_BYTE_CEILINGS[platform][kind];
  return Math.min(MEDIA_ABSOLUTE_BYTE_CEILING, MEDIA_BYTE_CEILINGS[kind], platformCeiling);
}
