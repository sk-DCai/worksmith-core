import { readSafeToolError, runtimeIdSchema, runtimeModelIdSchema } from '@worksmith/protocol';
import { redactPrivatePaths } from './private-path-redaction.js';
import { signedReasoningReplay } from './signed-reasoning-replay.js';
import type { ModelStepResult } from './types.js';

export const SAFE_DURABLE_MODEL_ERROR_TEXT = 'The model or tool operation did not complete.';

const PREFIXED_SECRET_PATTERN = /\b(?:sk|pk|api|token|secret)[-_][A-Za-z0-9._-]{8,}\b/giu;
const BEARER_SECRET_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*\b/giu;
const STRUCTURAL_STRING_KEYS = new Set(['kind', 'state', 'type']);
const FINISH_REASONS = new Set([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'other',
]);
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const STRUCTURAL_VALUE_PATTERN = /^[A-Za-z][A-Za-z0-9._:-]{0,127}$/u;
const MIME_TYPE_PATTERN = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u;
const OMITTED_METADATA_KEYS = new Set([
  'headers',
  'providerMetadata',
  'providerOptions',
  'responseHeaders',
]);

/**
 * Property names whose value is a REPLAY PAYLOAD rather than prose: the tool
 * input a resumed run re-dispatches, and the tool output the model reads back.
 * Editing one character inside them changes what the tool DOES. Observed live:
 * an approved write resumed with `[REDACTED_PATH]` substituted for its `path`
 * argument, failed input validation, and the user's file was never written
 * while the receipt still claimed it — and the placeholder was what the UI
 * showed for the call.
 *
 * The exemption is deliberately NARROW — it covers only the rewrites that
 * corrupted that argument:
 *
 *   - free-text CONTENT rewriting (private paths, prefixed secrets, bearer
 *     tokens) is skipped, so an argument survives byte-for-byte;
 *   - the STRUCTURAL validators (`id`/`toolName`/`modelId`/`role`/`type`/
 *     `state`/…) are skipped, since a tool's own vocabulary is not the
 *     runtime's and a valid argument must not become `[REDACTED_ID]`.
 *
 * Everything that guards a CREDENTIAL still applies inside a replay payload: the
 * credential field-name rule, and a `url` carrying userinfo. The private durable
 * payload lands in SQLite (attempt ledger + turn checkpoints), so an `apiKey`
 * nested in a tool input must never be stored as the model produced it.
 * Renderer-facing chunks/UI messages take the stricter public pass below and
 * never reuse this replay exemption.
 *
 * What does NOT apply here is the URL SCHEME rule (F-64). Redacting a non-https
 * URL inside a replay payload edited the argument the resumed run re-dispatches
 * — an approved `http://` fetch received the string `[REDACTED_URL]` — and it
 * bought nothing, because the tool re-runs its own scheme, port and address
 * checks on whatever it is handed and refuses each with its own reason.
 *
 * Structural safety also still applies: an error-shaped payload
 * (`type: 'error-text'`, `state: 'output-error'`, an `error`/`errorText`
 * field, a raw `Error`) is replaced exactly as it is anywhere else, so a
 * failure's text never becomes durable through a tool result. The single
 * exception is a marked, canonical `SafeToolError` — an app-authored refusal
 * validated against the protocol catalog, never provider text.
 */
const REPLAY_PAYLOAD_KEYS = new Set(['input', 'output']);
/** Bulk content fields stay private even when the surrounding tool part is rendered. */
const PUBLIC_PRIVATE_PAYLOAD_KEYS = new Set(['body', 'contents', 'data', 'raw']);

/** Field names whose value is a credential wherever it appears. */
const CREDENTIAL_FIELD_PATTERN = /(?:authorization|credential|password|secret|token|apiKey)/iu;

/**
 * Userinfo in a string the URL parser rejected. Anchored, and the class before
 * the `@` excludes the delimiters that would end an authority, so a failure
 * costs one linear scan rather than a retry per position.
 */
const UNPARSED_URL_USERINFO_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s]*@/u;

/**
 * Produces the JSON-compatible, boundary-safe result used for both the next
 * checkpoint and the atomic attempt ledger. Plain model output is preserved;
 * actual errors, error fields, private paths, secrets, and opaque provider
 * metadata are not durable. Inside a replay payload ({@link
 * REPLAY_PAYLOAD_KEYS}) the free-text content passes through verbatim so the
 * resumed run re-dispatches the SAME call — but a credential-named field is
 * redacted there too.
 */
export function sanitizeModelStepResult(result: ModelStepResult): ModelStepResult {
  const sanitized = sanitizeDurableModelValue(result) as ModelStepResult;
  return Object.freeze({
    ...sanitized,
    // Model messages are the private replay payload; UI messages cross the
    // renderer/public transcript boundary and must receive the stricter pass.
    uiMessages: sanitizePublicModelValue(result.uiMessages) as ModelStepResult['uiMessages'],
  });
}

export function sanitizeDurableModelValue(value: unknown): unknown {
  return sanitizeUnknown(value, new WeakSet<object>(), undefined, false, true);
}

/** Renderer/public projection: never preserve replay-payload string contents. */
export function sanitizePublicModelValue(value: unknown): unknown {
  return sanitizeUnknown(value, new WeakSet<object>(), undefined, false, false);
}

function sanitizeUnknown(
  value: unknown,
  ancestors: WeakSet<object>,
  fieldName?: string,
  replayPayload = false,
  preserveReplayPayload = true
): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return sanitizeStringField(value, fieldName, replayPayload, preserveReplayPayload);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return value.toString(10);
  if (typeof value !== 'object') return null;
  if (value instanceof Error) {
    return { name: 'Error', message: SAFE_DURABLE_MODEL_ERROR_TEXT };
  }
  if (value instanceof Date) return value.toISOString();
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        sanitizeUnknown(item, ancestors, fieldName, replayPayload, preserveReplayPayload)
      );
    }
    const output: Record<string, unknown> = {};
    // Signed reasoning is another private replay payload: changing its text or
    // removing its signature makes the next thinking/tool request invalid.
    // Public/UI passes still omit metadata and sanitize their text as before.
    const signedReasoning = preserveReplayPayload ? signedReasoningReplay(value) : null;
    const discriminator = readOwnDataProperty(value, 'type');
    const state = readOwnDataProperty(value, 'state');
    const errorPayload =
      discriminator === 'error-text' ||
      discriminator === 'tool-error' ||
      discriminator === 'tool-input-error' ||
      discriminator === 'tool-output-error' ||
      state === 'input-error' ||
      state === 'output-error';
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (OMITTED_METADATA_KEYS.has(key)) continue;
      let child: unknown;
      try {
        child = 'value' in descriptor ? descriptor.value : descriptor.get?.call(value);
      } catch {
        continue;
      }
      if (child === undefined) continue;
      if (key === 'stack' || key === 'cause') continue;
      if (key === 'error') {
        // A tool may ASK for its own refusal to survive by returning the marked
        // `SafeToolError` contract. The ask is honoured only for a byte-for-byte
        // canonical catalog entry (@worksmith/protocol safe-tool-error), so the
        // preserved text is always one this repo authored — provider output,
        // Error objects and Node errnos still fail closed to the generic text.
        // `errorText` is string-typed by the chunk contract and stays blanked.
        output[key] = readSafeToolError(child) ?? SAFE_DURABLE_MODEL_ERROR_TEXT;
        continue;
      }
      if (key === 'errorText') {
        output[key] = SAFE_DURABLE_MODEL_ERROR_TEXT;
        continue;
      }
      if (errorPayload && (key === 'value' || key === 'message')) {
        output[key] = SAFE_DURABLE_MODEL_ERROR_TEXT;
        continue;
      }
      if (
        !preserveReplayPayload &&
        discriminator === 'tool-input-delta' &&
        key === 'inputTextDelta'
      ) {
        // Provider streams expose the JSON argument before the validated
        // tool-input-available chunk. Persisting those fragments would bypass
        // the public replay-payload redaction one token at a time. The locked
        // SDK runner suppresses these raw public deltas and synthesizes one
        // valid JSON delta from the redacted tool-input-available value.
        output[key] = '';
        continue;
      }
      if (!preserveReplayPayload && replayPayload && PUBLIC_PRIVATE_PAYLOAD_KEYS.has(key)) {
        output[key] = '[REDACTED]';
        continue;
      }
      const childReplayPayload = replayPayload || REPLAY_PAYLOAD_KEYS.has(key);
      output[key] = sanitizeUnknown(
        child,
        ancestors,
        key,
        childReplayPayload,
        preserveReplayPayload
      );
    }
    return signedReasoning ? { ...output, ...signedReasoning } : output;
  } finally {
    ancestors.delete(value);
  }
}

function readOwnDataProperty(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function sanitizeStringField(
  value: string,
  fieldName?: string,
  replayPayload = false,
  preserveReplayPayload = true
): string {
  if (
    !preserveReplayPayload &&
    replayPayload &&
    fieldName !== undefined &&
    PUBLIC_PRIVATE_PAYLOAD_KEYS.has(fieldName)
  ) {
    return '[REDACTED]';
  }
  // Structural validators speak the RUNTIME's vocabulary; a replayed argument
  // speaks the tool's, so they are skipped inside a replay payload.
  if (!replayPayload || !preserveReplayPayload) {
    if (fieldName && (fieldName === 'id' || fieldName.endsWith('Id'))) {
      if (fieldName === 'id' && value === '') return value;
      return runtimeIdSchema.safeParse(value).success ? value : '[REDACTED_ID]';
    }
    if (fieldName === 'toolName') {
      return runtimeIdSchema.safeParse(value).success ? value : '[REDACTED_ID]';
    }
    if (fieldName === 'modelId') {
      return runtimeModelIdSchema.safeParse(value).success ? value : '[REDACTED_ID]';
    }
    if (fieldName === 'finishReason') return FINISH_REASONS.has(value) ? value : '[REDACTED]';
    if (fieldName === 'role') return ROLES.has(value) ? value : '[REDACTED]';
    if (fieldName === 'mediaType') return MIME_TYPE_PATTERN.test(value) ? value : '[REDACTED]';
    if (fieldName && STRUCTURAL_STRING_KEYS.has(fieldName)) {
      return STRUCTURAL_VALUE_PATTERN.test(value) ? value : '[REDACTED]';
    }
  }
  // Credential rules apply EVERYWHERE, replay payload or not: this value is
  // durable and rendered, and nothing downstream scrubs it.
  if (fieldName && CREDENTIAL_FIELD_PATTERN.test(fieldName)) return '[REDACTED]';
  // A URL carrying userinfo IS a credential, so it is refused ahead of the
  // replay exemption like any other. Nothing honest is lost: `checkUrl` refuses
  // `user:pass@host` outright, so no such call can ever have been approved.
  if (fieldName === 'url' && hasEmbeddedCredentials(value)) return '[REDACTED_URL]';
  // Replay preservation wins here, and the ORDER is the whole fix (F-64). The
  // scheme rule below used to run first and answered `[REDACTED_URL]` for any
  // non-https URL — including inside a replay payload, whose entire purpose is
  // that the resumed run re-dispatches the SAME call. Live: an approved
  // `http://` fetch was dispatched the literal placeholder, failed as an
  // invalid address, and raised a second card for a string the user never saw.
  // The scheme allowlist belongs to the tool, which has a distinct refusal for
  // each of scheme/port/private-address, and to the passes below, which are
  // read rather than re-dispatched.
  if (replayPayload && preserveReplayPayload) return value;
  if (fieldName === 'url') return sanitizeUrl(value);
  const scrubbed = value
    .replace(PREFIXED_SECRET_PATTERN, '[REDACTED]')
    .replace(BEARER_SECRET_PATTERN, '[REDACTED]');
  // The private-path pass does NOT touch the assistant's own prose on the public
  // renderer pass (F-67). The path there is the USER'S OWN path in the user's own
  // chat, the model already holds it in context (history is wired) and re-states
  // it regardless, so redacting the echo protects nothing — while it corrupts a
  // remediation sentence whose meaning IS the folder name. Every tool argument,
  // tool output and other structured field still redacts (this branch when the
  // field is anything but bare prose, or on the durable pass), and a credential
  // is still scrubbed above regardless of where it appears.
  //
  // Prose reaches this pass two ways, and BOTH carry the rendered transcript:
  //   - `text`  — an assembled `{ type: 'text' | 'reasoning', text }` UI part;
  //   - `delta` — a streamed `text-delta` / `reasoning-delta` UIMessageChunk,
  //               which `sanitizePublicChunk` runs the public pass over and the
  //               renderer accumulates into `task_turns.assistant_json`.
  // `delta` is prose-only in the chunk union (a tool argument streams as
  // `inputTextDelta`, blanked above); a tool OUTPUT's `text` is a replay payload
  // and is excluded here, so it still redacts.
  const isProse = !replayPayload && (fieldName === 'text' || fieldName === 'delta');
  if (isProse && !preserveReplayPayload) return scrubbed;
  // Everything else hides each private path WHOLE, spaces included (PRIV-1): a
  // value that is a path becomes the placeholder, and a path inside longer text
  // ends at its last separator, extension or closing delimiter, so a markdown
  // code span keeps its closing backtick (F-67 / the F-54 family). Durable prose
  // ends a path at the first stop that could also sit inside a name, so its
  // sentence still reads; every other field hides on to the next hard stop
  // instead, so no word of the name leaks (PRIV-2).
  return redactPrivatePaths(scrubbed, isProse ? 'prose' : 'record');
}

/**
 * Whether a URL-shaped value carries a username or password.
 *
 * The parser decides when it can, because it knows the cases a reader does not:
 * `https://example.com@evil.test/` has `example.com` as its USERNAME. When the
 * value does not parse at all, the userinfo shape is asked for directly rather
 * than assumed absent — anchored and single-pass, so no input backtracks.
 */
function hasEmbeddedCredentials(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.username.length > 0 || parsed.password.length > 0;
  } catch {
    return UNPARSED_URL_USERINFO_PATTERN.test(value);
  }
}

/**
 * The display/durable projection of a URL, for every pass that is READ rather
 * than re-dispatched. Non-https is redacted here and only here: a renderer may
 * turn this string into a link, and the set of schemes safe to hand a link is
 * smaller than the set `web.fetch` will consider.
 */
function sanitizeUrl(value: string): string {
  if (value.startsWith('worksmith-artifact://') || value.startsWith('data:')) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:') return '[REDACTED_URL]';
    // A vetted https URL still gets the content pass.
    return sanitizeStringField(value);
  } catch {
    return '[REDACTED_URL]';
  }
}
