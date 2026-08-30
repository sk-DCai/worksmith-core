import { describe, expect, it } from 'vitest';
import { channelMap, TRANSCRIPT_LIMITS } from '../src/index.js';

describe('transcript attachment channels', () => {
  it('accepts only bounded opaque file handles and refuses native paths', () => {
    const handle = 'h'.repeat(43);
    const maximumHandles = Array.from(
      { length: TRANSCRIPT_LIMITS.attachmentsPerMessage },
      (_unused, index) => `${String(index)}${'h'.repeat(42)}`
    );
    expect(
      channelMap.transcript.importAttachments.request.parse({
        runId: 'run-1',
        fileHandles: [handle],
      })
    ).toEqual({ runId: 'run-1', fileHandles: [handle] });
    expect(
      channelMap.transcript.importAttachments.request.parse({
        runId: 'run-1',
        fileHandles: maximumHandles,
      }).fileHandles
    ).toEqual(maximumHandles);
    expect(() =>
      channelMap.transcript.importAttachments.request.parse({
        runId: 'run-1',
        fileHandles: Array.from(
          { length: TRANSCRIPT_LIMITS.attachmentsPerMessage + 1 },
          (_unused, index) => `${String(index)}${'h'.repeat(42)}`
        ),
      })
    ).toThrow();
    expect(() =>
      channelMap.transcript.importAttachments.request.parse({
        runId: 'run-1',
        fileHandles: ['/private/selected/super-secret-notes.txt'],
      })
    ).toThrow();
    expect(() =>
      channelMap.transcript.importAttachments.request.parse({
        runId: 'run-1',
        fileHandles: [handle, handle],
      })
    ).toThrow();
    expect(() =>
      channelMap.transcript.importAttachments.request.parse({
        runId: 'run-1',
        fileHandles: [handle],
        sourcePaths: ['/tmp/a.txt'],
      })
    ).toThrow();
  });

  it('returns no native path from the availability resolver', () => {
    expect(
      channelMap.transcript.resolveAttachment.response.parse({
        ok: true,
        value: { available: false },
      })
    ).toEqual({ ok: true, value: { available: false } });
    expect(() =>
      channelMap.transcript.resolveAttachment.response.parse({
        ok: true,
        value: { available: true, path: '/private/file.txt' },
      })
    ).toThrow();
  });
});
