import { describe, expect, it } from 'vitest';
import {
  ASK_USER_TOOL_UI_PART_TYPE,
  capTranscriptBody,
  readTranscriptBody,
  redactedTranscriptBody,
  TRANSCRIPT_BODY_VERSION,
  TRANSCRIPT_LIMITS,
  TRANSCRIPT_SYSTEM_AUTHOR_IDS,
  type TranscriptBodyDraft,
  transcriptAppendKey,
  transcriptAppendKeySchema,
  transcriptAttachmentSchema,
  transcriptBodyDraftSchema,
  transcriptConversationId,
  transcriptInteractivePartFromUiPart,
  transcriptInteractivePartsFromUiParts,
  transcriptMessageSchema,
  transcriptReactionSchema,
  transcriptSearchText,
} from '../src/entities/transcript-message.js';
import { utf8ByteLength } from '../src/runtime/limits.js';

const body = (overrides: Partial<TranscriptBodyDraft> = {}): TranscriptBodyDraft =>
  transcriptBodyDraftSchema.parse({
    v: TRANSCRIPT_BODY_VERSION,
    parts: [{ type: 'text', text: 'Hello' }],
    text: 'Hello',
    ...overrides,
  });

const message = (overrides: Record<string, unknown> = {}) => ({
  id: 'msg-0123456789abcdef0123456789abcdef',
  conversationKind: 'agent' as const,
  conversationId: transcriptConversationId('agent', 'agent-atlas'),
  ordinal: 0,
  kind: 'chat' as const,
  authorKind: 'user' as const,
  authorId: 'local-user',
  body: body(),
  appendKey: transcriptAppendKey.composer('client-1'),
  runId: null,
  taskId: null,
  replyToId: null,
  threadRootId: null,
  supersedesId: null,
  supersededById: null,
  createdAt: '2026-08-21T09:00:00.000Z',
  attachments: [],
  ...overrides,
});

describe('durable transcript attachment kinds', () => {
  const attachment = {
    artifactId: 'artifact-audio',
    bytes: 4,
    sha256: 'a'.repeat(64),
    name: 'voice-note.ogg',
    mimeType: 'audio/ogg',
    createdAt: '2026-08-31T09:00:00.000Z',
  };

  it('represents channel voice and audio durably as one audio kind', () => {
    expect(transcriptAttachmentSchema.parse({ ...attachment, kind: 'audio' }).kind).toBe('audio');
    expect(() => transcriptAttachmentSchema.parse({ ...attachment, kind: 'voice' })).toThrow();
  });
});

describe('transcript body envelope (C-11)', () => {
  it('round-trips an envelope through storage and back', () => {
    const stored = JSON.stringify(body({ provenance: { epoch: 'epoch-a', epochAlgo: 1 } }));

    const read = readTranscriptBody(stored);

    expect(read).toEqual({
      status: 'ok',
      body: {
        v: 1,
        parts: [{ type: 'text', text: 'Hello' }],
        text: 'Hello',
        provenance: { epoch: 'epoch-a', epochAlgo: 1 },
      },
    });
  });

  it.each([
    ['missing v', '{"parts":[],"text":"Hello"}'],
    ['a v that is not an integer', '{"v":1.5,"parts":[]}'],
    ['a v below one', '{"v":0,"parts":[]}'],
    ['a body that is not an object', '"just a string"'],
    ['unparseable JSON', '{"v":1,'],
    ['a missing parts array', '{"v":1,"text":"Hello"}'],
  ])('refuses %s', (_caseName, stored) => {
    expect(readTranscriptBody(stored)).toEqual({ status: 'unreadable' });
  });

  it('fails closed on a newer version rather than parsing it best-effort', () => {
    const stored = JSON.stringify({ v: 99, parts: [], text: 'From the future' });

    expect(readTranscriptBody(stored)).toEqual({ status: 'unsupported_version', version: 99 });
  });

  it('preserves an unknown part verbatim and in order (C-13)', () => {
    const stored = JSON.stringify(
      body({
        parts: [
          { type: 'text', text: 'Hello' },
          { type: 'future_thing', payload: { nested: [1, 2, 3] } },
        ],
      })
    );

    const read = readTranscriptBody(stored);

    expect(read.status).toBe('ok');
    expect(read.status === 'ok' ? read.body.parts : []).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'future_thing', payload: { nested: [1, 2, 3] } },
    ]);
  });

  it('preserves an unknown provenance key so W1b adds fields without a migration (C-38)', () => {
    const stored = JSON.stringify(
      body({ provenance: { epoch: 'epoch-a', epochAlgo: 1, ruleSetVersion: 7 } })
    );

    const read = readTranscriptBody(stored);

    expect(read.status === 'ok' ? read.body.provenance : undefined).toEqual({
      epoch: 'epoch-a',
      epochAlgo: 1,
      ruleSetVersion: 7,
    });
  });
});

describe('transcript body cap (C-12)', () => {
  it('leaves a body within the cap untouched', () => {
    const within = body();

    expect(capTranscriptBody(within)).toEqual(within);
  });

  it('cuts an over-cap body head-ward and discloses the loss twice', () => {
    const text = `${'a'.repeat(100 * 1_024)}TAIL`;

    const capped = capTranscriptBody(body({ text, parts: [] }));

    expect(utf8ByteLength(JSON.stringify(capped))).toBeLessThanOrEqual(TRANSCRIPT_LIMITS.bodyBytes);
    expect(capped.text?.endsWith('TAIL')).toBe(true);
    expect(capped.truncated).toEqual({
      droppedBytes: utf8ByteLength(text) - utf8ByteLength(capped.text ?? ''),
      reason: 'body_cap',
    });
    expect(capped.parts.at(-1)).toEqual({
      type: 'truncation',
      droppedBytes: capped.truncated?.droppedBytes,
      reason: 'body_cap',
    });
    expect(capped.truncated?.droppedBytes).toBeGreaterThan(0);
  });

  it('caps a multi-byte body without splitting a code point', () => {
    const text = '🙂'.repeat(30_000);

    const capped = capTranscriptBody(body({ text, parts: [] }));

    expect(utf8ByteLength(JSON.stringify(capped))).toBeLessThanOrEqual(TRANSCRIPT_LIMITS.bodyBytes);
    expect([...(capped.text ?? '')].every((character) => character === '🙂')).toBe(true);
  });

  it('refuses a body whose non-text remainder alone exceeds the cap', () => {
    const parts = Array.from({ length: 200 }, (_unused, index) => ({
      type: 'tool',
      id: `tool-${index}`,
      output: 'x'.repeat(1_024),
    }));

    expect(() => capTranscriptBody(body({ parts, text: 'Hello' }))).toThrow(/exceeds/);
  });
});

describe('redaction (C-14)', () => {
  it('leaves an envelope with no parts, no text, and a verifiable receipt', () => {
    const redacted = redactedTranscriptBody({
      at: '2026-08-21T09:00:00.000Z',
      bytes: 42,
      sha256: 'a'.repeat(64),
    });

    expect(redacted).toEqual({
      v: 1,
      parts: [],
      redacted: { at: '2026-08-21T09:00:00.000Z', by: 'user', bytes: 42, sha256: 'a'.repeat(64) },
    });
    expect(transcriptSearchText(redacted)).toBe('');
  });

  it('refuses a receipt whose hash is not a sha256', () => {
    expect(() =>
      redactedTranscriptBody({ at: '2026-08-21T09:00:00.000Z', bytes: 42, sha256: 'nope' })
    ).toThrow();
  });
});

describe('conversation scope (C-3, C-4)', () => {
  it.each([
    ['agent', 'agent-atlas', 'conv-agent-agent-atlas'],
    ['group', 'group-ops', 'conv-group-group-ops'],
    ['thread', 'msg-root', 'conv-thread-msg-root'],
    ['a2a', 'thread-pair', 'conv-a2a-thread-pair'],
  ] as const)('derives a %s conversation id', (kind, ownerId, expected) => {
    expect(transcriptConversationId(kind, ownerId)).toBe(expected);
  });

  it('refuses an empty owner id', () => {
    expect(() => transcriptConversationId('agent', '')).toThrow();
  });

  it('refuses a conversation id whose prefix contradicts its kind', () => {
    expect(() =>
      transcriptMessageSchema.parse(
        message({ conversationKind: 'group', conversationId: 'conv-agent-agent-atlas' })
      )
    ).toThrow(/must start with/);
  });

  it('refuses a conversation id that is only its prefix', () => {
    expect(() =>
      transcriptMessageSchema.parse({ ...message(), conversationId: 'conv-agent-' })
    ).toThrow(/must start with/);
  });
});

describe('authorship (C-8, C-10)', () => {
  it.each(TRANSCRIPT_SYSTEM_AUTHOR_IDS)('accepts the system author %s', (authorId) => {
    expect(
      transcriptMessageSchema.parse(
        message({ authorKind: 'system', authorId, kind: 'system_event' })
      ).authorId
    ).toBe(authorId);
  });

  it('refuses an unlisted system author id', () => {
    expect(() =>
      transcriptMessageSchema.parse(
        message({ authorKind: 'system', authorId: 'system:whatever', kind: 'system_event' })
      )
    ).toThrow();
  });

  it('refuses a non-system author borrowing a system author id', () => {
    expect(() =>
      transcriptMessageSchema.parse(message({ authorKind: 'agent', authorId: 'system:migration' }))
    ).toThrow(/system author id/);
  });

  it('refuses an empty author id', () => {
    expect(() => transcriptMessageSchema.parse(message({ authorId: '' }))).toThrow();
  });

  it('refuses an unknown author kind', () => {
    expect(() => transcriptMessageSchema.parse(message({ authorKind: 'robot' }))).toThrow();
  });
});

describe('reaction identity (W3)', () => {
  it.each(['user', 'agent'] as const)('accepts the closed %s actor kind', (actorKind) => {
    expect(
      transcriptReactionSchema.parse({
        actorKind,
        actorId: actorKind === 'user' ? 'local-user' : 'agent-atlas',
        emoji: '👍',
        createdAt: '2026-08-21T09:00:00.000Z',
      }).actorKind
    ).toBe(actorKind);
  });

  it.each(['human', 'assistant', 'routine'])('refuses the unbound %s actor kind', (actorKind) => {
    expect(
      transcriptReactionSchema.safeParse({
        actorKind,
        actorId: 'someone',
        emoji: '👍',
        createdAt: '2026-08-21T09:00:00.000Z',
      }).success
    ).toBe(false);
  });
});

describe('structured transcript cards (W3)', () => {
  it('normalizes the closed question and connector data-part vocabulary', () => {
    expect(
      transcriptInteractivePartsFromUiParts([
        {
          type: 'data-question',
          data: { prompt: 'Which region?', options: ['Europe', { label: 'Asia' }] },
        },
        {
          type: 'data-connector-card',
          data: {
            toolkitSlug: 'gmail',
            name: 'Gmail',
            description: 'Connect an inbox.',
            status: 'authorize',
          },
        },
      ])
    ).toEqual([
      {
        type: 'question',
        prompt: 'Which region?',
        options: ['Europe', { label: 'Asia' }],
        allowFreeText: true,
      },
      {
        type: 'connector-card',
        toolkitSlug: 'gmail',
        name: 'Gmail',
        description: 'Connect an inbox.',
        status: 'authorize',
      },
    ]);
  });

  it('refuses unknown fields so URLs, tokens, and tool payloads cannot enter a card', () => {
    expect(
      transcriptInteractivePartFromUiPart({
        type: 'data-connector-card',
        data: {
          toolkitSlug: 'gmail',
          name: 'Gmail',
          status: 'connect',
          authorizationUrl: 'https://auth.example.test/?token=secret',
        },
      })
    ).toBeNull();
    expect(
      transcriptInteractivePartFromUiPart({ type: 'tool-gmail', data: { token: 'secret' } })
    ).toBeNull();
  });

  it('promotes the ask_user tool’s settled output to EXACTLY the durable question part', () => {
    expect(
      transcriptInteractivePartFromUiPart({
        type: ASK_USER_TOOL_UI_PART_TYPE,
        toolCallId: 'call-1',
        state: 'output-available',
        output: {
          ok: true,
          presented: true,
          card: {
            prompt: '14 easy archives — archive them all?',
            options: ['Archive all', 'Review first'],
            allowFreeText: true,
          },
          note: 'The question is now in front of the user.',
        },
      })
    ).toEqual({
      type: 'question',
      prompt: '14 easy archives — archive them all?',
      options: ['Archive all', 'Review first'],
      allowFreeText: true,
    });
  });

  it('refuses an ask_user part that has not settled with a result', () => {
    const card = { prompt: 'Pick one', options: ['A', 'B'], allowFreeText: true };
    // Still streaming, denied at the gate, or errored: no card was presented,
    // so nothing may be durably recorded as a question the user was asked.
    for (const state of ['input-streaming', 'input-available', 'output-error', 'output-denied']) {
      expect(
        transcriptInteractivePartFromUiPart({
          type: ASK_USER_TOOL_UI_PART_TYPE,
          state,
          output: { ok: true, presented: true, card },
        })
      ).toBeNull();
    }
    expect(
      transcriptInteractivePartFromUiPart({
        type: ASK_USER_TOOL_UI_PART_TYPE,
        state: 'output-available',
        output: { ok: true, presented: true },
      })
    ).toBeNull();
  });

  it('refuses an ask_user card carrying fields outside the durable vocabulary', () => {
    expect(
      transcriptInteractivePartFromUiPart({
        type: ASK_USER_TOOL_UI_PART_TYPE,
        state: 'output-available',
        output: {
          card: {
            prompt: 'Pick one',
            options: ['A', 'B'],
            allowFreeText: true,
            authorizationUrl: 'https://auth.example.test/?token=secret',
          },
        },
      })
    ).toBeNull();
  });
});

describe('append-key vocabulary (C-15)', () => {
  it.each([
    [
      'runtime assistant',
      transcriptAppendKey.runtimeAssistant({ runId: 'run-1', uiMessageId: 'ui-1' }),
      'run:run-1:msg:ui-1',
    ],
    [
      'model remap',
      transcriptAppendKey.modelRemap('runtime-run-1'),
      'run:runtime-run-1:model-remap',
    ],
    ['composer', transcriptAppendKey.composer('req-1'), 'client:req-1'],
    [
      'routine',
      transcriptAppendKey.routine({
        automationId: 'sch-1',
        firedAtIso: '2026-08-21T09:00:00.000Z',
      }),
      'routine:sch-1:2026-08-21T09:00:00.000Z',
    ],
    [
      'routine attention',
      transcriptAppendKey.routineAttention({ runId: 'run-1', attention: 'needs-you' }),
      'routine-attention:run-1:needs-you',
    ],
    ['a2a', transcriptAppendKey.a2a('a2a-msg-1'), 'a2a:a2a-msg-1'],
    [
      'group fan-out',
      transcriptAppendKey.groupFanOut({ groupId: 'g-1', batchKey: 'b-1', memberAgentId: 'a-1' }),
      'group:g-1:b-1:a-1',
    ],
    [
      'backfill',
      transcriptAppendKey.backfill({ taskId: 't-1', runId: 'r-1', slot: 'assistant' }),
      'backfill:v1:t-1:r-1:assistant',
    ],
  ])('spells the %s key', (_caseName, key, expected) => {
    expect(key).toBe(expected);
    expect(transcriptAppendKeySchema.parse(key)).toBe(expected);
  });

  it('refuses a key past the 256-character bound', () => {
    expect(() => transcriptAppendKeySchema.parse('k'.repeat(257))).toThrow();
  });
});
