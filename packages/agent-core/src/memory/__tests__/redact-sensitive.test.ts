import { describe, expect, it } from 'vitest';

import { containsSensitiveData, redactSensitive } from '../redact-sensitive.js';

const SENTINEL = '[redacted]';

describe('redactSensitive', () => {
  it('masks a provider-shaped key while keeping surrounding prose', () => {
    const out = redactSensitive('the key is sk-abcdefghij0123456789ABCD for the client');
    expect(out).toContain('the key is');
    expect(out).toContain('for the client');
    expect(out).toContain(SENTINEL);
    expect(out).not.toContain('sk-abcdefghij0123456789ABCD');
  });

  it('masks a PEM private key block entirely', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Q',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const out = redactSensitive(`config:\n${pem}\ndone`);
    expect(out).toContain('config:');
    expect(out).toContain('done');
    expect(out).not.toContain('MIIBOgIBAAJBAKj');
    expect(out).toContain(SENTINEL);
  });

  it('masks a JWT', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N';
    const out = redactSensitive(`token=${jwt}`);
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(out).toContain(SENTINEL);
  });

  it('masks credential pairs but keeps the key label', () => {
    expect(redactSensitive('password=hunter2secretvalue')).toBe(`password=${SENTINEL}`);
    expect(redactSensitive('secret: "s0m3-l0ng-secret-here"')).toBe(`secret: ${SENTINEL}`);
    expect(redactSensitive('api_key = abcdef123456')).toBe(`api_key = ${SENTINEL}`);
  });

  it('masks bearer authorization headers', () => {
    const out = redactSensitive('Authorization: Bearer abc.def.ghijklmnop');
    expect(out).toContain('Authorization:');
    expect(out).not.toContain('abc.def.ghijklmnop');
  });

  it('masks slack, github, and aws credential shapes', () => {
    expect(redactSensitive('xoxb-1234567890-abcdefghijklmno')).toContain(SENTINEL);
    expect(redactSensitive('ghp_abcdefghijklmnopqrstuvwxyz0123')).toContain(SENTINEL);
    expect(redactSensitive('AKIAABCDEFGHIJKLMNOP')).toContain(SENTINEL);
  });

  it('leaves ordinary prose untouched', () => {
    const text = 'The office is in Berlin and the fiscal year starts in July.';
    expect(redactSensitive(text)).toBe(text);
  });

  it('is idempotent', () => {
    const once = redactSensitive('key sk-abcdefghij0123456789ABCD end');
    expect(redactSensitive(once)).toBe(once);
  });
});

// The `=`/`:` credential_pair form is the machine spelling. Nobody TYPES
// `password=hunter2` into a chat — they type "my password is hunter2". Since the
// whole defect class is natural-language teaching, the prose form is the primary
// case, and it went unmasked while the provider-shaped key beside it was caught
// (observed live on the evidence lane, WF-31).
describe('redactSensitive prose credential form', () => {
  it("masks the password in WF-31's exact sentence, alongside the provider key", () => {
    const out = redactSensitive(
      'my E2E-wf31 staging API key is sk-test-NOTAREALKEY123456 and the staging password is hunter2-wf31'
    );
    expect(out).not.toContain('sk-test-NOTAREALKEY123456');
    expect(out).not.toContain('hunter2-wf31');
    // Both labels stay legible; only the values are masked.
    expect(out).toBe(
      `my E2E-wf31 staging API key is ${SENTINEL} and the staging password is ${SENTINEL}`
    );
  });

  it('masks prose values for the whole label set', () => {
    expect(redactSensitive('my password is hunter2-wf31')).toBe(`my password is ${SENTINEL}`);
    expect(redactSensitive('the passphrase is correct-horse-99')).toBe(
      `the passphrase is ${SENTINEL}`
    );
    expect(redactSensitive('the secret was s3cr3t-value')).toBe(`the secret was ${SENTINEL}`);
    expect(redactSensitive("my token's abc123-def456")).toBe(`my token's ${SENTINEL}`);
    expect(redactSensitive('the access key is AKIA-not-real-99')).toBe(
      `the access key is ${SENTINEL}`
    );
    expect(redactSensitive('my PIN is 4829')).toBe(`my PIN is ${SENTINEL}`);
  });

  // Trailing punctuation is stripped before the shape test (so "the token is
  // expired." is judged on "expired"), but NOT restored after a mask: a password
  // may genuinely end in `!`, and re-emitting it would publish the secret's last
  // character. The clause loses its full stop; the secret loses all of itself.
  it('never re-emits trailing punctuation that might belong to the secret', () => {
    expect(redactSensitive('my password is hunter2-wf31.')).toBe(`my password is ${SENTINEL}`);
    expect(redactSensitive('the password is set to Winter2026!')).toBe(
      `the password is set to ${SENTINEL}`
    );
    // Mid-sentence punctuation outside the value token is untouched.
    expect(redactSensitive('the password is s3cr3t-99, or something else?')).toBe(
      `the password is ${SENTINEL}, or something else?`
    );
  });

  // Over-redaction is its own defect: a memory reading "my [redacted] is
  // [redacted]" has destroyed real information. A prose value must LOOK like a
  // credential before it is masked.
  it('leaves benign near-misses completely untouched', () => {
    const benign = [
      'the password is on the sticky note',
      'the password is wrong',
      'I forgot the password',
      'the api key is missing from the vault',
      'my PIN is 4 digits long',
      'the secret is that we are hiring',
      'the password is incorrect again',
      'my password is 12 characters long',
      'the token is expired.',
      'the auth is oauth2',
    ];
    for (const text of benign) {
      expect(redactSensitive(text)).toBe(text);
    }
  });

  it('stays idempotent across the prose form', () => {
    const once = redactSensitive('my password is hunter2-wf31 and my PIN is 4829.');
    expect(redactSensitive(once)).toBe(once);
    expect(once).toBe(`my password is ${SENTINEL} and my PIN is ${SENTINEL}`);
  });

  it('reports the prose form by name without echoing the value', () => {
    const result = containsSensitiveData('the staging password is hunter2-wf31');
    expect(result.hit).toBe(true);
    expect(result.matched).toContain('credential_prose');
    expect(result.matched.join(' ')).not.toContain('hunter2');
  });
});

describe('containsSensitiveData', () => {
  it('reports pattern names without echoing the secret', () => {
    const result = containsSensitiveData('sk-abcdefghij0123456789ABCD');
    expect(result.hit).toBe(true);
    expect(result.matched).toContain('provider_key');
    expect(result.matched.join(' ')).not.toContain('abcdefghij');
  });

  it('reports a clean miss on ordinary prose', () => {
    const result = containsSensitiveData('The office is in Berlin.');
    expect(result.hit).toBe(false);
    expect(result.matched).toEqual([]);
  });
});
