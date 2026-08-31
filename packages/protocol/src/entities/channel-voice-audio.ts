/** The authenticated channel voice ceiling, shared by ingest and desktop STT. */
export const CHANNEL_VOICE_MAX_DURATION_MS = 5 * 60_000;

const OPUS_CLOCK_HZ = 48_000n;
const CONTAINER_ELEMENT_CEILING = 4_096;
const MP4_SAMPLE_CEILING = 1_000_000;

const asciiAt = (bytes: Uint8Array, offset: number, text: string): boolean =>
  Array.from(text).every((character, index) => bytes[offset + index] === character.charCodeAt(0));

const u16le = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);

const u32le = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) +
    (bytes[offset + 1] ?? 0) * 0x1_00 +
    (bytes[offset + 2] ?? 0) * 0x1_00_00 +
    (bytes[offset + 3] ?? 0) * 0x1_00_00_00) >>>
  0;

const u32be = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) * 0x1_00_00_00 +
    (bytes[offset + 1] ?? 0) * 0x1_00_00 +
    (bytes[offset + 2] ?? 0) * 0x1_00 +
    (bytes[offset + 3] ?? 0)) >>>
  0;

const u64le = (bytes: Uint8Array, offset: number): bigint => {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  }
  return value;
};

const u64be = (bytes: Uint8Array, offset: number): bigint => {
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  }
  return value;
};

function validOpusPacket(index: number, length: number, prefix: readonly number[]): boolean {
  if (index === 0) {
    return (
      length >= 19 &&
      prefix.length >= 19 &&
      String.fromCharCode(...prefix.slice(0, 8)) === 'OpusHead' &&
      (prefix[8] ?? 0) >= 1 &&
      (prefix[8] ?? 0) <= 15 &&
      (prefix[9] ?? 0) >= 1
    );
  }
  if (index === 1) {
    return length >= 8 && String.fromCharCode(...prefix.slice(0, 8)) === 'OpusTags';
  }
  return length > 0;
}

function oggOpusDurationMs(bytes: Uint8Array): number | null {
  let offset = 0;
  let serial: number | null = null;
  let preSkip: number | null = null;
  let finalGranule: bigint | null = null;
  let lastGranule = 0n;
  let expectedSequence = 0;
  let pages = 0;
  let packetIndex = 0;
  let packetLength = 0;
  let packetPrefix: number[] = [];
  let sawAudio = false;
  let sawEos = false;
  while (offset < bytes.byteLength) {
    pages += 1;
    if (pages > CONTAINER_ELEMENT_CEILING || sawEos) return null;
    if (offset + 27 > bytes.byteLength || !asciiAt(bytes, offset, 'OggS')) return null;
    if (bytes[offset + 4] !== 0) return null;
    const flags = bytes[offset + 5] ?? 0;
    if ((flags & ~7) !== 0) return null;
    if (pages === 1 ? (flags & 2) === 0 : (flags & 2) !== 0) return null;
    if (((flags & 1) !== 0) !== packetLength > 0) return null;
    const pageSegments = bytes[offset + 26];
    if (pageSegments === undefined || pageSegments < 1) return null;
    const tableEnd = offset + 27 + pageSegments;
    if (tableEnd > bytes.byteLength) return null;
    let bodyBytes = 0;
    for (let index = offset + 27; index < tableEnd; index += 1) bodyBytes += bytes[index] ?? 0;
    const pageEnd = tableEnd + bodyBytes;
    if (pageEnd > bytes.byteLength) return null;
    const pageSerial = u32le(bytes, offset + 14);
    if (serial === null) serial = pageSerial;
    else if (serial !== pageSerial) return null;
    if (u32le(bytes, offset + 18) !== expectedSequence) return null;
    expectedSequence += 1;
    let bodyOffset = tableEnd;
    for (let segment = 0; segment < pageSegments; segment += 1) {
      const length = bytes[offset + 27 + segment] ?? 0;
      const prefixNeeded = Math.max(0, 19 - packetPrefix.length);
      packetPrefix.push(...bytes.subarray(bodyOffset, bodyOffset + Math.min(length, prefixNeeded)));
      packetLength += length;
      bodyOffset += length;
      if (length < 255) {
        if (!validOpusPacket(packetIndex, packetLength, packetPrefix)) return null;
        if (packetIndex === 0) preSkip = u16le(Uint8Array.from(packetPrefix), 10);
        if (packetIndex >= 2) sawAudio = true;
        packetIndex += 1;
        packetLength = 0;
        packetPrefix = [];
      }
    }
    const granule = u64le(bytes, offset + 6);
    if (granule !== 0xffff_ffff_ffff_ffffn) {
      if (granule < lastGranule) return null;
      lastGranule = granule;
      finalGranule = granule;
    }
    if ((flags & 4) !== 0) {
      sawEos = true;
      if (pageEnd !== bytes.byteLength) return null;
    }
    offset = pageEnd;
  }
  if (
    offset !== bytes.byteLength ||
    preSkip === null ||
    finalGranule === null ||
    packetLength !== 0 ||
    !sawAudio ||
    !sawEos
  ) {
    return null;
  }
  const samples = finalGranule - BigInt(preSkip);
  if (samples <= 0n) return null;
  if (samples * 1_000n > BigInt(CHANNEL_VOICE_MAX_DURATION_MS) * OPUS_CLOCK_HZ) {
    return null;
  }
  const milliseconds = (samples * 1_000n) / OPUS_CLOCK_HZ;
  return milliseconds <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(milliseconds) : null;
}

interface Mp4Box {
  readonly type: string;
  readonly contentStart: number;
  readonly end: number;
}

function mp4Boxes(
  bytes: Uint8Array,
  start: number,
  end: number,
  budget: { count: number }
): readonly Mp4Box[] | null {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset < end) {
    budget.count += 1;
    if (budget.count > CONTAINER_ELEMENT_CEILING) return null;
    if (offset + 8 > end) return null;
    const shortSize = u32be(bytes, offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    let headerBytes = 8;
    let size = BigInt(shortSize);
    if (shortSize === 1) {
      if (offset + 16 > end) return null;
      headerBytes = 16;
      size = u64be(bytes, offset + 8);
    } else if (shortSize === 0) {
      size = BigInt(end - offset);
    }
    if (size < BigInt(headerBytes) || size > BigInt(end - offset)) return null;
    const boxEnd = offset + Number(size);
    boxes.push({ type, contentStart: offset + headerBytes, end: boxEnd });
    offset = boxEnd;
  }
  return offset === end ? boxes : null;
}

interface Mp4Clock {
  readonly timescale: number;
  readonly duration: bigint;
}

function mp4Clock(bytes: Uint8Array, box: Mp4Box): Mp4Clock | null {
  const version = bytes[box.contentStart];
  let timescale: number;
  let duration: bigint;
  if (version === 0 && box.contentStart + 20 <= box.end) {
    timescale = u32be(bytes, box.contentStart + 12);
    duration = BigInt(u32be(bytes, box.contentStart + 16));
  } else if (version === 1 && box.contentStart + 32 <= box.end) {
    timescale = u32be(bytes, box.contentStart + 20);
    duration = u64be(bytes, box.contentStart + 24);
  } else {
    return null;
  }
  return timescale > 0 && duration > 0n ? { timescale, duration } : null;
}

function oneBox(boxes: readonly Mp4Box[], type: string): Mp4Box | null {
  const matches = boxes.filter((box) => box.type === type);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function fullBoxEntryCount(bytes: Uint8Array, box: Mp4Box, entryBytes: number): number | null {
  if (box.contentStart + 8 > box.end) return null;
  const count = u32be(bytes, box.contentStart + 4);
  if (
    count < 1 ||
    count > MP4_SAMPLE_CEILING ||
    box.contentStart + 8 + count * entryBytes !== box.end
  ) {
    return null;
  }
  return count;
}

function mp4AudioSamples(
  bytes: Uint8Array,
  mediaChildren: readonly Mp4Box[],
  mediaData: readonly Mp4Box[],
  budget: { count: number },
  mediaDuration: bigint
): boolean {
  const minf = oneBox(mediaChildren, 'minf');
  if (minf === null) return false;
  const minfChildren = mp4Boxes(bytes, minf.contentStart, minf.end, budget);
  if (minfChildren === null) return false;
  const stbl = oneBox(minfChildren, 'stbl');
  if (stbl === null) return false;
  const table = mp4Boxes(bytes, stbl.contentStart, stbl.end, budget);
  if (table === null) return false;
  const stsd = oneBox(table, 'stsd');
  const stts = oneBox(table, 'stts');
  const stsc = oneBox(table, 'stsc');
  const stsz = oneBox(table, 'stsz');
  const stco = oneBox(table, 'stco');
  const co64 = oneBox(table, 'co64');
  if (
    stsd === null ||
    stts === null ||
    stsc === null ||
    stsz === null ||
    (stco === null) === (co64 === null) ||
    stsd.contentStart + 8 > stsd.end
  ) {
    return false;
  }

  const descriptionCount = u32be(bytes, stsd.contentStart + 4);
  if (descriptionCount < 1 || descriptionCount > 256) return false;
  const descriptions = mp4Boxes(bytes, stsd.contentStart + 8, stsd.end, budget);
  if (descriptions === null || descriptions.length !== descriptionCount) return false;
  const supportedDescriptions = descriptions.map(
    (description) =>
      (description.type === 'mp4a' || description.type === 'Opus') &&
      description.end - description.contentStart >= 28
  );
  if (!supportedDescriptions.some(Boolean)) return false;

  const timingCount = fullBoxEntryCount(bytes, stts, 8);
  if (timingCount === null) return false;
  let timingSamples = 0n;
  let timingDuration = 0n;
  for (let index = 0; index < timingCount; index += 1) {
    const offset = stts.contentStart + 8 + index * 8;
    const count = u32be(bytes, offset);
    const delta = u32be(bytes, offset + 4);
    if (count < 1 || delta < 1) return false;
    timingSamples += BigInt(count);
    timingDuration += BigInt(count) * BigInt(delta);
    if (timingSamples > BigInt(MP4_SAMPLE_CEILING)) return false;
  }
  if (timingDuration !== mediaDuration) return false;

  if (stsz.contentStart + 12 > stsz.end) return false;
  const fixedSampleSize = u32be(bytes, stsz.contentStart + 4);
  const sampleCount = u32be(bytes, stsz.contentStart + 8);
  if (
    sampleCount < 1 ||
    sampleCount > MP4_SAMPLE_CEILING ||
    timingSamples !== BigInt(sampleCount) ||
    (fixedSampleSize === 0
      ? stsz.contentStart + 12 + sampleCount * 4 !== stsz.end
      : stsz.contentStart + 12 !== stsz.end)
  ) {
    return false;
  }
  const sampleSizeAt = (index: number): number =>
    fixedSampleSize === 0 ? u32be(bytes, stsz.contentStart + 12 + index * 4) : fixedSampleSize;

  const mappingCount = fullBoxEntryCount(bytes, stsc, 12);
  if (mappingCount === null || mappingCount > CONTAINER_ELEMENT_CEILING) return false;
  const mappings: Readonly<{
    firstChunk: number;
    samplesPerChunk: number;
    descriptionIndex: number;
  }>[] = Array.from({ length: mappingCount }, (_, index) => {
    const offset = stsc.contentStart + 8 + index * 12;
    return {
      firstChunk: u32be(bytes, offset),
      samplesPerChunk: u32be(bytes, offset + 4),
      descriptionIndex: u32be(bytes, offset + 8),
    };
  });
  for (const [index, mapping] of mappings.entries()) {
    if (
      mapping.firstChunk < 1 ||
      (index === 0 && mapping.firstChunk !== 1) ||
      (index > 0 && mapping.firstChunk <= (mappings[index - 1]?.firstChunk ?? 0)) ||
      mapping.samplesPerChunk < 1 ||
      mapping.descriptionIndex < 1 ||
      mapping.descriptionIndex > supportedDescriptions.length ||
      supportedDescriptions[mapping.descriptionIndex - 1] !== true
    ) {
      return false;
    }
  }

  const offsets = stco ?? co64;
  if (offsets === null) return false;
  const offsetBytes = stco === null ? 8 : 4;
  const chunkCount = fullBoxEntryCount(bytes, offsets, offsetBytes);
  if (chunkCount === null || (mappings.at(-1)?.firstChunk ?? 0) > chunkCount) return false;
  let mappingIndex = 0;
  let mediaDataIndex = 0;
  let sampleIndex = 0;
  let previousPayloadEnd = 0n;
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    while (
      mappingIndex + 1 < mappings.length &&
      (mappings[mappingIndex + 1]?.firstChunk ?? Number.MAX_SAFE_INTEGER) <= chunkIndex + 1
    ) {
      mappingIndex += 1;
    }
    const mapping = mappings[mappingIndex];
    if (mapping === undefined) return false;
    let payloadOffset =
      offsetBytes === 4
        ? BigInt(u32be(bytes, offsets.contentStart + 8 + chunkIndex * 4))
        : u64be(bytes, offsets.contentStart + 8 + chunkIndex * 8);
    if (payloadOffset < previousPayloadEnd) return false;
    for (let inChunk = 0; inChunk < mapping.samplesPerChunk; inChunk += 1) {
      if (sampleIndex >= sampleCount) return false;
      const sampleSize = sampleSizeAt(sampleIndex);
      if (sampleSize < 1) return false;
      const payloadEnd = payloadOffset + BigInt(sampleSize);
      while (
        mediaDataIndex < mediaData.length &&
        payloadOffset >= BigInt(mediaData[mediaDataIndex]?.end ?? 0)
      ) {
        mediaDataIndex += 1;
      }
      const data = mediaData[mediaDataIndex];
      if (
        data === undefined ||
        payloadOffset < BigInt(data.contentStart) ||
        payloadEnd > BigInt(data.end)
      )
        return false;
      payloadOffset = payloadEnd;
      previousPayloadEnd = payloadEnd;
      sampleIndex += 1;
    }
  }
  return sampleIndex === sampleCount;
}

function mp4DurationMs(bytes: Uint8Array): number | null {
  const budget = { count: 0 };
  const top = mp4Boxes(bytes, 0, bytes.byteLength, budget);
  if (top === null || oneBox(top, 'ftyp') === null) return null;
  const mediaData = top.filter((box) => box.type === 'mdat' && box.contentStart < box.end);
  const moov = oneBox(top, 'moov');
  if (moov === null || mediaData.length < 1) return null;
  const children = mp4Boxes(bytes, moov.contentStart, moov.end, budget);
  if (children === null) return null;
  const mvhd = oneBox(children, 'mvhd');
  const movie = mvhd === null ? null : mp4Clock(bytes, mvhd);
  if (movie === null) return null;
  let audio: Mp4Clock | null = null;
  for (const track of children.filter((box) => box.type === 'trak')) {
    const trackChildren = mp4Boxes(bytes, track.contentStart, track.end, budget);
    if (trackChildren === null) return null;
    const media = oneBox(trackChildren, 'mdia');
    if (media === null) continue;
    const mediaChildren = mp4Boxes(bytes, media.contentStart, media.end, budget);
    if (mediaChildren === null) return null;
    const handler = oneBox(mediaChildren, 'hdlr');
    if (
      handler === null ||
      handler.contentStart + 12 > handler.end ||
      !asciiAt(bytes, handler.contentStart + 8, 'soun')
    ) {
      continue;
    }
    const mdhd = oneBox(mediaChildren, 'mdhd');
    const clock = mdhd === null ? null : mp4Clock(bytes, mdhd);
    if (
      audio !== null ||
      clock === null ||
      movie.duration * BigInt(clock.timescale) !== clock.duration * BigInt(movie.timescale) ||
      !mp4AudioSamples(bytes, mediaChildren, mediaData, budget, clock.duration)
    ) {
      return null;
    }
    audio = clock;
  }
  if (audio === null) return null;
  if (audio.duration * 1_000n > BigInt(CHANNEL_VOICE_MAX_DURATION_MS) * BigInt(audio.timescale)) {
    return null;
  }
  const milliseconds = (audio.duration * 1_000n) / BigInt(audio.timescale);
  return milliseconds <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(milliseconds) : null;
}

/** Parses the trusted voice container and refuses malformed or overlong audio. */
export function channelVoiceDurationMs(
  bytes: Uint8Array,
  mimeType: 'audio/ogg' | 'audio/mp4'
): number {
  const duration = mimeType === 'audio/ogg' ? oggOpusDurationMs(bytes) : mp4DurationMs(bytes);
  if (duration === null || duration > CHANNEL_VOICE_MAX_DURATION_MS) {
    throw new RangeError('Channel voice duration is invalid or exceeds the limit');
  }
  return duration;
}
