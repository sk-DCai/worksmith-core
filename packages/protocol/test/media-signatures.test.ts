import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_EXTENSIONS,
  ATTACHMENT_FORMATS,
  MEDIA_ABSOLUTE_BYTE_CEILING,
  MEDIA_BYTE_CEILINGS,
  MEDIA_SIGNATURES,
  type MediaKind,
  type MediaMimeType,
  type MediaPlatform,
  matchesMediaSignature,
  mediaByteCeiling,
  mediaMimeTypeOfKind,
  PLATFORM_MEDIA_BYTE_CEILINGS,
  TRANSCRIPT_LIMITS,
} from '../src/index.js';

function ascii(text: string): number[] {
  return Array.from(text, (character) => character.charCodeAt(0));
}

/**
 * One lawful header per variant, cut to EXACTLY the bytes the signature claims.
 *
 * Minimal is what makes the truncation leg honest: a sample padded out to a
 * plausible file length would still match after a byte is dropped, and the test
 * would pass while proving nothing.
 */
const CASES: readonly {
  readonly label: string;
  readonly mimeType: MediaMimeType;
  readonly header: readonly number[];
}[] = [
  { label: 'PNG', mimeType: 'image/png', header: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { label: 'JPEG', mimeType: 'image/jpeg', header: [0xff, 0xd8, 0xff] },
  { label: 'GIF87a', mimeType: 'image/gif', header: ascii('GIF87a') },
  { label: 'GIF89a', mimeType: 'image/gif', header: ascii('GIF89a') },
  // Bytes 4..7 are the RIFF chunk size, which carries no signature meaning.
  {
    label: 'WEBP',
    mimeType: 'image/webp',
    header: [...ascii('RIFF'), 4, 3, 2, 1, ...ascii('WEBP')],
  },
  { label: 'PDF', mimeType: 'application/pdf', header: ascii('%PDF-') },
  { label: 'Ogg', mimeType: 'audio/ogg', header: ascii('OggS') },
  { label: 'MP3 (ID3v2 tag)', mimeType: 'audio/mpeg', header: ascii('ID3') },
  // 0xfb is a real frame's second byte: the top three bits complete the sync.
  { label: 'MP3 (bare frame sync)', mimeType: 'audio/mpeg', header: [0xff, 0xfb] },
  { label: 'M4A', mimeType: 'audio/mp4', header: [0, 0, 0, 32, ...ascii('ftypM4A ')] },
  { label: 'MP4 (mp42 brand)', mimeType: 'audio/mp4', header: [0, 0, 0, 32, ...ascii('ftypmp42')] },
  { label: 'MP4 (isom brand)', mimeType: 'audio/mp4', header: [0, 0, 0, 32, ...ascii('ftypisom')] },
  { label: 'WAV', mimeType: 'audio/wav', header: [...ascii('RIFF'), 4, 3, 2, 1, ...ascii('WAVE')] },
];

describe('the shared media signature table', () => {
  for (const { label, mimeType, header } of CASES) {
    describe(label, () => {
      it('accepts the header the container spec defines', () => {
        expect(matchesMediaSignature(Uint8Array.from(header), mimeType)).toBe(true);
      });

      it('accepts it with a real payload behind it', () => {
        const file = Uint8Array.from([...header, ...new Array(512).fill(0x5a)]);
        expect(matchesMediaSignature(file, mimeType)).toBe(true);
      });

      it('refuses it one byte short', () => {
        const truncated = Uint8Array.from(header.slice(0, header.length - 1));
        expect(matchesMediaSignature(truncated, mimeType)).toBe(false);
      });

      it('refuses it shifted off its offset', () => {
        expect(matchesMediaSignature(Uint8Array.from([0x00, ...header]), mimeType)).toBe(false);
      });

      it('refuses empty bytes', () => {
        expect(matchesMediaSignature(new Uint8Array(0), mimeType)).toBe(false);
      });

      it('refuses it under every other declared mime', () => {
        const others = (Object.keys(MEDIA_SIGNATURES) as MediaMimeType[]).filter(
          (candidate) => candidate !== mimeType
        );
        for (const other of others) {
          expect(
            matchesMediaSignature(Uint8Array.from(header), other),
            `${label} must not pass as ${other}`
          ).toBe(false);
        }
      });
    });
  }

  /**
   * The three call sites this table replaced compared
   * `subarray(...).toString('ascii')`, and Node's `ascii` decoder drops the high
   * bit — so these six bytes decoded to 'GIF87a' and walked past all three.
   */
  it('refuses bytes that only look like a signature once the high bit is dropped', () => {
    const highBitGif = ascii('GIF87a').map((byte) => byte | 0x80);
    // Exactly the fold Node's `ascii` decoder performs: these are NOT 'GIF87a',
    // but every one of them becomes it once bit 7 is discarded.
    expect(highBitGif).not.toEqual(ascii('GIF87a'));
    expect(highBitGif.map((byte) => byte & 0x7f)).toEqual(ascii('GIF87a'));
    expect(matchesMediaSignature(Uint8Array.from(highBitGif), 'image/gif')).toBe(false);
  });

  it('masks only the bits the MP3 frame sync actually claims', () => {
    // 0xe0 sets the three sync bits; 0xc0 leaves one clear, so it is not a frame.
    expect(matchesMediaSignature(Uint8Array.from([0xff, 0xe0]), 'audio/mpeg')).toBe(true);
    expect(matchesMediaSignature(Uint8Array.from([0xff, 0xc0]), 'audio/mpeg')).toBe(false);
  });

  it('covers every signature variant in the table with a case', () => {
    const variants = Object.values(MEDIA_SIGNATURES).reduce(
      (total, format) => total + format.variants.length,
      0
    );
    expect(CASES).toHaveLength(variants);
  });
});

describe('narrowing a declared mime to the kinds a call site admits', () => {
  it('returns the mime when the kind is admitted', () => {
    expect(mediaMimeTypeOfKind('image/png', ['image'])).toBe('image/png');
    expect(mediaMimeTypeOfKind('application/pdf', ['image', 'document'])).toBe('application/pdf');
    expect(mediaMimeTypeOfKind('audio/ogg', ['voice'])).toBe('audio/ogg');
  });

  it('refuses a provable mime whose kind this call site does not admit', () => {
    expect(mediaMimeTypeOfKind('application/pdf', ['image'])).toBeUndefined();
    expect(mediaMimeTypeOfKind('image/png', ['document'])).toBeUndefined();
    // WAV is `audio` only: nothing flags a .wav upload as a voice note.
    expect(mediaMimeTypeOfKind('audio/wav', ['voice'])).toBeUndefined();
    expect(mediaMimeTypeOfKind('audio/mpeg', ['voice'])).toBeUndefined();
  });

  it('refuses a mime the table cannot prove, and an absent one', () => {
    expect(mediaMimeTypeOfKind('image/svg+xml', ['image'])).toBeUndefined();
    expect(mediaMimeTypeOfKind('text/plain', ['document'])).toBeUndefined();
    expect(mediaMimeTypeOfKind('', ['image'])).toBeUndefined();
    expect(mediaMimeTypeOfKind(null, ['image'])).toBeUndefined();
    expect(mediaMimeTypeOfKind(undefined, ['image'])).toBeUndefined();
  });

  /**
   * `declared` is arbitrary text — a manifest field, a webhook content type — so
   * the eight names every object literal inherits have to answer `undefined`
   * like any other unknown mime. A plain index resolves them through
   * `Object.prototype` to a value that is not `undefined` and has no `kinds`,
   * which turns a documented `undefined` into a `TypeError`.
   */
  it('refuses the names every object inherits, rather than throwing on them', () => {
    const inherited = [
      'constructor',
      '__proto__',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      'toLocaleString',
      'propertyIsEnumerable',
    ];
    for (const name of inherited) {
      expect(mediaMimeTypeOfKind(name, ['image', 'document']), name).toBeUndefined();
    }
  });

  /** A verifier that rewrites what it was told is a verifier that can be argued with. */
  it('matches exactly, without casing or parameter forgiveness', () => {
    expect(mediaMimeTypeOfKind('IMAGE/PNG', ['image'])).toBeUndefined();
    expect(mediaMimeTypeOfKind('Image/Png', ['image'])).toBeUndefined();
    expect(mediaMimeTypeOfKind('audio/ogg; codecs=opus', ['voice'])).toBeUndefined();
    expect(mediaMimeTypeOfKind(' image/png', ['image'])).toBeUndefined();
  });

  /**
   * The contract that keeps this PR dormant: attachment intake admits images and
   * documents, so the audio rows added for the channel media plane cannot widen
   * what a person is able to attach today.
   */
  it('keeps every audio signature out of the attachment intake admit set', () => {
    const intake = ['image', 'document'] as const;
    for (const mimeType of Object.keys(MEDIA_SIGNATURES) as MediaMimeType[]) {
      const audioOnly = MEDIA_SIGNATURES[mimeType].kinds.every(
        (kind) => kind === 'voice' || kind === 'audio'
      );
      if (!audioOnly) continue;
      expect(mediaMimeTypeOfKind(mimeType, intake), `${mimeType} must stay out`).toBeUndefined();
    }
  });
});

describe('the consolidation itself', () => {
  /**
   * The drift this module exists to end: an extension the composer accepts whose
   * mime the verifier cannot prove is a send that vanishes at intake.
   */
  it('can prove every non-text format the attachment table accepts', () => {
    const provable = new Set<string>(Object.keys(MEDIA_SIGNATURES));
    for (const extension of ATTACHMENT_EXTENSIONS) {
      const format = ATTACHMENT_FORMATS[extension];
      if (format.kind === 'text') continue;
      expect(provable.has(format.mimeType), `${extension} is unprovable`).toBe(true);
    }
  });

  it('gives every media kind at least one signature it can be proved by', () => {
    for (const kind of Object.keys(MEDIA_BYTE_CEILINGS) as MediaKind[]) {
      const proved = (Object.keys(MEDIA_SIGNATURES) as MediaMimeType[]).some((mimeType) =>
        MEDIA_SIGNATURES[mimeType].kinds.some((candidate) => candidate === kind)
      );
      expect(proved, `${kind} has no signature`).toBe(true);
    }
  });
});

describe('the media byte ceilings', () => {
  it('holds the absolute bound at the durable per-file limit', () => {
    expect(MEDIA_ABSOLUTE_BYTE_CEILING).toBe(TRANSCRIPT_LIMITS.attachmentBytes);
    expect(MEDIA_ABSOLUTE_BYTE_CEILING).toBe(25 * 1_024 * 1_024);
  });

  it('carries the per-kind numbers the design ratified', () => {
    expect(MEDIA_BYTE_CEILINGS).toEqual({
      image: 5 * 1_024 * 1_024,
      voice: 16 * 1_024 * 1_024,
      audio: 16 * 1_024 * 1_024,
      document: 25 * 1_024 * 1_024,
    });
  });

  it('never lets a kind ceiling exceed the absolute bound', () => {
    for (const [kind, ceiling] of Object.entries(MEDIA_BYTE_CEILINGS)) {
      expect(ceiling, `${kind} exceeds the absolute bound`).toBeLessThanOrEqual(
        MEDIA_ABSOLUTE_BYTE_CEILING
      );
    }
  });

  /** The platform table narrows and never widens — the comment above it says so. */
  it('never lets a platform row widen its kind', () => {
    for (const [platform, row] of Object.entries(PLATFORM_MEDIA_BYTE_CEILINGS)) {
      for (const [kind, ceiling] of Object.entries(row)) {
        expect(ceiling, `${platform}.${kind} widens its kind`).toBeLessThanOrEqual(
          MEDIA_BYTE_CEILINGS[kind as MediaKind]
        );
      }
    }
  });

  it('resolves the kind ceiling when no platform is named', () => {
    expect(mediaByteCeiling('image')).toBe(5 * 1_024 * 1_024);
    expect(mediaByteCeiling('voice')).toBe(16 * 1_024 * 1_024);
    expect(mediaByteCeiling('document')).toBe(MEDIA_ABSOLUTE_BYTE_CEILING);
  });

  it('takes the stricter number when a platform is named', () => {
    // 5 MB decimal is smaller than 5 MiB, so WhatsApp's own limit wins.
    expect(mediaByteCeiling('image', 'whatsapp')).toBe(5_000_000);
    expect(mediaByteCeiling('voice', 'whatsapp')).toBe(16_000_000);
    // getFile refuses past 20 MB, so nothing larger ever arrives from Telegram.
    expect(mediaByteCeiling('document', 'telegram')).toBe(20_000_000);
    // Telegram photos may reach 10 MB, but the kind ceiling is stricter.
    expect(mediaByteCeiling('image', 'telegram')).toBe(MEDIA_BYTE_CEILINGS.image);
  });

  it('stays within every bound for each kind and platform', () => {
    const platforms = Object.keys(PLATFORM_MEDIA_BYTE_CEILINGS) as MediaPlatform[];
    for (const kind of Object.keys(MEDIA_BYTE_CEILINGS) as MediaKind[]) {
      for (const platform of platforms) {
        const ceiling = mediaByteCeiling(kind, platform);
        expect(ceiling).toBeGreaterThan(0);
        expect(ceiling).toBeLessThanOrEqual(MEDIA_BYTE_CEILINGS[kind]);
        expect(ceiling).toBeLessThanOrEqual(MEDIA_ABSOLUTE_BYTE_CEILING);
      }
    }
  });
});
