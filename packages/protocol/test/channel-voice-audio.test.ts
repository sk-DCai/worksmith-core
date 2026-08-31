import { describe, expect, it } from 'vitest';
import {
  CHANNEL_VOICE_MAX_DURATION_MS,
  channelVoiceDurationMs,
} from '../src/entities/channel-voice-audio.js';

const asciiBytes = (text: string): Uint8Array =>
  Uint8Array.from(Array.from(text, (character) => character.charCodeAt(0)));

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  target.set(asciiBytes(text), offset);
}

function oggPage(
  body: Uint8Array,
  input: { readonly flags: number; readonly granule: bigint; readonly sequence: number }
): Uint8Array {
  const bytes = new Uint8Array(28 + body.byteLength);
  const view = new DataView(bytes.buffer);
  writeAscii(bytes, 0, 'OggS');
  bytes[5] = input.flags;
  view.setBigUint64(6, input.granule, true);
  view.setUint32(14, 1, true);
  view.setUint32(18, input.sequence, true);
  bytes[26] = 1;
  bytes[27] = body.byteLength;
  bytes.set(body, 28);
  return bytes;
}

function oggVoice(samples: bigint): Uint8Array {
  const head = new Uint8Array(19);
  writeAscii(head, 0, 'OpusHead');
  head[8] = 1;
  head[9] = 1;
  return concatenate([
    oggPage(head, { flags: 2, granule: 0n, sequence: 0 }),
    oggPage(asciiBytes('OpusTags'), { flags: 0, granule: 0n, sequence: 1 }),
    oggPage(Uint8Array.of(0xf8), { flags: 4, granule: samples, sequence: 2 }),
  ]);
}

function oggVoiceWithAudioPages(audioPages: number): Uint8Array {
  const head = new Uint8Array(19);
  writeAscii(head, 0, 'OpusHead');
  head[8] = 1;
  head[9] = 1;
  const pages = [
    oggPage(head, { flags: 2, granule: 0n, sequence: 0 }),
    oggPage(asciiBytes('OpusTags'), { flags: 0, granule: 0n, sequence: 1 }),
  ];
  for (let index = 0; index < audioPages; index += 1) {
    pages.push(
      oggPage(Uint8Array.of(0xf8), {
        flags: index === audioPages - 1 ? 4 : 0,
        granule: BigInt(Math.min(48_000, index + 1)),
        sequence: index + 2,
      })
    );
  }
  return concatenate(pages);
}

function box(type: string, content: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(8 + content.byteLength);
  new DataView(bytes.buffer).setUint32(0, bytes.byteLength);
  writeAscii(bytes, 4, type);
  bytes.set(content, 8);
  return bytes;
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function fullBoxBody(length: number): Uint8Array {
  return new Uint8Array(4 + length);
}

function writeU32be(target: Uint8Array, offset: number, value: number): void {
  new DataView(target.buffer, target.byteOffset, target.byteLength).setUint32(offset, value);
}

function mp4Voice(
  duration: bigint,
  timescale = 1_000,
  handlerType = 'soun',
  options: {
    readonly movieDuration?: bigint;
    readonly sampleDuration?: bigint;
    readonly metadataOnly?: boolean;
    readonly omitMediaData?: boolean;
  } = {}
): Uint8Array {
  const ftyp = box('ftyp', asciiBytes('M4A '));
  const sample = Uint8Array.of(0x11);
  const mdat = box('mdat', sample);
  const mvhd = new Uint8Array(32);
  const view = new DataView(mvhd.buffer);
  mvhd[0] = 1;
  view.setUint32(20, timescale);
  view.setBigUint64(24, options.movieDuration ?? duration);
  const mdhd = new Uint8Array(32);
  mdhd[0] = 1;
  writeU32be(mdhd, 20, timescale);
  new DataView(mdhd.buffer).setBigUint64(24, duration);
  const handler = new Uint8Array(12);
  writeAscii(handler, 8, handlerType);
  const sampleEntry = box('mp4a', new Uint8Array(28));
  const stsd = fullBoxBody(4 + sampleEntry.byteLength);
  writeU32be(stsd, 4, 1);
  stsd.set(sampleEntry, 8);
  const stts = fullBoxBody(12);
  writeU32be(stts, 4, 1);
  writeU32be(stts, 8, 1);
  writeU32be(stts, 12, Number(options.sampleDuration ?? duration));
  const stsc = fullBoxBody(16);
  writeU32be(stsc, 4, 1);
  writeU32be(stsc, 8, 1);
  writeU32be(stsc, 12, 1);
  writeU32be(stsc, 16, 1);
  const stsz = fullBoxBody(8);
  writeU32be(stsz, 4, sample.byteLength);
  writeU32be(stsz, 8, 1);
  const stco = fullBoxBody(8);
  writeU32be(stco, 4, 1);
  writeU32be(stco, 8, ftyp.byteLength + 8);
  const sampleTable = box(
    'stbl',
    concatenate([
      box('stsd', stsd),
      box('stts', stts),
      box('stsc', stsc),
      box('stsz', stsz),
      box('stco', stco),
    ])
  );
  const mediaChildren = options.metadataOnly
    ? [box('mdhd', mdhd), box('hdlr', handler)]
    : [box('mdhd', mdhd), box('hdlr', handler), box('minf', sampleTable)];
  const track = box('trak', box('mdia', concatenate(mediaChildren)));
  return concatenate([
    ftyp,
    ...(options.omitMediaData ? [] : [mdat]),
    box('moov', concatenate([box('mvhd', mvhd), track])),
  ]);
}

describe('channelVoiceDurationMs', () => {
  it('parses bounded Ogg Opus and MP4 movie-header durations', () => {
    expect(channelVoiceDurationMs(oggVoice(48_000n), 'audio/ogg')).toBe(1_000);
    expect(channelVoiceDurationMs(mp4Voice(12_345n), 'audio/mp4')).toBe(12_345);
  });

  it('compares exact sample and tick rationals before returning floored milliseconds', () => {
    const exactOggSamples = BigInt(CHANNEL_VOICE_MAX_DURATION_MS) * 48n;
    expect(channelVoiceDurationMs(oggVoice(exactOggSamples), 'audio/ogg')).toBe(
      CHANNEL_VOICE_MAX_DURATION_MS
    );
    expect(() => channelVoiceDurationMs(oggVoice(exactOggSamples + 1n), 'audio/ogg')).toThrow(
      /exceeds/u
    );

    const timescale = 1_001;
    const exactMp4Ticks = (BigInt(CHANNEL_VOICE_MAX_DURATION_MS) * BigInt(timescale)) / 1_000n;
    expect(channelVoiceDurationMs(mp4Voice(exactMp4Ticks, timescale), 'audio/mp4')).toBe(
      CHANNEL_VOICE_MAX_DURATION_MS
    );
    expect(() =>
      channelVoiceDurationMs(mp4Voice(exactMp4Ticks + 1n, timescale), 'audio/mp4')
    ).toThrow(/exceeds/u);
  });

  it('refuses malformed, non-audio, and structurally unbounded containers', () => {
    expect(() => channelVoiceDurationMs(asciiBytes('OggSbad'), 'audio/ogg')).toThrow();
    expect(() =>
      channelVoiceDurationMs(oggVoice(BigInt(CHANNEL_VOICE_MAX_DURATION_MS + 1) * 48n), 'audio/ogg')
    ).toThrow(/exceeds/u);
    expect(() =>
      channelVoiceDurationMs(mp4Voice(BigInt(CHANNEL_VOICE_MAX_DURATION_MS + 1)), 'audio/mp4')
    ).toThrow(/exceeds/u);
    expect(() => channelVoiceDurationMs(mp4Voice(1_000n, 1_000, 'vide'), 'audio/mp4')).toThrow(
      /invalid/u
    );
    expect(() =>
      channelVoiceDurationMs(mp4Voice(1_000n, 1_000, 'soun', { metadataOnly: true }), 'audio/mp4')
    ).toThrow(/invalid/u);
    expect(() =>
      channelVoiceDurationMs(mp4Voice(1_000n, 1_000, 'soun', { movieDuration: 999n }), 'audio/mp4')
    ).toThrow(/invalid/u);
    expect(() =>
      channelVoiceDurationMs(mp4Voice(1_000n, 1_000, 'soun', { sampleDuration: 999n }), 'audio/mp4')
    ).toThrow(/invalid/u);
    expect(() =>
      channelVoiceDurationMs(mp4Voice(1_000n, 1_000, 'soun', { omitMediaData: true }), 'audio/mp4')
    ).toThrow(/invalid/u);

    const headerOnly = oggVoice(48_000n).subarray(0, 47);
    expect(() => channelVoiceDurationMs(headerOnly, 'audio/ogg')).toThrow(/invalid/u);
    const tooManyBoxes = concatenate(
      Array.from({ length: 4_097 }, () => box('free', new Uint8Array()))
    );
    expect(() => channelVoiceDurationMs(tooManyBoxes, 'audio/mp4')).toThrow(/invalid/u);
    expect(() => channelVoiceDurationMs(oggVoiceWithAudioPages(4_095), 'audio/ogg')).toThrow(
      /invalid/u
    );
  });
});
