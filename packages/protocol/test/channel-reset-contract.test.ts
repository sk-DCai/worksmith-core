import { describe, expect, it } from 'vitest';
import { channelMap } from '../src/index.js';

describe('channel identity reset contract', () => {
  it('accepts no public input and returns only the reset receipt', () => {
    expect(channelMap.channels.resetIdentity.request.parse(undefined)).toBeUndefined();
    expect(() => channelMap.channels.resetIdentity.request.parse({})).toThrow();
    expect(
      channelMap.channels.resetIdentity.response.parse({ ok: true, value: { reset: true } })
    ).toEqual({ ok: true, value: { reset: true } });
    expect(() =>
      channelMap.channels.resetIdentity.response.parse({
        ok: true,
        value: { reset: true, identity: 'must-stay-private' },
      })
    ).toThrow();
  });
});
