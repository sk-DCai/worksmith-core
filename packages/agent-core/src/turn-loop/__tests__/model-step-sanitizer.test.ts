// The durable sanitizer's boundary: it must keep error text, secrets and opaque
// provider metadata out of durable state WITHOUT editing the payloads a resumed
// run replays. A live approval resume died here — the tool input's `path` was
// rewritten to `[REDACTED_PATH]`, so the approved write never happened.

import { describe, expect, it } from 'vitest';

import {
  SAFE_DURABLE_MODEL_ERROR_TEXT,
  sanitizeDurableModelValue,
} from '../model-step-sanitizer.js';

const PATH = '/Users/tester/Design/hero.md';

describe('sanitizeDurableModelValue replay payloads', () => {
  it('preserves a tool call input verbatim so the resumed run replays the real arguments', () => {
    const sanitized = sanitizeDurableModelValue({
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: 'fs.write',
          input: { path: PATH, contents: 'hello' },
        },
      ],
    }) as { readonly content: readonly { readonly input: unknown }[] };

    expect(sanitized.content[0]?.input).toEqual({ path: PATH, contents: 'hello' });
  });

  it('preserves input fields the structural and content rules would otherwise rewrite', () => {
    const input = {
      path: PATH,
      id: 'external id with spaces',
      type: 'a value that is not an identifier',
      contents: 'Bearer tokens: sk-not-really-a-secret-key',
    };

    const sanitized = sanitizeDurableModelValue({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'fs.write',
      input,
    }) as { readonly input: unknown };

    expect(sanitized.input).toEqual(input);
  });

  // The exemption exists so a replayed ARGUMENT survives, not so credentials
  // become durable: this value lands in SQLite and is rendered verbatim.
  it('still redacts a credential-named field nested inside a tool input', () => {
    const sanitized = sanitizeDurableModelValue({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'http.request',
      input: {
        path: PATH,
        connection: { apiKey: 'live-key-value', password: 'hunter2' },
        headers2: { authorization: 'Bearer abc' },
      },
    }) as { readonly input: Record<string, Record<string, string>> };

    expect(sanitized.input.connection).toEqual({
      apiKey: '[REDACTED]',
      password: '[REDACTED]',
    });
    expect(sanitized.input.headers2?.authorization).toBe('[REDACTED]');
    // The argument that made the exemption necessary is still verbatim.
    expect(sanitized.input.path).toBe(PATH);
  });

  it('keeps a vetted https url in a tool input and redacts a credentialed one', () => {
    const sanitized = sanitizeDurableModelValue({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'http.request',
      input: { url: 'https://example.com/a/b?q=1', fallback: { url: 'https://u:p@example.com/' } },
    }) as { readonly input: { readonly url: string; readonly fallback: { readonly url: string } } };

    expect(sanitized.input.url).toBe('https://example.com/a/b?q=1');
    expect(sanitized.input.fallback.url).toBe('[REDACTED_URL]');
  });

  it('preserves a successful tool output the model reads back', () => {
    const sanitized = sanitizeDurableModelValue({
      type: 'tool-result',
      toolCallId: 'call-1',
      toolName: 'fs.write',
      output: { type: 'json', value: { ok: true, path: PATH, created: true } },
    }) as { readonly output: unknown };

    expect(sanitized.output).toEqual({
      type: 'json',
      value: { ok: true, path: PATH, created: true },
    });
  });

  it('normalizes values a replay payload could not serialize', () => {
    const cyclic: Record<string, unknown> = { path: PATH };
    cyclic.self = cyclic;

    const sanitized = sanitizeDurableModelValue({
      input: {
        nested: cyclic,
        at: new Date('2026-08-01T00:00:00.000Z'),
        big: 9_007_199_254_740_993n,
        broken: Number.POSITIVE_INFINITY,
      },
    }) as { readonly input: Record<string, unknown> };

    expect(sanitized.input.nested).toEqual({ path: PATH, self: '[Circular]' });
    expect(sanitized.input.at).toBe('2026-08-01T00:00:00.000Z');
    expect(sanitized.input.big).toBe('9007199254740993');
    expect(sanitized.input.broken).toBeNull();
  });

  it('keeps an error-shaped tool output out of durable state', () => {
    const sanitized = sanitizeDurableModelValue({
      type: 'tool-result',
      toolCallId: 'call-1',
      toolName: 'fs.write',
      output: { type: 'error-text', value: `EACCES ${PATH}` },
    }) as { readonly output: { readonly value: string } };

    expect(sanitized.output.value).toBe(SAFE_DURABLE_MODEL_ERROR_TEXT);
  });
});

describe('sanitizeDurableModelValue error and secret boundaries', () => {
  it('replaces error fields and scrubs secrets outside replay payloads', () => {
    const sanitized = sanitizeDurableModelValue({
      type: 'tool-error',
      toolCallId: 'call-1',
      error: new Error('provider exploded'),
      text: 'key sk-abcdefgh12345678 leaked',
    }) as { readonly error: unknown; readonly text: string };

    expect(sanitized.error).toBe(SAFE_DURABLE_MODEL_ERROR_TEXT);
    expect(sanitized.text).toBe('key [REDACTED] leaked');
  });

  it('still redacts a private path in prose outside a replay payload', () => {
    const sanitized = sanitizeDurableModelValue({ text: `read ${PATH}` }) as {
      readonly text: string;
    };

    expect(sanitized.text).toBe('read [REDACTED_PATH]');
  });

  it('drops opaque provider metadata', () => {
    const sanitized = sanitizeDurableModelValue({
      text: 'ok',
      providerMetadata: { anthropic: { cacheCreation: 1 } },
      headers: { authorization: 'Bearer abc' },
    }) as Record<string, unknown>;

    expect(sanitized).toEqual({ text: 'ok' });
  });
});
