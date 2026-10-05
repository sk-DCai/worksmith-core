import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_INTERRUPTION_CAUSE_KINDS,
  attemptInterruptionCauseSchema,
} from '../src/runtime/attempt-interruption-cause.js';

// INTERRUPT-CAUSE-1 (CX-1299 F1): the durable cause is a closed vocabulary, and
// each code belongs to the one kind that carries it. An identifier-shaped value
// that no whitelist names is refused, whatever its kind.

const accepts = (cause: unknown) => attemptInterruptionCauseSchema.safeParse(cause).success;

describe('the closed interruption cause', () => {
  it.each([
    [{ kind: 'transport_error', code: 'ECONNRESET' }],
    [{ kind: 'transport_error', code: 'ETIMEDOUT' }],
    [{ kind: 'transport_error', code: 'EAI_AGAIN' }],
    [{ kind: 'transport_error', code: 'UND_ERR_CONNECT_TIMEOUT' }],
    [{ kind: 'transport_error', code: 'UND_ERR_SOCKET' }],
    [{ kind: 'spend_refused', code: 'over_ceiling' }],
    [{ kind: 'spend_refused', code: 'suspended' }],
    [{ kind: 'spend_refused', code: 'unpriced_model' }],
    [{ kind: 'spend_refused', code: 'duplicate_attempt' }],
    [{ kind: 'provider_rejected', code: 'invalid_request', status: 400 }],
    [{ kind: 'provider_rejected', code: 'credential', status: 403 }],
    [{ kind: 'provider_rejected', code: 'rate_limited', status: 429 }],
    [{ kind: 'provider_error', status: 503 }],
  ])('accepts %o', (cause) => {
    expect(accepts(cause)).toBe(true);
  });

  it('accepts every kind that carries no detail on its own', () => {
    const detailed = ['transport_error', 'spend_refused', 'provider_rejected', 'provider_error'];
    for (const kind of ATTEMPT_INTERRUPTION_CAUSE_KINDS.filter((k) => !detailed.includes(k)))
      expect(accepts({ kind }), kind).toBe(true);
  });

  it.each([
    [
      'an identifier-shaped code no whitelist names',
      { kind: 'transport_error', code: 'ConnectionFailed' },
    ],
    ['a provider exception name', { kind: 'transport_error', code: 'ThrottlingException' }],
    ['a local errno', { kind: 'transport_error', code: 'EACCES' }],
    ['a refusal kind as a network code', { kind: 'transport_error', code: 'over_ceiling' }],
    ['a network code as a refusal', { kind: 'spend_refused', code: 'ECONNRESET' }],
    ['an unknown refusal', { kind: 'spend_refused', code: 'over_budget' }],
    [
      'a spend refusal as a rejection',
      { kind: 'provider_rejected', code: 'suspended', status: 400 },
    ],
    ['a code on a kind that carries none', { kind: 'cancelled', code: 'ECONNRESET' }],
    ['a code on a stall', { kind: 'stall_open_tool_input', code: 'UND_ERR_BODY_TIMEOUT' }],
    ['a code on a provider error', { kind: 'provider_error', code: 'ECONNRESET', status: 500 }],
    ['a status on a transport error', { kind: 'transport_error', code: 'ECONNRESET', status: 502 }],
    [
      'a 5xx pre-acceptance rejection',
      { kind: 'provider_rejected', code: 'credential', status: 500 },
    ],
    ['a transport error with no code', { kind: 'transport_error' }],
    ['a provider error with no status', { kind: 'provider_error' }],
    ['a message for a code', { kind: 'transport_error', code: 'connect to https://example.test' }],
    ['an over-long undici code', { kind: 'transport_error', code: `UND_ERR_${'A'.repeat(60)}` }],
    ['an unknown field', { kind: 'unknown', detail: 'socket hang up' }],
  ])('refuses %s', (_label, cause) => {
    expect(accepts(cause)).toBe(false);
  });
});
