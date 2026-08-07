import { describe, expect, it } from 'vitest';

import {
  containsSensitiveData,
  redactSensitive,
  redactSensitiveDetailed,
} from '../redact-sensitive.js';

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

// The shape test used to require a NON-LETTER in the value, so an all-letter
// passphrase cleared the grammar and then failed the shape gate — masked
// nowhere. Measured live: "the staging password is correcthorsebattery" reached
// `memory_items.content`, both FTS indexes, the digest snapshot, and the evidence
// rows in plaintext, while "Tr0ub4dor&3" in the same session was masked
// everywhere. Grammar was never the variable; the value's character class was.
describe('redactSensitive all-letter prose credentials', () => {
  it('masks an all-letter passphrase after an explicit credential label', () => {
    expect(redactSensitive('the staging password is correcthorsebattery')).toBe(
      `the staging password is ${SENTINEL}`
    );
    expect(redactSensitive('my passphrase is swordfish')).toBe(`my passphrase is ${SENTINEL}`);
    expect(redactSensitive("the token's dolphinsdolphins")).toBe(`the token's ${SENTINEL}`);
  });

  it('masks the all-letter and the non-letter form identically', () => {
    expect(redactSensitive('the staging password is correcthorsebattery')).toBe(
      redactSensitive('the staging password is Tr0ub4dor&3')
    );
  });

  it('reports the all-letter form by name without echoing the value', () => {
    const result = containsSensitiveData('the staging password is correcthorsebattery');
    expect(result.hit).toBe(true);
    expect(result.matched).toContain('credential_prose');
    expect(result.matched.join(' ')).not.toContain('correcthorse');
  });
});

// Inverting the default moves the whole benign-prose family onto a recognition
// list. These are the sentences the original non-letter rule protected for free,
// so every one of them is a regression test for the inversion.
describe('redactSensitive prose continuations survive the inverted default', () => {
  const CONTINUATIONS = [
    'wrong',
    'correct',
    'incorrect',
    'invalid',
    'valid',
    'expired',
    'strong',
    'weak',
    'secure',
    'insecure',
    'changed',
    'unchanged',
    'different',
    'missing',
    'required',
    'optional',
    'working',
    'broken',
    'stored',
    'somewhere',
    'unknown',
    // Adverb heads: the value capture takes one token, so these stand in for
    // whatever actually follows them.
    'probably',
    'always',
    'never',
    'apparently',
    // How the credential is held — said about a password far more often than
    // used as one.
    'encrypted',
    'hashed',
    'temporary',
    'confidential',
    'rotating',
  ];

  it.each(CONTINUATIONS)('leaves "the password is %s" untouched', (word) => {
    const text = `the password is ${word}`;
    expect(redactSensitive(text)).toBe(text);
    expect(containsSensitiveData(text).matched).not.toContain('credential_prose');
  });

  // A denylist entry defeated by a full stop would be no denylist at all: the
  // replacer already trims sentence punctuation before the shape test, and the
  // recognition list has to be read on the trimmed core.
  it.each(CONTINUATIONS)('leaves "the password is %s." untouched with punctuation', (word) => {
    for (const suffix of ['.', '!', '?', ';', ':', ')']) {
      const text = `the password is ${word}${suffix}`;
      expect(redactSensitive(text)).toBe(text);
    }
  });

  it('recognizes a continuation regardless of case', () => {
    for (const text of [
      'the password is EXPIRED',
      'the password is Incorrect',
      'the API key is Missing',
    ]) {
      expect(redactSensitive(text)).toBe(text);
    }
  });

  // The captured value is one whitespace-delimited token, so a multi-word
  // continuation is judged on its FIRST word only. "the same as before" is
  // decided by "the" — three characters, under the floor — not by the phrase.
  it('leaves multi-word prose continuations untouched', () => {
    for (const text of [
      'the password is the same as before',
      'the password is on the sticky note',
      'the password is wrong again',
      'the api key is in the vault under prod',
      'the secret is that we are hiring',
      'the password is probably fine',
      'the password is stored in 1Password',
      'the password is rotated every 90 days',
      'the password is whatever you set it to',
      'the api key is missing from the vault',
    ]) {
      expect(redactSensitive(text)).toBe(text);
    }
  });
});

// The length floor and the PIN rule are the two structural gates the inversion
// keeps. Without the floor, every "the password is on the sticky note" collapses
// to its two-letter head and masks.
describe('redactSensitive structural gates', () => {
  it('keeps the length floor: short values never mask', () => {
    for (const text of [
      'the password is abc',
      'the password is 12',
      'the secret is up',
      'my passphrase is x',
    ]) {
      expect(redactSensitive(text)).toBe(text);
    }
  });

  it('masks at the floor but not one character below it', () => {
    expect(redactSensitive('my password is abcde')).toBe('my password is abcde');
    expect(redactSensitive('my password is abcdef')).toBe(`my password is ${SENTINEL}`);
  });

  it('keeps the PIN rule for short digit runs the floor would pass over', () => {
    expect(redactSensitive('my PIN is 4829')).toBe(`my PIN is ${SENTINEL}`);
    expect(redactSensitive('my pin is 482913')).toBe(`my pin is ${SENTINEL}`);
    expect(redactSensitive('my PIN is 4 digits long')).toBe('my PIN is 4 digits long');
  });
});

// The masker now reports WHAT it masked so a caller can tell the truth about a
// write it did not watch. Pattern names only — the same discipline
// `containsSensitiveData` already keeps.
describe('redactSensitiveDetailed', () => {
  it('reports the masked text, the flag, and the pattern names', () => {
    const outcome = redactSensitiveDetailed('the staging password is correcthorsebattery');
    expect(outcome.value).toBe(`the staging password is ${SENTINEL}`);
    expect(outcome.redacted).toBe(true);
    expect(outcome.patterns).toEqual(['credential_prose']);
  });

  it('reports a clean pass on text with nothing to mask', () => {
    const outcome = redactSensitiveDetailed('The office is in Berlin.');
    expect(outcome.value).toBe('The office is in Berlin.');
    expect(outcome.redacted).toBe(false);
    expect(outcome.patterns).toEqual([]);
  });

  it('never carries the secret in the reported pattern names', () => {
    const outcome = redactSensitiveDetailed(
      'my key is sk-abcdefghij0123456789ABCD and my password is correcthorsebattery'
    );
    const reported = outcome.patterns.join(' ');
    expect(outcome.patterns).toContain('provider_key');
    expect(outcome.patterns).toContain('credential_prose');
    expect(reported).not.toContain('abcdefghij');
    expect(reported).not.toContain('correcthorse');
    expect(reported).not.toContain('sk-');
  });

  it('agrees with redactSensitive on the masked text', () => {
    for (const text of [
      'the staging password is correcthorsebattery',
      'the password is wrong',
      'password=hunter2secretvalue',
      'The office is in Berlin.',
    ]) {
      expect(redactSensitiveDetailed(text).value).toBe(redactSensitive(text));
    }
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

/**
 * M13b: the detector moved onto the RUN ADMISSION hot path — every prompt is
 * swept before any durable row is written — so its cost stopped being a
 * memory-channel detail. Measured at the 64 KiB `boundedTextSchema` ceiling
 * every pattern is linear and sub-3 ms EXCEPT the PEM block, whose lazy
 * `[\s\S]*?` body rescans to end-of-input once per unterminated `-----BEGIN`.
 * Saturated with BEGIN headers and no END that is quadratic: 55 ms measured, on
 * a path a user waits behind. A PEM match REQUIRES a literal `-----END`, so
 * declining to run the pattern without one is semantics-preserving and
 * collapses the quadratic case (55 ms -> 0.06 ms measured).
 *
 * The assertion is a RATIO against a same-size benign prompt rather than a wall
 * clock: absolute milliseconds are machine- and warm-up-dependent, while
 * "the adversarial input costs the same order as ordinary prose of the same
 * size" is the property that actually matters and holds on any box.
 */
describe('sensitive-pattern hot-path cost (M13b)', () => {
  const MAX_CONTENT_BYTES = 64 * 1024;
  const BENIGN_PROSE = 'The quick brown fox jumps over the lazy dog near the river bank. ';

  function sized(unit: string): string {
    return unit.repeat(Math.ceil(MAX_CONTENT_BYTES / unit.length)).slice(0, MAX_CONTENT_BYTES);
  }

  /** Median of nine, after warm-up: robust to a single GC pause. */
  function medianCostMs(text: string): number {
    for (let index = 0; index < 3; index += 1) containsSensitiveData(text);
    const samples: number[] = [];
    for (let index = 0; index < 9; index += 1) {
      const started = performance.now();
      containsSensitiveData(text);
      samples.push(performance.now() - started);
    }
    samples.sort((left, right) => left - right);
    return samples[4] ?? Number.POSITIVE_INFINITY;
  }

  it('costs no more on a BEGIN-saturated block than on prose of the same size', () => {
    const hostile = sized('-----BEGIN PRIVATE KEY-----');
    const benign = sized(BENIGN_PROSE);

    // Neither input contains a secret; only the cost of finding that out differs.
    expect(containsSensitiveData(hostile).matched).not.toContain('pem_private_key');
    expect(containsSensitiveData(benign).hit).toBe(false);

    const benignMs = medianCostMs(benign);
    const hostileMs = medianCostMs(hostile);
    // Quadratic measures ~80x. Linear measures well under 1x (the guard skips
    // the pattern outright). 8x is the widest band that still separates them.
    expect(hostileMs).toBeLessThan(Math.max(benignMs, 0.05) * 8);
  });

  it('still finds a real terminated PEM key after the guard', () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${'QUJD'.repeat(800)}\n-----END PRIVATE KEY-----`;

    expect(containsSensitiveData(pem).matched).toContain('pem_private_key');
    expect(redactSensitive(pem)).toBe(SENTINEL);
  });
});
