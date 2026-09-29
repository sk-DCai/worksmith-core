// Masks credentials in app-authored text before the model or memory sees it.
//
// Secrets are found by SHAPE (a known key prefix, a JWT, a PEM block) and by
// CONTEXT (a value labelled password, token, api key, ...), never by length:
// connected apps return long ids (Drive files, Gmail attachments, Sheets, commit
// SHAs) that the agent must pass back verbatim in its next call (ID-REDACT-1).

/** Start of a token: not glued to the tail of a longer id such as `x-sk-...`. */
const START = '(?<![A-Za-z0-9_-])';

const KEY_WORDS = [
  'password',
  'passwd',
  'secret',
  // A page or sync token is a pagination cursor the agent must send back.
  '(?<!page[ _-]?)(?<!sync[ _-]?)token',
  'api[ _-]?key',
  'access[ _-]?key',
  'authorization',
].join('|');

/** A label ending in a key word, then `=` or `:`: `password=`, `"api_key": `. */
const LABEL = `(?:${KEY_WORDS})["']?\\s*[:=]\\s*`;
const AUTHORIZATION = `authorization["']?\\s*[:=]\\s*["']?`;

const SECRET_PATTERNS: readonly RegExp[] = [
  // PEM private keys. The capability path flattens newlines to spaces first,
  // and a truncated result may have lost its END line.
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|[\s\S]*$)/gu,
  new RegExp(`${START}(?:sk|pk|api|token|secret)[-_][A-Za-z0-9._-]{8,}\\b`, 'giu'),
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu,
  new RegExp(
    `${START}(?:(?:AKIA|ASIA)[A-Z0-9]{16}` +
      '|gh[opsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}' +
      '|xox[abposr]-[A-Za-z0-9-]{10,}' +
      '|AIza[A-Za-z0-9_-]{30,}' +
      '|ya29\\.[A-Za-z0-9._-]{20,}' +
      '|glpat-[A-Za-z0-9_-]{20,}' +
      '|eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]+)',
    'gu'
  ),
  // `Authorization: Basic <credential>` (or Digest, Token): the scheme word is
  // under 8 chars, so the label rule below would stop at it. Keep the word and
  // mask the credential, or every `name="value"` pair of a Digest header.
  new RegExp(
    `(?<=${AUTHORIZATION}(?:Basic|Token)\\s+)[A-Za-z0-9._~+/-]+=*` +
      `|(?<=${AUTHORIZATION}Digest\\s+)(?:[A-Za-z-]+=(?:"[^"]*"|[^\\s,;"]+)(?:\\s*,\\s*)?)+`,
    'giu'
  ),
  // `password: "..."`, `api_key=...`, `"accessToken": "..."`: a label ending
  // in a key word, then `=` or `:`, then a value of 8+ chars (so `tokens: 1200`
  // and other short values survive). Only the value is masked. A quoted value
  // runs to its closing quote (or the end of a cut-off text), spaces and
  // escaped quotes included, and the 8-char floor counts all of it.
  new RegExp(
    `(?<=${LABEL}")(?:[^"\\\\]|\\\\.){8,}(?="|$)` +
      `|(?<=${LABEL}')(?:[^'\\\\]|\\\\.){8,}(?='|$)` +
      `|(?<=${LABEL})[^\\s"',;}]{8,}`,
    'giu'
  ),
];

export function redactSecrets(value: string): string {
  return SECRET_PATTERNS.reduce(
    (redacted, pattern) => redacted.replace(pattern, '[REDACTED]'),
    value
  );
}
