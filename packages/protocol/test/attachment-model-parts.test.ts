import { describe, expect, it } from 'vitest';
import {
  attachmentMimeKind,
  encodeAttachmentForModel,
  encodeUserContentForModel,
  type LoadedAttachment,
  type ModelAttachmentCapabilities,
} from '../src/index.js';

const VISION: ModelAttachmentCapabilities = { image: true, file: true, audio: true };
const TEXT_ONLY: ModelAttachmentCapabilities = { image: false, file: false, audio: false };

const png = (): LoadedAttachment => ({
  artifactId: 'attachment-0123456789abcdef',
  name: 'Pasted image.png',
  mimeType: 'image/png',
  data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
});

const pdf = (): LoadedAttachment => ({
  artifactId: 'attachment-fedcba9876543210',
  name: 'report.pdf',
  mimeType: 'application/pdf',
  data: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
});

describe('mime classification', () => {
  it('separates the three things a transport treats differently', () => {
    expect(attachmentMimeKind('image/png')).toBe('image');
    expect(attachmentMimeKind('application/pdf')).toBe('file');
    expect(attachmentMimeKind('text/markdown')).toBe('file');
    expect(attachmentMimeKind('audio/mpeg')).toBe('audio');
    expect(attachmentMimeKind(null)).toBe('other');
  });
});

describe('encoding one attachment', () => {
  it('gives a vision model the image bytes and its media type', () => {
    const part = encodeAttachmentForModel(png(), VISION);
    expect(part).toEqual({
      type: 'image',
      image: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      mediaType: 'image/png',
    });
  });

  it('gives a file-capable model the bytes, the media type and the filename', () => {
    expect(encodeAttachmentForModel(pdf(), VISION)).toEqual({
      type: 'file',
      data: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      mediaType: 'application/pdf',
      filename: 'report.pdf',
    });
  });

  it('sends a textual attachment as named text even to a vision model', () => {
    const part = encodeAttachmentForModel(
      { artifactId: 'a-1', name: 'notes.md', mimeType: 'text/markdown', text: '# Title' },
      VISION
    );
    expect(part).toEqual({ type: 'text', text: 'Attached file notes.md:\n# Title' });
  });

  it('DISCLOSES rather than drops an image a text-only model cannot read', () => {
    const part = encodeAttachmentForModel(png(), TEXT_ONLY);
    expect(part.type).toBe('text');
    expect(part.type === 'text' && part.text).toBe(
      'A file is attached: Pasted image.png (fileId: attachment-0123456789abcdef).'
    );
  });

  it('discloses an attachment whose bytes failed to load rather than sending empty content', () => {
    const part = encodeAttachmentForModel(
      { artifactId: 'a-2', name: 'gone.png', mimeType: 'image/png' },
      VISION
    );
    expect(part.type).toBe('text');
    expect(part.type === 'text' && part.text).toContain('gone.png');
  });

  /**
   * The turn's model is CHOSEN for audio when an audio attachment is present
   * (`resolve-turn-model.ts`), so an audio-capable model must actually receive
   * the bytes — routing to a multimodal model and then disclosing "A file is
   * attached" is paying for a capability and then withholding the input.
   */
  it('gives an audio-capable model the bytes, and discloses to one without', () => {
    const voiceNote = {
      artifactId: 'a-4',
      name: 'note.wav',
      mimeType: 'audio/wav',
      data: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
    };
    expect(encodeAttachmentForModel(voiceNote, VISION)).toEqual({
      type: 'file',
      data: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
      mediaType: 'audio/wav',
      filename: 'note.wav',
    });
    expect(encodeAttachmentForModel(voiceNote, { image: true, file: true, audio: false })).toEqual({
      type: 'text',
      text: 'A file is attached: note.wav (fileId: a-4).',
    });
  });

  it('discloses an unclassifiable media type instead of guessing a transport shape', () => {
    const part = encodeAttachmentForModel(
      { artifactId: 'a-3', name: 'thing.bin', mimeType: null, data: new Uint8Array([1]) },
      VISION
    );
    expect(part.type).toBe('text');
  });
});

describe('encoding a whole user turn', () => {
  it('puts the typed text first and preserves attachment order', () => {
    const parts = encodeUserContentForModel({
      text: 'compare these',
      attachments: [png(), pdf()],
      capabilities: VISION,
    });
    expect(parts.map((part) => part.type)).toEqual(['text', 'image', 'file']);
    expect(parts[0]).toEqual({ type: 'text', text: 'compare these' });
  });

  it('omits an empty text part so an attachment-only turn is not padded', () => {
    const parts = encodeUserContentForModel({
      text: '',
      attachments: [png()],
      capabilities: VISION,
    });
    expect(parts.map((part) => part.type)).toEqual(['image']);
  });

  it('answers with nothing for an empty turn', () => {
    expect(encodeUserContentForModel({ text: '', attachments: [], capabilities: VISION })).toEqual(
      []
    );
  });
});
