import { describe, expect, it } from 'vitest';
import { channelMap } from '../src/ipc/channel-map.js';

describe('attachment save contract', () => {
  const save = channelMap.transcript.saveAttachment;
  it('accepts only the same message and artifact identity as attachment URLs', () => {
    const identity = { messageId: 'msg-example', artifactId: 'attachment-example' };
    expect(save.request.parse(identity)).toEqual(identity);
    expect(save.request.safeParse({ ...identity, path: '/private/file.txt' }).success).toBe(false);
    expect(save.request.safeParse({ artifactId: identity.artifactId }).success).toBe(false);
  });
  it('distinguishes cancellation, a completed save, and fixed plain-word failures', () => {
    expect(save.response.parse({ ok: true, value: { saved: false } })).toEqual({
      ok: true,
      value: { saved: false },
    });
    expect(
      save.response.safeParse({ ok: true, value: { saved: true, path: '/chosen/report.txt' } })
        .success
    ).toBe(true);
    expect(
      save.response.safeParse({ ok: true, value: { saved: false, path: '/chosen/report.txt' } })
        .success
    ).toBe(false);
    expect(
      save.response.safeParse({
        ok: false,
        error: { code: 'gone', message: 'This file is no longer available.' },
      }).success
    ).toBe(true);
    expect(
      save.response.safeParse({
        ok: false,
        error: { code: 'gone', message: 'ENOENT /private/file.txt' },
      }).success
    ).toBe(false);
  });
});
