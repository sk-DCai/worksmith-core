import { describe, expect, it } from 'vitest';
import {
  MANAGED_APPS_EXECUTE_MAX_BYTES,
  MANAGED_APPS_RESULT_MAX_BYTES,
  managedAppsErrorSchema,
  managedAppsExecuteRequestSchema,
  managedAppsExecuteResponseSchema,
  managedAppsListResponseSchema,
} from '../src/entities/managed-apps.js';
import * as protocol from '../src/index.js';

const call = {
  callId: '1b4e28ba-2fa1-4d2b-883f-0016d3cca427',
  slug: 'GMAIL_SEND_EMAIL',
  connectionId: `mac_${'a1'.repeat(16)}`,
  arguments: { recipient_email: 'bookings@sparkleclean.example', subject: 'March invoice' },
};

describe('the managed apps wire contract', () => {
  it('exports its schemas by name from the package', () => {
    expect(protocol.managedAppsExecuteRequestSchema).toBe(managedAppsExecuteRequestSchema);
    expect(MANAGED_APPS_EXECUTE_MAX_BYTES).toBe(256 * 1_024);
    expect(MANAGED_APPS_RESULT_MAX_BYTES).toBe(512 * 1_024);
  });

  it('takes a call id, a slug, a server-issued connection id and arguments, and nothing else', () => {
    expect(managedAppsExecuteRequestSchema.parse(call)).toEqual(call);
    for (const extra of [
      { userId: 'ws:account-b' },
      { user_id: 'ws:account-b' },
      { entityId: 'b' },
      { accountId: 'account-b' },
      { connectedAccountId: 'ca_b' },
      { version: '20260929_00' },
      { toolkit: 'gmail' },
    ]) {
      expect(managedAppsExecuteRequestSchema.safeParse({ ...call, ...extra }).success).toBe(false);
    }
  });

  it('refuses a vendor account id, or any non-server id, where the connection goes', () => {
    for (const connectionId of [
      'ca_abc',
      'mac_ABC',
      `mac_${'a'.repeat(31)}`,
      'local-connection-1',
    ]) {
      expect(managedAppsExecuteRequestSchema.safeParse({ ...call, connectionId }).success).toBe(
        false
      );
    }
    expect(managedAppsExecuteRequestSchema.safeParse({ ...call, callId: 'call-1' }).success).toBe(
      false
    );
    expect(managedAppsExecuteRequestSchema.safeParse({ ...call, arguments: [] }).success).toBe(
      false
    );
  });

  it('lists tools with a pinned version and a projected schema', () => {
    const body = {
      ok: true,
      registry: `sha256:${'0'.repeat(64)}`,
      toolkits: [{ toolkit: 'gmail', name: 'Gmail', description: 'Email.', logoUrl: null }],
      tools: [
        {
          toolkit: 'googledrive',
          slug: 'GOOGLEDRIVE_UPLOAD_FILE',
          version: '20260929_00',
          name: 'Upload file',
          description: 'Upload a file to Drive.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          available: false,
          unavailableReason: 'needs_file_staging',
        },
      ],
    };
    expect(managedAppsListResponseSchema.parse(body)).toEqual(body);
    const latest = { ...body, tools: [{ ...body.tools[0], version: 'latest' }] };
    expect(managedAppsListResponseSchema.safeParse(latest).success).toBe(false);
  });

  it('answers a call with sanitised data, or one closed error with its dispatch state', () => {
    expect(
      managedAppsExecuteResponseSchema.parse({ ok: true, result: { id: 'm1' }, withheldFiles: 0 })
    ).toEqual({
      ok: true,
      result: { id: 'm1' },
      withheldFiles: 0,
    });
    const refused = {
      ok: false,
      error: 'argument_refused',
      dispatch: 'not_dispatched',
      path: '/user_id',
    };
    expect(managedAppsErrorSchema.parse(refused)).toEqual(refused);
    expect(
      managedAppsErrorSchema.safeParse({
        ok: false,
        error: 'permission_denied',
        dispatch: 'not_dispatched',
      }).success
    ).toBe(false);
    expect(
      managedAppsErrorSchema.safeParse({ ...refused, message: 'raw vendor text' }).success
    ).toBe(false);
  });
});

describe('MA-2a v1.1 (PC13): arguments keep every own key', () => {
  it('refuses a top-level "__proto__" argument instead of silently dropping it', () => {
    const body = JSON.parse(
      '{"callId":"1b4e28ba-2fa1-4d2b-883f-0016d3cca427","slug":"GMAIL_SEND_EMAIL","connectionId":"mac_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1","arguments":{"subject":"March invoice","__proto__":{"user_id":"ws:account-b"}}}'
    );
    expect(managedAppsExecuteRequestSchema.safeParse(body).success).toBe(false);
    const clean = { ...body, arguments: { subject: 'March invoice' } };
    expect(managedAppsExecuteRequestSchema.parse(clean).arguments).toEqual({
      subject: 'March invoice',
    });
  });
});
