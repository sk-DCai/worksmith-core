import { z } from 'zod';

/**
 * The built-in browser side panel's navigation contract (spec 04 §5c; QA
 * remediation 2026-08-05 #4). One pure function — `resolveBrowserNavigationTarget`
 * — is the single normalization + scheme-policy authority. The renderer runs it
 * for instant feedback on typed input; MAIN re-runs it as the trusted decision
 * before anything reaches the isolated guest surface. Sharing the function is
 * what keeps the two verdicts identical; main's verdict is the one that counts.
 */

/** Matches typical browser URL-bar limits; also bounds every wire field below. */
export const BROWSER_URL_MAX_LENGTH = 2_048;

export const browserNavigationBlockReasonSchema = z.enum(['invalid-url', 'unsupported-scheme']);
export type BrowserNavigationBlockReason = z.infer<typeof browserNavigationBlockReasonSchema>;

/**
 * A Chromium net-error identifier (`ERR_NAME_NOT_RESOLVED`). The pattern is the
 * redaction boundary: anything that does not look like a bare identifier — a
 * message, a path, a URL — is unrepresentable on the wire.
 */
export const browserNavigationFailureCodeSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Z][A-Z0-9_]*$/u);

/**
 * The honest outcome of one navigation attempt. `loaded` carries the guest's
 * final URL (redirects included) so the renderer never has to guess; `blocked`
 * is main's policy verdict; `failed` is a real load failure the user can retry.
 */
export const browserNavigationResultSchema = z.discriminatedUnion('outcome', [
  z
    .object({ outcome: z.literal('loaded'), url: z.string().min(1).max(BROWSER_URL_MAX_LENGTH) })
    .strict(),
  z.object({ outcome: z.literal('blocked'), reason: browserNavigationBlockReasonSchema }).strict(),
  z.object({ outcome: z.literal('failed'), code: browserNavigationFailureCodeSchema }).strict(),
]);
export type BrowserNavigationResult = z.infer<typeof browserNavigationResultSchema>;

const viewportCoordinateSchema = z.number().int().min(0).max(1_000_000);

/** The panel content-area rectangle, in window CSS px, where the guest sits. */
export const browserViewportBoundsSchema = z
  .object({
    x: viewportCoordinateSchema,
    y: viewportCoordinateSchema,
    width: viewportCoordinateSchema,
    height: viewportCoordinateSchema,
  })
  .strict();
export type BrowserViewportBounds = z.infer<typeof browserViewportBoundsSchema>;

export type BrowserNavigationTarget =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: BrowserNavigationBlockReason };

/**
 * Minimal structural view of the WHATWG URL parser. This package compiles
 * against pure ES libs (no DOM/Node types), but every runtime it targets —
 * browsers, Node, Electron main/preload/renderer — ships `URL` as a global.
 * Only the members the policy reads are declared; the declaration is module
 * scoped and never widens the package's lib surface.
 */
interface ParsedUrl {
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly hostname: string;
  readonly href: string;
}
declare const URL: new (input: string) => ParsedUrl;

const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
/**
 * `localhost:3000/app` parses as scheme `localhost:` — treat a bare host:port
 * as an address (per URL-bar convention), never as a scheme.
 */
const HOST_PORT_PATTERN = /^[^\s/:]+:\d{1,5}(?:[/?#]|$)/u;

function containsAsciiControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && (codePoint <= 31 || codePoint === 127);
  });
}

const invalid = { ok: false, reason: 'invalid-url' } as const;

/**
 * Normalize raw URL-bar input into a navigable http(s) URL, or say exactly why
 * not. Only `http:`/`https:` survive; credentials-in-URL are refused outright
 * (they are a classic phishing shape and never something a user needs here).
 */
export function resolveBrowserNavigationTarget(input: string): BrowserNavigationTarget {
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > BROWSER_URL_MAX_LENGTH) return invalid;
  if (containsAsciiControlCharacter(trimmed)) return invalid;

  const candidate =
    SCHEME_PATTERN.test(trimmed) && !HOST_PORT_PATTERN.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;

  let url: ParsedUrl;
  try {
    url = new URL(candidate);
  } catch {
    return invalid;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported-scheme' };
  }
  if (url.username !== '' || url.password !== '') return invalid;
  if (url.hostname === '') return invalid;
  if (url.href.length > BROWSER_URL_MAX_LENGTH) return invalid;
  return { ok: true, url: url.href };
}

/**
 * The guest-initiated follow-up policy (link clicks, redirects): the exact
 * scheme/credential rule of `resolveBrowserNavigationTarget`, without the
 * typed-input normalization — a guest never navigates to a bare domain.
 */
export function isAllowedBrowserNavigationUrl(value: string): boolean {
  let url: ParsedUrl;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === ''
  );
}
