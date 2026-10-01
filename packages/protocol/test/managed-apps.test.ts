import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { APP_LIMITS } from '../src/entities/apps.js';
import * as managed from '../src/entities/managed-apps.js';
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

// MA-3a adds only wire shapes; these are synthetic, server-issued fixture ids.
const timestamp = '2026-10-01T12:00:00.000Z';
const serverIds = {
  mac: `mac_${'a1'.repeat(16)}`,
  maa: `maa_${'b2'.repeat(16)}`,
  mai: `mai_${'c3'.repeat(16)}`,
  mat: `mat_${'d4'.repeat(16)}`,
  maf: `maf_${'e5'.repeat(16)}`,
  mad: `mad_${'f6'.repeat(16)}`,
  mae: `mae_${'07'.repeat(16)}`,
};
const connection = { connectionId: serverIds.mac, toolkit: 'gmail', createdAt: timestamp };
const triggerType = {
  toolkit: 'gmail',
  slug: 'GMAIL_NEW_GMAIL_MESSAGE',
  version: '20260929_00',
  name: 'New booking email',
  description: 'A new message in the bookings inbox.',
  configSchema: { type: 'object', properties: {}, additionalProperties: false },
};
const trigger = {
  triggerId: serverIds.mat,
  installationId: serverIds.mai,
  connectionId: serverIds.mac,
  slug: triggerType.slug,
  state: 'enabled',
  createdAt: timestamp,
};
const event = {
  sequence: 1,
  eventId: serverIds.mae,
  triggerId: serverIds.mat,
  slug: triggerType.slug,
  occurredAt: timestamp,
  payload: { subject: 'New booking: Thursday office clean' },
  withheldFiles: 0,
};
const returnedFile = {
  receipt: serverIds.mad,
  path: '/invoice',
  name: 'march-invoice.pdf',
  mimetype: 'application/pdf',
  expiresAt: timestamp,
};

// Each entry exercises an accepted shape and strict unknown-key refusal.
const wireCases = [
  ['managedAppConnectionSchema', connection],
  [
    'managedAppsConnectionsResponseSchema',
    { ok: true, connectable: ['gmail'], connections: [connection] },
  ],
  ['managedAppsConnectStartRequestSchema', { toolkit: 'gmail' }],
  [
    'managedAppsConnectStartResponseSchema',
    {
      ok: true,
      attemptId: serverIds.maa,
      authorizationUrl: 'https://connect.composio.dev/authorize',
      expiresAt: timestamp,
    },
  ],
  ['managedAppsConnectCompleteRequestSchema', { attemptId: serverIds.maa }],
  ['managedAppsConnectCompleteResponseSchema', { ok: true, connection }],
  ['managedAppsConnectionRequestSchema', { connectionId: serverIds.mac }],
  [
    'managedAppsConnectionStatusResponseSchema',
    { ok: true, connectionId: serverIds.mac, status: 'active' },
  ],
  ['managedAppsDisconnectResponseSchema', { ok: true, remoteDeleted: true }],
  ['managedAppsInstallationRequestSchema', {}],
  ['managedAppsInstallationResponseSchema', { ok: true, installationId: serverIds.mai }],
  ['managedAppTriggerTypeSchema', triggerType],
  [
    'managedAppsTriggerTypesResponseSchema',
    { ok: true, registry: `sha256:${'0'.repeat(64)}`, triggerTypes: [triggerType] },
  ],
  ['managedAppTriggerSchema', trigger],
  [
    'managedAppsTriggerCreateRequestSchema',
    {
      callId: call.callId,
      installationId: serverIds.mai,
      connectionId: serverIds.mac,
      slug: triggerType.slug,
      config: { label: 'INBOX' },
    },
  ],
  ['managedAppsTriggerResponseSchema', { ok: true, trigger }],
  ['managedAppsTriggerSetEnabledRequestSchema', { triggerId: serverIds.mat, enabled: false }],
  ['managedAppsTriggerSetEnabledResponseSchema', { ok: true, trigger, remoteApplied: false }],
  ['managedAppsTriggerDeleteRequestSchema', { triggerId: serverIds.mat }],
  ['managedAppsTriggerDeleteResponseSchema', { ok: true, remoteDeleted: false }],
  ['managedAppsTriggersResponseSchema', { ok: true, triggers: [trigger] }],
  ['managedAppsEventsLeaseRequestSchema', { installationId: serverIds.mai, max: 25 }],
  ['managedAppEventSchema', event],
  ['managedAppsEventsLeaseResponseSchema', { ok: true, events: [event], leaseMs: 30_000 }],
  ['managedAppsEventsAckRequestSchema', { installationId: serverIds.mai, through: 1 }],
  ['managedAppsEventsAckResponseSchema', { ok: true, ackedThrough: 0 }],
  [
    'managedAppsFileStageRequestSchema',
    {
      slug: 'GOOGLEDRIVE_UPLOAD_FILE',
      name: 'march-invoice.pdf',
      mimetype: 'application/pdf',
      size: 1,
    },
  ],
  [
    'managedAppsFileStageResponseSchema',
    { ok: true, receipt: serverIds.maf, expiresAt: timestamp },
  ],
  ['managedAppsFileBytesResponseSchema', { ok: true, receipt: serverIds.maf, staged: true }],
  ['managedAppReturnedFileSchema', returnedFile],
  ['managedAppsFileDownloadRequestSchema', { receipt: serverIds.mad }],
] as const;

const schemaByName = (name: string): z.ZodType => {
  const schema = (managed as unknown as Record<string, z.ZodType>)[name];
  if (!schema) throw new Error(`Missing managed apps schema: ${name}`);
  return schema;
};

describe('MA-3a managed apps wire additions', () => {
  it.each(wireCases)('%s accepts its documented shape and is exported by name', (name, value) => {
    const schema = schemaByName(name);
    expect(schema).toBeDefined();
    expect(schema.parse(value)).toEqual(value);
    expect((protocol as unknown as Record<string, unknown>)[name]).toBe(schema);
  });

  it.each(wireCases)('%s refuses every unlisted outer key', (name, value) => {
    const schema = schemaByName(name);
    expect(schema).toBeDefined();
    for (const key of [
      'unexpected',
      'userId',
      'user_id',
      'entityId',
      'accountId',
      'connectedAccountId',
      'connected_account_id',
      'authConfigId',
      'vendorTriggerId',
      's3key',
      's3url',
      'url',
      'callbackUrl',
      'egress_url',
    ]) {
      expect(schema.safeParse({ ...value, [key]: 'synthetic-unlisted-value' }).success, key).toBe(
        false
      );
    }
  });

  it('pins each new named constant to the card', () => {
    for (const [name, value] of [
      ['MANAGED_APPS_CONNECT_CALLBACK_URL', 'worksmith://composio-callback'],
      ['MANAGED_APPS_FILE_MAX_BYTES', 20 * 1_024 * 1_024],
      ['MANAGED_APPS_CONNECTIONS_MAX', 12],
      ['MANAGED_APPS_TRIGGERS_MAX', 50],
      ['MANAGED_APPS_EVENTS_LEASE_MAX', 25],
    ] as const) {
      expect((managed as unknown as Record<string, unknown>)[name]).toBe(value);
      expect((protocol as unknown as Record<string, unknown>)[name]).toBe(value);
    }
  });

  it.each([
    ['managedAppConnectionSchema', connection, 'connectionId', 'mac'],
    ['managedAppsConnectStartResponseSchema', wireCases[3][1], 'attemptId', 'maa'],
    ['managedAppsConnectCompleteRequestSchema', wireCases[4][1], 'attemptId', 'maa'],
    ['managedAppsConnectionRequestSchema', wireCases[6][1], 'connectionId', 'mac'],
    ['managedAppsConnectionStatusResponseSchema', wireCases[7][1], 'connectionId', 'mac'],
    ['managedAppsInstallationResponseSchema', wireCases[10][1], 'installationId', 'mai'],
    ['managedAppTriggerSchema', trigger, 'triggerId', 'mat'],
    ['managedAppTriggerSchema', trigger, 'installationId', 'mai'],
    ['managedAppTriggerSchema', trigger, 'connectionId', 'mac'],
    ['managedAppsTriggerCreateRequestSchema', wireCases[14][1], 'installationId', 'mai'],
    ['managedAppsTriggerCreateRequestSchema', wireCases[14][1], 'connectionId', 'mac'],
    ['managedAppsTriggerSetEnabledRequestSchema', wireCases[16][1], 'triggerId', 'mat'],
    ['managedAppsTriggerDeleteRequestSchema', wireCases[18][1], 'triggerId', 'mat'],
    ['managedAppsEventsLeaseRequestSchema', wireCases[21][1], 'installationId', 'mai'],
    ['managedAppEventSchema', event, 'eventId', 'mae'],
    ['managedAppEventSchema', event, 'triggerId', 'mat'],
    ['managedAppsEventsAckRequestSchema', wireCases[24][1], 'installationId', 'mai'],
    ['managedAppsFileStageResponseSchema', wireCases[27][1], 'receipt', 'maf'],
    ['managedAppsFileBytesResponseSchema', wireCases[28][1], 'receipt', 'maf'],
    ['managedAppReturnedFileSchema', returnedFile, 'receipt', 'mad'],
    ['managedAppsFileDownloadRequestSchema', wireCases[30][1], 'receipt', 'mad'],
  ] as const)('%s validates its server-issued id pattern', (name, value, field, prefix) => {
    const schema = schemaByName(name);
    expect(schema).toBeDefined();
    for (const id of [
      '',
      `ca_${'a'.repeat(32)}`,
      `wrong_${'a'.repeat(32)}`,
      `${prefix}_${'a'.repeat(31)}`,
      `${prefix}_${'a'.repeat(33)}`,
      `${prefix}_${'A'.repeat(32)}`,
      `${prefix}_${'g'.repeat(32)}`,
      `${prefix}_${'a'.repeat(32)}\n`,
      ` ${prefix}_${'a'.repeat(32)}`,
    ]) {
      expect(schema.safeParse({ ...value, [field]: id }).success, id).toBe(false);
    }
  });

  it('keeps old execute responses valid and accepts at most five download receipts', () => {
    const body = { ok: true, result: { invoice: 'March office clean' }, withheldFiles: 0 };
    expect(managedAppsExecuteResponseSchema.parse(body)).toEqual(body);
    expect(managedAppsExecuteResponseSchema.parse({ ...body, files: [returnedFile] })).toEqual({
      ...body,
      files: [returnedFile],
    });
    expect(
      managedAppsExecuteResponseSchema.safeParse({ ...body, files: Array(5).fill(returnedFile) })
        .success
    ).toBe(true);
    expect(
      managedAppsExecuteResponseSchema.safeParse({ ...body, files: Array(6).fill(returnedFile) })
        .success
    ).toBe(false);
    expect(
      managedAppsExecuteResponseSchema.safeParse({
        ...body,
        files: [{ ...returnedFile, receipt: serverIds.maf }],
      }).success
    ).toBe(false);
    expect(
      managedAppsExecuteResponseSchema.safeParse({
        ...body,
        files: [{ ...returnedFile, s3url: 'https://storage.example/invoice' }],
      }).success
    ).toBe(false);
  });

  it.each([
    'connect_unavailable',
    'connect_pending',
    'connect_failed',
    'installation_unavailable',
    'trigger_unavailable',
    'trigger_exists',
    'receipt_unavailable',
    'file_too_large',
  ])('accepts the closed %s error', (error) => {
    expect(
      managedAppsErrorSchema.safeParse({ ok: false, error, dispatch: 'not_dispatched' }).success
    ).toBe(true);
    expect(
      managedAppsErrorSchema.safeParse({
        ok: false,
        error: `${error}_vendor`,
        dispatch: 'not_dispatched',
      }).success
    ).toBe(false);
  });

  it('bounds lists, lease counts, sequences, acknowledgements and file sizes', () => {
    const limits = [
      [
        'managedAppsConnectionsResponseSchema',
        wireCases[1][1],
        'connections',
        Array(12).fill(connection),
        Array(13).fill(connection),
      ],
      [
        'managedAppsConnectionsResponseSchema',
        wireCases[1][1],
        'connectable',
        Array(APP_LIMITS.toolkits).fill('gmail'),
        Array(APP_LIMITS.toolkits + 1).fill('gmail'),
      ],
      [
        'managedAppsTriggerTypesResponseSchema',
        wireCases[12][1],
        'triggerTypes',
        Array(200).fill(triggerType),
        Array(201).fill(triggerType),
      ],
      [
        'managedAppsTriggersResponseSchema',
        wireCases[20][1],
        'triggers',
        Array(50).fill(trigger),
        Array(51).fill(trigger),
      ],
      [
        'managedAppsEventsLeaseResponseSchema',
        wireCases[23][1],
        'events',
        Array(25).fill(event),
        Array(26).fill(event),
      ],
      ['managedAppsEventsLeaseRequestSchema', wireCases[21][1], 'max', 25, 26],
      [
        'managedAppsFileStageRequestSchema',
        wireCases[26][1],
        'size',
        20 * 1_024 * 1_024,
        20 * 1_024 * 1_024 + 1,
      ],
    ] as const;
    for (const [name, value, field, accepted, rejected] of limits) {
      const schema = schemaByName(name);
      expect(schema).toBeDefined();
      expect(schema.safeParse({ ...value, [field]: accepted }).success, name).toBe(true);
      expect(schema.safeParse({ ...value, [field]: rejected }).success, name).toBe(false);
    }
    for (const [name, value, field, minimum] of [
      ['managedAppsEventsLeaseRequestSchema', wireCases[21][1], 'max', 1],
      ['managedAppEventSchema', event, 'sequence', 1],
      ['managedAppEventSchema', event, 'withheldFiles', 0],
      ['managedAppsEventsLeaseResponseSchema', wireCases[23][1], 'leaseMs', 1],
      ['managedAppsEventsAckRequestSchema', wireCases[24][1], 'through', 1],
      ['managedAppsEventsAckResponseSchema', wireCases[25][1], 'ackedThrough', 0],
      ['managedAppsFileStageRequestSchema', wireCases[26][1], 'size', 1],
    ] as const) {
      const schema = schemaByName(name);
      for (const rejected of [minimum - 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1']) {
        expect(schema.safeParse({ ...value, [field]: rejected }).success, name).toBe(false);
      }
    }
  });

  it('rejects malformed timestamps, slugs, versions, URLs and enum values', () => {
    for (const [name, value, field, rejected] of [
      ['managedAppConnectionSchema', connection, 'createdAt', 'yesterday'],
      ['managedAppConnectionSchema', connection, 'toolkit', '/gmail'],
      ['managedAppsConnectStartResponseSchema', wireCases[3][1], 'authorizationUrl', 'not-a-url'],
      ['managedAppsConnectStartResponseSchema', wireCases[3][1], 'expiresAt', '2026-10-01'],
      ['managedAppsConnectionStatusResponseSchema', wireCases[7][1], 'status', 'ACTIVE'],
      ['managedAppTriggerTypeSchema', triggerType, 'version', 'latest'],
      ['managedAppsTriggerTypesResponseSchema', wireCases[12][1], 'registry', 'sha256:invalid'],
      ['managedAppTriggerSchema', trigger, 'state', 'tombstoned'],
      ['managedAppsTriggerCreateRequestSchema', wireCases[14][1], 'callId', 'call-1'],
      ['managedAppsTriggerCreateRequestSchema', wireCases[14][1], 'config', []],
      ['managedAppsFileBytesResponseSchema', wireCases[28][1], 'staged', false],
      ['managedAppEventSchema', event, 'occurredAt', 'yesterday'],
      ['managedAppEventSchema', event, 'withheldFiles', 6],
      ['managedAppReturnedFileSchema', returnedFile, 'expiresAt', 'yesterday'],
      ['managedAppReturnedFileSchema', returnedFile, 'path', 'a'.repeat(513)],
    ] as const) {
      expect(schemaByName(name).safeParse({ ...value, [field]: rejected }).success, name).toBe(
        false
      );
    }
  });

  it('rejects path-like file names, controls and malformed MIME types', () => {
    const body = wireCases[26][1];
    const schema = schemaByName('managedAppsFileStageRequestSchema');
    for (const name of [
      '',
      'a/b.pdf',
      'a\\b.pdf',
      'invoice\u0000.pdf',
      'invoice\n.pdf',
      'invoice\u007f.pdf',
      'a'.repeat(256),
    ]) {
      expect(schema.safeParse({ ...body, name }).success, name).toBe(false);
    }
    for (const mimetype of [
      'Application/PDF',
      'application',
      '/pdf',
      'application/pdf; charset=utf-8',
      'application/\n',
      'a'.repeat(256),
    ]) {
      expect(schema.safeParse({ ...body, mimetype }).success, mimetype).toBe(false);
    }
  });
});
