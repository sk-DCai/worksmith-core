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
