// ID-REDACT-1. A length rule used to blank every 32+ character run, so Drive,
// Gmail and Sheets ids reached the model as [REDACTED] and the agent could not
// download, upload or read by id. Secrets are now found by shape and context.
// Every credential below is an obviously fake value assembled at run time, so
// no real-looking key sits in this source.

import { describe, expect, it } from 'vitest';
import { normalizeUntrustedText } from '../../tools/capabilities/capability-catalog.js';
import { redactSecrets } from '../redact-secrets.js';

const MASK = '[REDACTED]';
const fill = (unit: string, length: number) =>
  unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
const viaCatalog = (value: string) => normalizeUntrustedText(value, 10_000);
const passes = [
  ['redactSecrets', redactSecrets],
  ['normalizeUntrustedText', viaCatalog],
] as const;

const ids = {
  'a 44-char Drive id': `1${fill('Qm7Tx2Rb9Lk4Vn8Pz3Hc6Wd', 43)}`,
  'a 33-char Drive id': `1${fill('Zx8Cv6Bn4Ml2Kj0Hg', 32)}`,
  'a 200+ char base64url Gmail attachment id': `ANGjdJ${fill('9Kq2Zr0PvW8xLm4NtY6bHs1CuE3gFj5DoI7aRe', 180)}-${fill('Xy_7', 30)}`,
  'a 16-hex Gmail message id': '18c4f2a9b0d3e7f1',
  'a Sheets id': `1${fill('BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms', 43)}`,
  'a 40-char commit SHA': fill('3f9a2c7e1b', 40),
} as const;

describe.each(passes)('ids pass %s unchanged', (_name, redact) => {
  it.each(Object.entries(ids))('%s', (_label, id) => {
    expect(redact(id)).toBe(id);
    expect(redact(`File "Parts ledger September" id: ${id} (spreadsheet)`)).toContain(id);
    expect(redact(`{"id":"${id}","name":"invoice.pdf"}`)).toContain(id);
  });

  it('keeps a pagination cursor and ordinary counts', () => {
    const cursor = `~!!~${fill('AI9FV7Tc', 60)}`;
    expect(redact(`nextPageToken: ${cursor}`)).toContain(cursor);
    expect(redact('tokens: 1200, used 3 of 5')).toBe('tokens: 1200, used 3 of 5');
  });
});

const fake = (...parts: string[]) => parts.join('');
const secrets = {
  'an sk- key': fake('sk', '-', fill('fakefake', 24)),
  'a pk_ key': fake('pk', '_', fill('notreal1', 16)),
  'an AWS access key id': fake('AK', 'IA', fill('FAKEFAKE12', 16)),
  'an AWS session key id': fake('AS', 'IA', fill('FAKEFAKE34', 16)),
  'a GitHub personal token': fake('gh', 'p_', fill('FakeToken0', 36)),
  'a GitHub OAuth token': fake('gh', 'o_', fill('FakeToken0', 36)),
  'a GitHub server token': fake('gh', 's_', fill('FakeToken0', 36)),
  'a GitHub user token': fake('gh', 'u_', fill('FakeToken0', 36)),
  'a GitHub fine-grained token': fake('github', '_pat_', fill('Fake0_Token', 60)),
  'a Slack bot token': fake('xo', 'xb-', '000000000-', fill('fakefake', 24)),
  'a Slack user token': fake('xo', 'xp-', '000000000-', fill('fakefake', 24)),
  'a Google API key': fake('AI', 'za', fill('Fake_Key-0', 35)),
  'a Google OAuth access token': fake('ya', '29.', fill('Fake_Token-0', 60)),
  'a GitLab token': fake('gl', 'pat-', fill('FakeFake0', 20)),
  'a three-part JWT': fake(
    'ey',
    'J',
    fill('hbGciOi', 20),
    '.ey',
    'J',
    fill('zdWIiOi', 30),
    '.',
    fill('Sig_na-ture', 43)
  ),
} as const;

describe.each(passes)('secrets are still masked by %s', (_name, redact) => {
  it.each(Object.entries(secrets))('%s', (_label, secret) => {
    const masked = redact(`the app said ${secret} here`);
    expect(masked).not.toContain(secret);
    expect(masked).toContain(MASK);
    expect(masked).toContain('the app said');
  });

  it('masks a Bearer credential', () => {
    const credential = fill('FakeBearer0', 40);
    const masked = redact(`Authorization: Bearer ${credential}`);
    expect(masked).not.toContain(credential);
    expect(masked).toContain(MASK);
  });

  it('masks a PEM private-key block, newlines or not', () => {
    const body = fill('FAKEKEYMATERIAL0', 64);
    const begin = fake('-----BEGIN ', 'RSA PRIVATE', ' KEY-----');
    const end = fake('-----END ', 'RSA PRIVATE', ' KEY-----');
    for (const block of [`${begin}\n${body}\n${body}\n${end}`, `${begin} ${body} ${end}`]) {
      const masked = redact(`key: ${block} done`);
      expect(masked).not.toContain(body);
      expect(masked).toContain('done');
    }
  });

  it('masks a PEM private-key block cut off before its end line', () => {
    const body = fill('FAKEKEYMATERIAL0', 64);
    const masked = redact(`${fake('-----BEGIN ', 'PRIVATE', ' KEY-----')}\n${body}`);
    expect(masked).not.toContain(body);
  });

  it.each([
    'password',
    'passwd',
    'secret',
    'token',
    'api key',
    'api_key',
    'apiKey',
    'access key',
    'aws_secret_access_key',
    'client secret',
    'client_secret',
    'refresh token',
    'refresh_token',
    'accessToken',
    'authorization',
  ])('masks the value after "%s"', (name) => {
    const value = fill('NotARealValue7', 14);
    for (const text of [
      `${name}=${value}`,
      `${name}: ${value}`,
      `"${name}": "${value}"`,
      `'${name}' = '${value}'`,
    ]) {
      const masked = redact(text);
      expect(masked).not.toContain(value);
      expect(masked).toContain(MASK);
    }
  });

  it('leaves a short value after a key word alone', () => {
    expect(redact('token: abc123')).toBe('token: abc123');
    expect(redact('tokens: 1200')).toBe('tokens: 1200');
    expect(redact('"password": "short"')).toBe('"password": "short"');
    expect(redact('secretary: Josephine Bloggs')).toBe('secretary: Josephine Bloggs');
  });

  // CL-941 F2: a quoted value is masked to its closing quote, whatever its words.
  it.each([
    ['"password": "correct horse battery staple"', 'correct horse battery staple'],
    ["password='two words here'", 'two words here'],
    ['{"client_secret": "a b \\" c d e f"}', 'a b \\" c d e f'],
    ['"api_key": "cut off before its quote', 'cut off before its quote'],
  ])('masks the whole quoted value in %s', (text, value) => {
    const masked = redact(text);
    for (const word of value.split(' ')) expect(masked).not.toContain(`${word} `);
    expect(masked).not.toContain(value);
    expect(masked).toContain(MASK);
  });

  // CL-941 F1: an authorization label's scheme word is kept, its credential masked.
  it.each([
    ['Basic', fake('dXNlcjpw', 'YXNzd29yZA==')],
    ['Token', fill('FakeScheme0', 30)],
    ['Digest', 'username="jo", realm="bookings", nonce="fakenonce1", response="fakeresponse2"'],
  ])('masks the credential after "Authorization: %s"', (scheme, credential) => {
    for (const text of [
      `Authorization: ${scheme} ${credential}`,
      `authorization=${scheme} ${credential}; next`,
    ]) {
      const masked = redact(text);
      expect(masked).toContain(`${scheme} ${MASK}`);
      expect(masked).not.toContain(credential);
      for (const part of ['jo"', 'fakenonce1', 'fakeresponse2']) expect(masked).not.toContain(part);
    }
  });

  it('leaves a scheme word in prose alone', () => {
    const prose = 'Basic understanding of spreadsheets; Digest of the week; Token ring';
    expect(redact(prose)).toBe(prose);
  });
});
