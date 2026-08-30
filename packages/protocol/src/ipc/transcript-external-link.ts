import { z } from 'zod';

/** The one renderer→main invoke that may ask the OS browser to open a transcript link. */
export const TRANSCRIPT_EXTERNAL_LINK_CHANNEL = 'worksmith-shell:open-transcript-link';

/** Matches the existing browser-address bound without inheriting its bare-host normalization. */
export const TRANSCRIPT_EXTERNAL_URL_MAX_LENGTH = 2_048;

interface ParsedUrl {
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly hostname: string;
  readonly href: string;
}
declare const URL: new (input: string) => ParsedUrl;

const ABSOLUTE_HTTP_URL = /^https?:\/\//iu;

function containsAsciiControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && (codePoint <= 31 || codePoint === 127);
  });
}

function rawAuthority(value: string): string {
  const authorityStart = value.indexOf('//') + 2;
  return value.slice(authorityStart).split(/[/?#]/u, 1)[0] ?? '';
}

/**
 * Canonical system-browser destination for model-authored transcript links.
 *
 * Unlike the browser panel's URL-bar policy, this accepts no bare host and adds
 * no scheme: the model must have authored an absolute http(s) destination. Raw
 * controls, backslashes, whitespace, empty authorities, and user-info syntax are
 * refused before WHATWG normalization can erase them. The returned href is what
 * the user sees and what main may hand to the OS browser.
 */
export function canonicalTranscriptExternalUrl(value: string): string | null {
  const authority = rawAuthority(value);
  if (
    value.length === 0 ||
    value.length > TRANSCRIPT_EXTERNAL_URL_MAX_LENGTH ||
    value !== value.trim() ||
    containsAsciiControlCharacter(value) ||
    value.includes('\\') ||
    !ABSOLUTE_HTTP_URL.test(value) ||
    authority === '' ||
    authority.includes('@')
  ) {
    return null;
  }

  let url: ParsedUrl;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.hostname === '' ||
    url.href.length > TRANSCRIPT_EXTERNAL_URL_MAX_LENGTH
  ) {
    return null;
  }
  return url.href;
}

/** Parse-both-ends schema; successful parsing always returns the canonical href. */
export const transcriptExternalUrlSchema = z.string().transform((value, context) => {
  const canonical = canonicalTranscriptExternalUrl(value);
  if (canonical !== null) return canonical;
  context.addIssue({ code: z.ZodIssueCode.custom, message: 'External URL is not allowed' });
  return z.NEVER;
});
