// The durable sanitizer's boundary: it must keep error text, secrets and opaque
// provider metadata out of durable state WITHOUT editing the payloads a resumed
// run replays. A live approval resume died here — the tool input's `path` was
// rewritten to `[REDACTED_PATH]`, so the approved write never happened.

import { createSafeToolError, SAFE_TOOL_ERROR_KIND } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';

import {
  SAFE_DURABLE_MODEL_ERROR_TEXT,
  sanitizeDurableModelValue,
  sanitizePublicModelValue,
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

  /*
   * F-64 (live, slot vfy-fetch): the model called `web.fetch` with an http://
   * URL and the card named it correctly — then the approved REPLAY dispatched
   * the literal string `[REDACTED_URL]` as the tool's real input, so the fetch
   * failed "not a valid web address" and a SECOND card was raised for the
   * placeholder. The scheme rule belongs to the TOOL, which has a distinct
   * reason for every refusal, and to the passes that are read rather than
   * re-dispatched. A replay payload carries the byte-exact approved value.
   */
  it.each([
    'http://example.com/',
    'ftp://example.com/pub',
    'https://example.com:8443/status',
    'http://localhost:8080/admin',
  ])('re-dispatches %s byte-for-byte from a replay payload', (url) => {
    const sanitized = sanitizeDurableModelValue({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'web.fetch',
      input: { url },
    }) as { readonly input: { readonly url: string } };

    expect(sanitized.input.url).toBe(url);
  });

  it('still redacts a non-https url OUTSIDE a replay payload', () => {
    const sanitized = sanitizeDurableModelValue({ url: 'http://example.com/' }) as {
      readonly url: string;
    };

    expect(sanitized.url).toBe('[REDACTED_URL]');
  });

  it('still redacts a non-https url in the public renderer pass, replay payload or not', () => {
    const sanitized = sanitizePublicModelValue({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'web.fetch',
      input: { url: 'http://example.com/' },
    }) as { readonly input: { readonly url: string } };

    expect(sanitized.input.url).toBe('[REDACTED_URL]');
  });

  // The reason the URL rule was inside the replay exemption in the first place:
  // a userinfo-bearing URL is a credential, the durable payload lands in SQLite,
  // and `checkUrl` refuses one anyway — so nothing honest is lost by redacting it.
  it('never lets a url-embedded credential through any of the three passes', () => {
    const credentialed = 'https://user:hunter2@example.com/';
    const call = {
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'web.fetch',
      input: { url: credentialed },
    };
    const replayUrl = (sanitized: unknown): string =>
      (sanitized as { readonly input: { readonly url: string } }).input.url;

    expect(replayUrl(sanitizeDurableModelValue(call))).toBe('[REDACTED_URL]');
    expect(replayUrl(sanitizePublicModelValue(call))).toBe('[REDACTED_URL]');
    expect((sanitizeDurableModelValue({ url: credentialed }) as { url: string }).url).toBe(
      '[REDACTED_URL]'
    );
    expect(JSON.stringify(sanitizeDurableModelValue(call))).not.toContain('hunter2');
  });

  // The WHATWG parser reads `example.com` here as the USERNAME and `evil.com`
  // as the host, so this is a credential shape too — and one that reads like a
  // plain URL to a human skimming a durable row.
  it('redacts a userinfo-bearing url the parser would not call credentialed at a glance', () => {
    const sanitized = sanitizeDurableModelValue({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'web.fetch',
      input: { url: 'https://example.com@evil.example.org/' },
    }) as { readonly input: { readonly url: string } };

    expect(sanitized.input.url).toBe('[REDACTED_URL]');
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

/**
 * The app's OWN refusals are the one thing the error rule was never meant to
 * eat. Four structurally different filesystem failures used to reach the user
 * as one causeless sentence, so the agent guessed — and a blocked permission
 * boundary was indistinguishable from an I/O error.
 */
describe('sanitizeDurableModelValue app-authored tool errors', () => {
  const toolResult = (error: unknown) => ({
    type: 'tool-result',
    toolCallId: 'call-1',
    toolName: 'fs.read',
    output: { type: 'json', value: { ok: false, error } },
  });

  const readError = (sanitized: unknown): unknown =>
    (sanitized as { readonly output: { readonly value: { readonly error: unknown } } }).output.value
      .error;

  it('keeps the marked, canonical failure with its code and message intact', () => {
    expect(
      readError(sanitizeDurableModelValue(toolResult(createSafeToolError('not_found'))))
    ).toEqual({ kind: SAFE_TOOL_ERROR_KIND, code: 'not_found', message: 'No such file.' });
  });

  it('lets each of the four live failures reach the transcript distinguishably', () => {
    const messages = (['not_found', 'not_a_file', 'write_failed', 'out_of_grant'] as const).map(
      (reason) =>
        (
          readError(sanitizeDurableModelValue(toolResult(createSafeToolError(reason)))) as {
            readonly message: string;
          }
        ).message
    );

    expect(messages).toEqual([
      'No such file.',
      'That path is not a file.',
      'The file could not be saved.',
      'That location is outside the folders this agent may use. Add the folder under Access to allow it.',
    ]);
    expect(messages).not.toContain(SAFE_DURABLE_MODEL_ERROR_TEXT);
  });

  it('survives the public renderer projection too', () => {
    const sanitized = sanitizePublicModelValue({
      type: 'tool-output-available',
      toolCallId: 'call-1',
      output: { ok: false, error: createSafeToolError('out_of_grant') },
    }) as { readonly output: { readonly error: { readonly message: string } } };

    expect(sanitized.output.error.message).toBe(
      'That location is outside the folders this agent may use. Add the folder under Access to allow it.'
    );
  });

  it('is idempotent, so the second sanitization pass does not blank it', () => {
    const once = sanitizeDurableModelValue(toolResult(createSafeToolError('not_a_file')));

    expect(readError(sanitizeDurableModelValue(once))).toEqual(readError(once));
  });

  // The security property. The marker is an ASK, not a bypass: only a byte-for-byte
  // canonical catalog entry is honoured, so provider output cannot ride through it.
  it('still blanks untrusted error payloads, marked or not', () => {
    const untrusted: readonly unknown[] = [
      new Error(`EACCES ${PATH}`),
      `EACCES: permission denied, open ${PATH}`,
      { code: 'ENOENT', message: `ENOENT: no such file or directory, open ${PATH}` },
      { name: 'Error', message: 'provider exploded', stack: `at ${PATH}` },
      // Marker present, message the app never authored.
      { kind: SAFE_TOOL_ERROR_KIND, code: 'io_error', message: `EACCES ${PATH}` },
      // Marker + canonical message, plus a smuggled property.
      { ...createSafeToolError('not_found'), detail: `stat failed at ${PATH}` },
      // Canonical message, marker missing.
      { code: 'not_found', message: 'No such file.' },
    ];

    for (const error of untrusted) {
      expect(readError(sanitizeDurableModelValue(toolResult(error)))).toBe(
        SAFE_DURABLE_MODEL_ERROR_TEXT
      );
    }
  });

  it('never lets a structured payload through the string-typed errorText field', () => {
    const sanitized = sanitizeDurableModelValue({
      type: 'tool-output-error',
      toolCallId: 'call-1',
      errorText: createSafeToolError('not_found'),
    }) as { readonly errorText: unknown };

    expect(sanitized.errorText).toBe(SAFE_DURABLE_MODEL_ERROR_TEXT);
  });
});

/*
 * `PUBLIC_PRIVATE_PAYLOAD_KEYS` blanks `body`, `contents`, `data` and `raw`
 * inside a replay payload — in the PUBLIC pass only. A tool that named its
 * output one of those would pass every durable-pass assertion and still render
 * `[REDACTED]` in the transcript the user reads. `fs.search` named its excerpt
 * field `text` for this reason; `shell.run` names its streams `stdout` and
 * `stderr`, and both passes are asserted because only one of them would catch
 * a rename.
 */
describe('a command result crosses both sanitizer passes intact', () => {
  const commandOutput = {
    type: 'tool-output-available',
    toolCallId: 'call-1',
    output: {
      ok: true,
      path: '/Users/tester/Design',
      command: 'git status --short',
      exitCode: 0,
      stdout: ' M hero.md\n?? draft.md\n',
      stderr: '',
    },
  };

  it('keeps the streams in the durable pass', () => {
    const sanitized = sanitizeDurableModelValue(commandOutput) as {
      readonly output: { readonly stdout: string; readonly command: string };
    };

    expect(sanitized.output.stdout).toBe(' M hero.md\n?? draft.md\n');
    expect(sanitized.output.command).toBe('git status --short');
  });

  it('keeps the streams in the public pass', () => {
    const sanitized = sanitizePublicModelValue(commandOutput) as {
      readonly output: { readonly stdout: string; readonly command: string };
    };

    expect(sanitized.output.stdout).toBe(' M hero.md\n?? draft.md\n');
    expect(sanitized.output.stdout).not.toBe('[REDACTED]');
    expect(sanitized.output.command).toBe('git status --short');
  });
});

/*
 * The same trap, one tool later, and sharper: `body` is the single most natural
 * name for the thing an HTTP fetch returns. `web.fetch` names it `text`, and
 * both passes are asserted because only the PUBLIC one would catch a rename to
 * `body` — the durable pass keeps all four keys.
 */
describe('a fetch result crosses both sanitizer passes intact', () => {
  const fetchOutput = {
    type: 'tool-output-available',
    toolCallId: 'call-1',
    output: {
      ok: true,
      url: 'https://example.com/guide',
      status: 200,
      contentType: 'text/html',
      text: '<UNTRUSTED_FETCHED_CONTENT>Heading Body copy.</UNTRUSTED_FETCHED_CONTENT>',
    },
  };

  it('keeps the fetched text in the durable pass', () => {
    const sanitized = sanitizeDurableModelValue(fetchOutput) as {
      readonly output: { readonly text: string; readonly url: string };
    };

    expect(sanitized.output.text).toContain('Heading Body copy.');
    expect(sanitized.output.url).toBe('https://example.com/guide');
  });

  it('keeps the fetched text in the public pass', () => {
    const sanitized = sanitizePublicModelValue(fetchOutput) as {
      readonly output: { readonly text: string; readonly url: string };
    };

    expect(sanitized.output.text).toContain('Heading Body copy.');
    expect(sanitized.output.text).not.toBe('[REDACTED]');
    expect(sanitized.output.url).toBe('https://example.com/guide');
  });

  it('proves the trap is real: the same value under `body` IS blanked publicly', () => {
    const asBody = {
      ...fetchOutput,
      output: { ok: true, body: 'Heading Body copy.' },
    };
    const durable = sanitizeDurableModelValue(asBody) as {
      readonly output: { readonly body: string };
    };
    const publicPass = sanitizePublicModelValue(asBody) as {
      readonly output: { readonly body: string };
    };

    expect(durable.output.body).toBe('Heading Body copy.');
    expect(publicPass.output.body).toBe('[REDACTED]');
  });
});

/*
 * F-67 (live, slots acc-transcript + acc-fetch): the private-path redaction
 * reached the assistant's OWN natural-language answer in the PUBLIC (uiMessages)
 * projection. Two harms, one root cause — a per-value substitution hitting text
 * it should not (the F-54 family):
 *
 *   1. It corrupted a remediation sentence whose meaning depends on the path.
 *      `Add `/…/testroot` (or a parent) under Access` rendered as
 *      `Add `[REDACTED_PATH] (or a parent) under Access` — the folder to
 *      re-grant is the one word removed, and the greedy `[^\s"'<>]*` tail ate
 *      the CLOSING inline-code backtick, leaving the markdown span open.
 *   2. It hid nothing: the model already holds the real path in context (history
 *      is wired), so it re-states the un-redacted path two sentences later; the
 *      placeholder only makes the answer look broken.
 *
 * Scope decision: the private-path pass no longer edits the assistant's PROSE on
 * the public pass — a `text` part that is not a tool replay payload. Every tool
 * argument, tool output and structured field still redacts (a path is the user's
 * own path in the user's own chat; a tool ARG is a value the runtime acts on).
 * Secrets/bearer tokens are still scrubbed everywhere, prose included, because an
 * echoed credential is a genuine leak. The durable pass is unchanged.
 */
describe('F-67: private-path redaction must not corrupt the assistant prose', () => {
  const proseText = (sanitized: unknown): string =>
    (sanitized as { readonly parts: readonly { readonly text: string }[] }).parts[0]?.text ?? '';

  const assistantMessage = (text: string) => ({
    id: 'assistant-1',
    role: 'assistant',
    parts: [{ type: 'text', text }],
  });

  it('leaves a remediation sentence grammatical, backticks balanced, folder named', () => {
    const remediation = 'Add `/Users/tester/Design/testroot` (or a parent) under Access.';

    expect(proseText(sanitizePublicModelValue(assistantMessage(remediation)))).toBe(remediation);
  });

  it('leaves an echoed path in the answer intact, so it matches the un-redacted restatement', () => {
    const answer =
      'fs_list — path: /Users/tester/Documents/testroot returned out_of_grant; ' +
      'add /Users/tester/Documents/testroot under Access.';

    expect(proseText(sanitizePublicModelValue(assistantMessage(answer)))).toBe(answer);
  });

  // The rendered transcript is accumulated from the PUBLIC CHUNK stream, so the
  // prose path arrives in a `text-delta` chunk's `delta` — not the assembled
  // `text` part. This is the field the live acc-transcript/acc-fetch bug flowed
  // through; the exemption must cover it or the fix never reaches the screen.
  it('leaves a private path in a streamed text-delta prose chunk intact', () => {
    const sanitized = sanitizePublicModelValue({
      type: 'text-delta',
      id: 'msg-1',
      delta: 'Add `/Users/tester/Design/testroot` (or a parent) under Access.',
    }) as { readonly delta: string };

    expect(sanitized.delta).toBe('Add `/Users/tester/Design/testroot` (or a parent) under Access.');
  });

  it('leaves a private path in a streamed reasoning-delta chunk intact', () => {
    const sanitized = sanitizePublicModelValue({
      type: 'reasoning-delta',
      id: 'reason-1',
      delta: 'The blocked write was under /Users/tester/Documents/testroot.',
    }) as { readonly delta: string };

    expect(sanitized.delta).toBe('The blocked write was under /Users/tester/Documents/testroot.');
  });

  // The sibling field a STREAMED tool argument uses is `inputTextDelta`, and it
  // must stay blanked on the public pass — the prose exemption does not widen to
  // tool-argument streaming.
  it('still blanks a streamed tool-argument delta on the public pass', () => {
    const sanitized = sanitizePublicModelValue({
      type: 'tool-input-delta',
      toolCallId: 'call-1',
      inputTextDelta: '{"path":"/Users/tester/Design/secret.md"}',
    }) as { readonly inputTextDelta: string };

    expect(sanitized.inputTextDelta).toBe('');
  });

  it('still scrubs a genuine secret the model echoes into its prose', () => {
    expect(
      proseText(sanitizePublicModelValue(assistantMessage('your key sk-abcdefgh12345678 is set')))
    ).toBe('your key [REDACTED] is set');
  });

  it('still redacts a private path in a tool-call INPUT on the public pass', () => {
    const sanitized = sanitizePublicModelValue({
      type: 'tool-input-available',
      toolCallId: 'call-1',
      toolName: 'fs.write',
      input: { path: '/Users/tester/Design/secret.md' },
    }) as { readonly input: { readonly path: string } };

    expect(sanitized.input.path).toBe('[REDACTED_PATH]');
  });

  // The unclosed-backtick bug must die wherever the path pass DOES run, not only
  // where the prose exemption spares it. The durable pass still redacts prose
  // paths (asserted above), so it is the scope-independent witness.
  it('never strips a closing inline-code backtick when it redacts a path (durable prose)', () => {
    const sanitized = sanitizeDurableModelValue({
      text: 'Add `/Users/tester/Design/hero.md` under Access.',
    }) as { readonly text: string };

    expect(sanitized.text).toBe('Add `[REDACTED_PATH]` under Access.');
  });

  it('never strips a closing backtick when it redacts a path inside a public tool output', () => {
    const sanitized = sanitizePublicModelValue({
      type: 'tool-output-available',
      toolCallId: 'call-1',
      output: { text: 'listing `/Users/tester/Design/hero.md` failed' },
    }) as { readonly output: { readonly text: string } };

    expect(sanitized.output.text).toBe('listing `[REDACTED_PATH]` failed');
  });
});

it('preserves only signed reasoning continuity in private replay while public metadata stays stripped', () => {
  const part = {
    type: 'reasoning',
    text: 'Read /Users/tester/private.md with token-example-private-value.',
    providerOptions: {
      bedrock: { signature: 'signed-exact-text', apiKey: 'never-keep' },
      gateway: { byok: { secret: 'never-keep' } },
    },
  };
  const privatePart = sanitizeDurableModelValue(part);
  expect(privatePart).toEqual({
    type: 'reasoning',
    text: part.text,
    providerOptions: { bedrock: { signature: 'signed-exact-text' } },
  });
  const publicPart = sanitizePublicModelValue(part);
  expect(publicPart).not.toHaveProperty('providerOptions');
  expect(JSON.stringify(publicPart)).not.toContain('signed-exact-text');
  expect(JSON.stringify(publicPart)).not.toContain('token-example-private-value');
  expect(sanitizeDurableModelValue({ ...part, type: 'text' })).not.toHaveProperty(
    'providerOptions'
  );
});

// Bedrock returns Sol's encrypted reasoning as the documented opaque
// `redactedContent` (surfaced by @ai-sdk/amazon-bedrock 5.0.59 under both the
// `amazonBedrock` and `bedrock` namespaces). Private replay must hand it back
// byte-for-byte under its own name — the provider serialises it as
// `reasoningContent.redactedContent`, so renaming it to the legacy
// `redactedData` would replay the wrong request shape — while the public pass
// and the visible text never carry it.
describe('opaque redactedContent continuity', () => {
  const opaque = 'SYNTHETIC_REDACTED_CONTENT_NOT_REAL_BYTES==';
  const part = {
    type: 'reasoning',
    text: '',
    providerMetadata: {
      amazonBedrock: { redactedContent: opaque, cacheCreation: 1 },
      bedrock: { redactedContent: opaque, apiKey: 'never-keep' },
      gateway: { redactedContent: opaque },
    },
  };

  it('preserves the exact value under its own name in both namespaces and strips the rest', () => {
    expect(sanitizeDurableModelValue(part)).toEqual({
      type: 'reasoning',
      text: '',
      providerMetadata: {
        amazonBedrock: { redactedContent: opaque },
        bedrock: { redactedContent: opaque },
      },
    });
  });

  it('keeps legacy redactedData and a signature working beside it', () => {
    const legacy = {
      type: 'reasoning',
      text: 'signed text',
      providerOptions: {
        bedrock: { signature: 'sig', redactedData: 'legacy-blob', redactedContent: opaque },
      },
    };
    expect(sanitizeDurableModelValue(legacy)).toEqual(legacy);
  });

  it('never projects the opaque value as visible text or lets it through the public pass', () => {
    const durable = JSON.stringify(sanitizeDurableModelValue(part));
    expect(durable).not.toContain('never-keep');
    expect(durable).not.toContain('gateway');
    const publicPart = sanitizePublicModelValue(part);
    expect(publicPart).not.toHaveProperty('providerMetadata');
    expect(JSON.stringify(publicPart)).not.toContain(opaque);
    expect((sanitizeDurableModelValue(part) as { text: string }).text).toBe('');
    expect(sanitizeDurableModelValue({ ...part, type: 'text' })).not.toHaveProperty(
      'providerMetadata'
    );
  });
});
