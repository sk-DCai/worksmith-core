// The connect-arc failure vocabulary (lane B4 widens what Wave A stubbed).
//
// The enum is the contract between a vendor round trip and a person reading a
// screen, so what is asserted here is not "these strings parse" but that each
// one names a DIFFERENT next move. A single `could_not_connect` would parse just
// as well and would leave the surface with nothing to say.

import { describe, expect, it } from 'vitest';
import { appConnectFailureCodeSchema, appConnectResultSchema, channelMap } from '../src/index.js';

const connection = {
  connectionId: 'composio-gmail',
  toolkitSlug: 'gmail',
  accountLabel: 'Gmail',
  vendorAccountId: 'ca_01hq8f3k2n',
  status: 'connected',
  createdAt: '2026-08-13T09:00:00.000Z',
  updatedAt: '2026-08-13T09:00:00.000Z',
};

describe('appConnectFailureCode', () => {
  it('names every state the arc can actually reach', () => {
    expect(appConnectFailureCodeSchema.options).toEqual([
      'offline',
      'unsupported',
      'toolkit_unknown',
      'not_connected',
      'authorization_pending',
      'vendor_error',
      'not_implemented',
    ]);
  });

  it('keeps `not_implemented`, which is still a reachable state', () => {
    // A composition with no Composio port wired answers it, and the Wave A
    // renderer arc already renders it. Removing a member that describes a real
    // state would be a breaking change bought for nothing.
    expect(() =>
      appConnectResultSchema.parse({ ok: false, code: 'not_implemented' })
    ).not.toThrow();
  });

  it('refuses a code nobody defined', () => {
    expect(() => appConnectResultSchema.parse({ ok: false, code: 'made_up' })).toThrow();
  });

  it('travels inside a SUCCESSFUL response on all three connect channels', () => {
    for (const channel of [
      channelMap.apps.connect,
      channelMap.apps.completeConnect,
      channelMap.apps.disconnect,
    ]) {
      for (const code of appConnectFailureCodeSchema.options) {
        expect(() =>
          channel.response.parse({ ok: true, value: { ok: false, code } })
        ).not.toThrow();
      }
    }
  });

  it('carries a pending connect as ok-with-a-url, and a finished one as ok-with-a-connection', () => {
    expect(() =>
      channelMap.apps.connect.response.parse({
        ok: true,
        value: {
          ok: true,
          connection: { ...connection, status: 'disconnected' },
          authorizationUrl: 'https://auth.example/authorize',
        },
      })
    ).not.toThrow();
    expect(() =>
      channelMap.apps.completeConnect.response.parse({
        ok: true,
        value: { ok: true, connection, authorizationUrl: null },
      })
    ).not.toThrow();
    // A disconnect answers with no connection at all — the row is gone.
    expect(() =>
      channelMap.apps.disconnect.response.parse({
        ok: true,
        value: { ok: true, connection: null, authorizationUrl: null },
      })
    ).not.toThrow();
  });
});
