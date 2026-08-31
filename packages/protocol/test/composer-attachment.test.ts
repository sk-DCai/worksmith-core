import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_ACCEPT,
  ATTACHMENT_FORMATS,
  attachmentExtensionForMimeType,
  attachmentFormatForExtension,
  attachmentFormatForName,
  attachmentSizeLabel,
  COMPOSER_ATTACHMENT_LIMITS,
  composerAttachmentDraftSchema,
  composerAttachmentKindForName,
  composerAttachmentRejection,
  inlineAttachmentSchema,
  PASTED_IMAGE_ATTACHMENT_NAME,
  PASTED_TEXT_ATTACHMENT_NAME,
  pastedTextBelongsInAttachment,
  sanitizeAttachmentName,
  TRANSCRIPT_LIMITS,
} from '../src/index.js';

describe('the attachment format table', () => {
  it('resolves a name to the kind and mime the importer will file it under', () => {
    expect(attachmentFormatForName('shot.PNG')).toEqual({ kind: 'image', mimeType: 'image/png' });
    expect(attachmentFormatForName('notes.md')).toEqual({
      kind: 'text',
      mimeType: 'text/markdown',
    });
    expect(attachmentFormatForName('report.pdf')).toEqual({
      kind: 'pdf',
      mimeType: 'application/pdf',
    });
  });

  it('refuses a name with no extension, a bare dotfile, or an unlisted format', () => {
    expect(attachmentFormatForName('README')).toBeUndefined();
    expect(attachmentFormatForName('.env')).toBeUndefined();
    expect(attachmentFormatForName('payload.svg')).toBeUndefined();
    expect(attachmentFormatForName('voice-note.mp3')).toBeUndefined();
    expect(attachmentFormatForName('installer.exe')).toBeUndefined();
  });

  it('resolves a bare extension, and refuses the names every object inherits', () => {
    expect(attachmentFormatForExtension('.png')).toEqual({ kind: 'image', mimeType: 'image/png' });
    expect(attachmentFormatForExtension('.svg')).toBeUndefined();
    // Unlike `attachmentFormatForName`, this one takes whatever a caller has —
    // no leading dot is guaranteed — so a plain index would hand back
    // `Object.prototype.constructor` from a signature that promises a format.
    for (const inherited of ['constructor', '__proto__', 'toString', 'valueOf']) {
      expect(attachmentFormatForExtension(inherited), inherited).toBeUndefined();
    }
  });

  it('names both paste targets in a format the table already accepts', () => {
    expect(attachmentFormatForName(PASTED_TEXT_ATTACHMENT_NAME)?.kind).toBe('text');
    expect(attachmentFormatForName(PASTED_IMAGE_ATTACHMENT_NAME)?.kind).toBe('image');
  });

  it('derives the picker accept list from the one table', () => {
    expect(ATTACHMENT_ACCEPT.split(',').sort()).toEqual(Object.keys(ATTACHMENT_FORMATS).sort());
  });

  it('maps a durable kind back to the composer kind a chip renders', () => {
    expect(composerAttachmentKindForName('shot.png')).toBe('image');
    expect(composerAttachmentKindForName('report.pdf')).toBe('file');
    expect(composerAttachmentKindForName('notes.txt')).toBe('file');
    expect(composerAttachmentKindForName('payload.svg')).toBeUndefined();
  });

  /**
   * The clipboard often names a payload only `image.` — the extension has to
   * come from its declared type. A type the table does not carry gets NO
   * extension, because inventing one is how an SVG walked past the allowlist as
   * `Pasted file.txt`.
   */
  it('reads the table backwards for a clipboard payload the name says nothing about', () => {
    expect(attachmentExtensionForMimeType('image/png')).toBe('.png');
    expect(attachmentExtensionForMimeType('APPLICATION/PDF')).toBe('.pdf');
    expect(attachmentExtensionForMimeType('image/jpeg')).toBe('.jpg');
    expect(attachmentExtensionForMimeType('image/svg+xml')).toBeUndefined();
    expect(attachmentExtensionForMimeType('')).toBeUndefined();
  });
});

describe('the size label', () => {
  it('is ONE formatter, so a chip and a sent card cannot disagree', () => {
    expect(attachmentSizeLabel(512)).toBe('512 B');
    expect(attachmentSizeLabel(12_600)).toBe('12.3 KiB');
    expect(attachmentSizeLabel(3 * 1_024 * 1_024)).toBe('3.0 MiB');
  });
});

describe('attachment name sanitizing', () => {
  it('strips the RTL override that disguises an extension', () => {
    // U+202E makes "gnp.exe" render as "exe.png" in a file list.
    expect(sanitizeAttachmentName('\u{1F600}‮gnp.exe')).toBe('\u{1F600}gnp.exe');
  });

  it('strips path separators and traversal so a name cannot address a directory', () => {
    expect(sanitizeAttachmentName('../../etc/passwd.txt')).toBe('....etcpasswd.txt');
    expect(sanitizeAttachmentName('a\\b.png')).toBe('ab.png');
  });

  it('strips control characters and collapses whitespace', () => {
    expect(sanitizeAttachmentName('two\u0000lines\nhere.txt')).toBe('twolines here.txt');
  });

  it('clamps a 300-character name while keeping the extension', () => {
    const name = `${'a'.repeat(300)}.png`;
    const sanitized = sanitizeAttachmentName(name);
    expect(sanitized.length).toBe(COMPOSER_ATTACHMENT_LIMITS.nameCharacters);
    expect(sanitized.endsWith('.png')).toBe(true);
  });

  it('falls back rather than answering an empty or dot-only name', () => {
    expect(sanitizeAttachmentName('‮​')).toBe('attachment');
    expect(sanitizeAttachmentName('..')).toBe('attachment');
  });
});

describe('what the composer refuses', () => {
  it('accepts a supported file inside the durable per-file bound', () => {
    expect(composerAttachmentRejection({ name: 'shot.png', bytes: 1_024 })).toBeNull();
  });

  it('refuses an unsupported format before any capability is issued', () => {
    expect(composerAttachmentRejection({ name: 'payload.svg', bytes: 10 })?.reason).toContain(
      'not an image'
    );
  });

  it('bounds a pasted payload lower than a dropped file', () => {
    const bytes = COMPOSER_ATTACHMENT_LIMITS.inlineBytes + 1;
    expect(composerAttachmentRejection({ name: 'Pasted image.png', bytes, inline: true })).not.toBe(
      null
    );
    // The same size arriving as a real file is still inside the 25 MiB bound.
    expect(composerAttachmentRejection({ name: 'shot.png', bytes })).toBeNull();
  });

  it('refuses anything past the durable per-file bound however it arrived', () => {
    const bytes = TRANSCRIPT_LIMITS.attachmentBytes + 1;
    expect(composerAttachmentRejection({ name: 'shot.png', bytes })?.reason).toContain('25 MiB');
  });
});

describe('the paste threshold', () => {
  it('keeps a short paste inline and turns a long one into a chip', () => {
    expect(pastedTextBelongsInAttachment('a'.repeat(100))).toBe(false);
    expect(
      pastedTextBelongsInAttachment('a'.repeat(COMPOSER_ATTACHMENT_LIMITS.pastedTextThreshold))
    ).toBe(false);
    expect(
      pastedTextBelongsInAttachment('a'.repeat(COMPOSER_ATTACHMENT_LIMITS.pastedTextThreshold + 1))
    ).toBe(true);
  });
});

describe('the inline payload schema', () => {
  it('accepts a bounded clipboard payload', () => {
    const parsed = inlineAttachmentSchema.parse({ name: 'Pasted image.png', base64: 'aGk=' });
    expect(parsed.name).toBe('Pasted image.png');
  });

  it('refuses an unknown field, so a renderer cannot smuggle a path', () => {
    expect(
      inlineAttachmentSchema.safeParse({
        name: 'Pasted image.png',
        base64: 'aGk=',
        sourcePath: '/etc/passwd',
      }).success
    ).toBe(false);
  });

  it('refuses a payload past the inline bound before it is decoded', () => {
    const base64 = 'A'.repeat(Math.ceil(COMPOSER_ATTACHMENT_LIMITS.inlineBytes / 3) * 4 + 8);
    expect(inlineAttachmentSchema.safeParse({ name: 'Pasted image.png', base64 }).success).toBe(
      false
    );
  });
});

describe('the composer draft schema', () => {
  const draft = {
    handle: 'h'.repeat(43),
    kind: 'text-blob',
    name: PASTED_TEXT_ATTACHMENT_NAME,
    bytes: 4_096,
  } as const;

  it('accepts a pasted blob carrying its own preview text', () => {
    const parsed = composerAttachmentDraftSchema.parse({ ...draft, previewText: 'hello' });
    expect(parsed.kind).toBe('text-blob');
    expect(parsed.previewText).toBe('hello');
  });

  it('refuses a handle too short to be a capability', () => {
    expect(composerAttachmentDraftSchema.safeParse({ ...draft, handle: 'short' }).success).toBe(
      false
    );
  });

  it('refuses bytes past the durable per-file bound', () => {
    expect(
      composerAttachmentDraftSchema.safeParse({
        ...draft,
        bytes: TRANSCRIPT_LIMITS.attachmentBytes + 1,
      }).success
    ).toBe(false);
  });
});
