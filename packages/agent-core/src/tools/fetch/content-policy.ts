// What comes back, and what of it is allowed to become text in the model's
// context.
//
// TWO GATES, BECAUSE ONE OF THEM IS A CLAIM MADE BY THE SERVER. The content
// type is an allowlist, and it is the first gate. But `Content-Type` is a
// string the remote host chose, so a host that wants its bytes read as text
// simply says `text/plain`. The second gate reads the DECODED BYTES and refuses
// anything that is not plausibly text regardless of what the header claimed.
//
// F-44 is the finding both gates exist for: the artifact viewer painted a PNG
// as a grid of `\x89PNG` escapes. A binary response that reaches the model as
// text is worse than that — it is thousands of tokens of noise the model will
// try to interpret, in a context window the user is paying for, and it can
// carry NUL bytes into a repo whose build fails on them.

import type { SafeToolErrorReason } from '@worksmith/protocol';

/**
 * Characters KEPT and handed to the model. A context budget, not a memory one:
 * roughly a long article, well past what a page's readable text usually is.
 * Whatever it cuts is DISCLOSED on an otherwise successful result (`fs.list`'s
 * pattern), because text that looks complete but is not would have the model
 * conclude a page said nothing more when it merely stopped being recorded.
 */
export const MAX_CONTENT_CHARS = 20_000;

/**
 * Bytes read off the wire before the read is abandoned. Larger than
 * {@link MAX_CONTENT_CHARS} because HTML is mostly markup: a page whose
 * readable text is 20k characters can easily be 300k of source, and cutting the
 * BYTES at the character budget would truncate the markup mid-tag and lose text
 * that would have survived extraction.
 */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** Every media type whose bytes may be read as text. */
const READABLE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'text/xml',
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/rss+xml',
  'application/atom+xml',
]);

/** Structured-suffix types that are text by construction (`+json`, `+xml`). */
const READABLE_SUFFIXES: readonly string[] = ['+json', '+xml'];

const HTML_TYPES: ReadonlySet<string> = new Set(['text/html', 'application/xhtml+xml']);

/** Read the media type's essence, lower-cased, dropping every parameter. */
export function readContentType(header: string | null | undefined): string | null {
  if (typeof header !== 'string') return null;
  const essence = (header.split(';')[0] ?? '').trim().toLowerCase();
  return essence.length === 0 ? null : essence;
}

/**
 * Whether this media type may be read as text — an ALLOWLIST, so a type nobody
 * anticipated is refused rather than guessed at. A missing header is refused
 * for the same reason: "no type" is not evidence of "text".
 */
export function readableContentType(type: string | null): boolean {
  if (type === null) return false;
  if (READABLE_CONTENT_TYPES.has(type)) return true;
  return READABLE_SUFFIXES.some((suffix) => type.endsWith(suffix));
}

export interface ExtractedContent {
  /** Null when the bytes were refused; then {@link ExtractedContent.reason} says why. */
  readonly text: string | null;
  readonly reason: Extract<SafeToolErrorReason, 'fetch_content_not_readable'> | null;
  readonly extractedFromHtml: boolean;
  readonly truncated: boolean;
  /** Characters PRODUCED, which is what lets the caller disclose what it cut. */
  readonly totalChars: number;
}

const refused: ExtractedContent = {
  text: null,
  reason: 'fetch_content_not_readable',
  extractedFromHtml: false,
  truncated: false,
  totalChars: 0,
};

/** Elements whose CONTENT is not page text — dropped whole, not just untagged. */
const DROPPED_ELEMENTS = ['script', 'style', 'noscript', 'template', 'svg', 'head'];

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/**
 * Turn a response body into the text a model should read.
 *
 * HTML is converted rather than passed through. Raw markup is mostly tags,
 * class attributes and inline scripts; handing it over spends the user's
 * context on nothing and buries the actual words. The conversion is
 * deliberately simple and lossy — no DOM, no dependency — and the caller
 * DISCLOSES that it happened rather than letting the model believe it received
 * the page verbatim.
 */
export function extractText(body: string, contentType: string | null): ExtractedContent {
  if (!isPlausiblyText(body)) return refused;

  const html = contentType !== null && HTML_TYPES.has(contentType);
  const converted = html ? htmlToText(body) : body;
  const totalChars = converted.length;
  if (totalChars > MAX_CONTENT_CHARS) {
    return {
      text: converted.slice(0, MAX_CONTENT_CHARS),
      reason: null,
      extractedFromHtml: html,
      truncated: true,
      totalChars,
    };
  }
  return {
    text: converted,
    reason: null,
    extractedFromHtml: html,
    truncated: false,
    totalChars,
  };
}

/**
 * The gate that does not trust the header. A NUL byte settles it outright — no
 * text format contains one, and this repo's own build fails on them. Otherwise
 * the test is the DENSITY of control characters, because a short binary blob
 * can happen not to contain a NUL while still being nothing a model should read.
 */
function isPlausiblyText(body: string): boolean {
  if (body.length === 0) return true;
  if (body.includes('\u0000')) return false;

  let control = 0;
  for (const character of body) {
    const code = character.codePointAt(0) ?? 0;
    // Tab, newline and carriage return are text; the rest of C0 and DEL are not.
    const isAllowedWhitespace = code === 0x09 || code === 0x0a || code === 0x0d;
    if ((code < 0x20 && !isAllowedWhitespace) || code === 0x7f) control += 1;
  }
  return control / body.length < 0.02;
}

/** Markup → readable text. Simple, lossy, and disclosed as such by the caller. */
function htmlToText(html: string): string {
  const withoutDropped = DROPPED_ELEMENTS.reduce(
    (accumulator, element) =>
      accumulator.replace(
        new RegExp(`<${element}\\b[^>]*>[\\s\\S]*?</${element}\\s*>`, 'giu'),
        ' '
      ),
    html
  );
  const withoutComments = withoutDropped.replace(/<!--[\s\S]*?-->/gu, ' ');
  const withoutTags = withoutComments.replace(/<[^>]*>/gu, ' ');
  return collapse(decodeEntities(withoutTags));
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/gu, (match, body: string) => {
    if (body.startsWith('#')) {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      // Never decode an entity back into a control character: that would let a
      // page smuggle one past `isPlausiblyText`, which ran before this.
      if (!Number.isInteger(code) || code < 0x20 || code > 0x10ffff) return ' ';
      if (code === 0x7f) return ' ';
      return String.fromCodePoint(code);
    }
    return ENTITIES[body.toLowerCase()] ?? match;
  });
}

function collapse(text: string): string {
  return text
    .replace(/[^\S\n]*\n[^\S\n]*/gu, '\n')
    .replace(/[ \t ]{2,}/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}
