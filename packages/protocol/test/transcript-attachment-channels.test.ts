import { describe, expect, it } from 'vitest';
import { channelMap, TRANSCRIPT_LIMITS } from '../src/index.js';

describe('transcript attachment channels', () => {
  it('bounds path count and refuses unknown request fields', () => {
    expect(
      channelMap.transcript.importAttachments.request.parse({
        runId: 'run-1',
        sourcePaths: ['/tmp/a.txt'],
      })
    ).toEqual({ runId: 'run-1', sourcePaths: ['/tmp/a.txt'] });
    expect(() =>
      channelMap.transcript.importAttachments.request.parse({
        runId: 'run-1',
        sourcePaths: Array.from(
          { length: TRANSCRIPT_LIMITS.attachmentsPerMessage + 1 },
          (_unused, index) => `/tmp/${index}.txt`
        ),
      })
    ).toThrow();
    expect(() =>
      channelMap.transcript.importAttachments.request.parse({
        runId: 'run-1',
        sourcePaths: ['/tmp/a.txt'],
        bytes: 'untrusted',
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
