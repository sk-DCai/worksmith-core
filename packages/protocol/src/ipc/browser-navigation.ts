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

/** Narrow main→preload event used to mirror committed guest navigation state. */
export const BROWSER_NAVIGATION_EVENT_CHANNEL = 'browser:navigation-state';

/**
 * Main→preload event: a previewed site asked to open something outside the
 * panel (a web page, or a mailto:, tel: or sms: link). Nothing opens until the
 * person answers it in the panel (`browser.resolveExternal`), so a page cannot
 * launch the OS browser or another app on load or in a loop (L5-2, CL-263).
 */
export const BROWSER_EXTERNAL_REQUEST_CHANNEL = 'browser:external-request';

export const browserExternalRequestSchema = z
  .object({
    requestId: z.string().regex(/^[0-9a-f]{32}$/u),
    /** What the person is asked about: a host name, or the address of a contact link. */
    destination: z.string().min(1).max(256),
  })
  .strict();
export type BrowserExternalRequest = z.infer<typeof browserExternalRequestSchema>;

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

const allowedBrowserUrlSchema = z
  .string()
  .min(1)
  .max(BROWSER_URL_MAX_LENGTH)
  .refine(isAllowedBrowserNavigationUrl);

/**
 * The honest outcome of one navigation attempt. `loaded` carries the guest's
 * final URL (redirects included) so the renderer never has to guess; `blocked`
 * is main's policy verdict; `failed` is a real load failure the user can retry.
 */
export const browserNavigationResultSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('loaded'), url: allowedBrowserUrlSchema }).strict(),
  z.object({ outcome: z.literal('blocked'), reason: browserNavigationBlockReasonSchema }).strict(),
  z.object({ outcome: z.literal('failed'), code: browserNavigationFailureCodeSchema }).strict(),
]);
export type BrowserNavigationResult = z.infer<typeof browserNavigationResultSchema>;

const browserNavigationEventSequenceSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
/** Renderer acknowledgement of the last main-owned guest event it accepted. */
export const browserNavigationAckSequenceSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

/**
 * Main-authoritative guest lifecycle pushed to the renderer. This closes the
 * address-bar spoofing gap left by invoke-only navigation: link clicks,
 * JavaScript navigation, redirects, in-page commits, and load failures all
 * update (or hide) the renderer chrome from the actual WebContents state.
 */
export const browserGuestNavigationEventSchema = z.discriminatedUnion('status', [
  z
    .object({
      sequence: browserNavigationEventSequenceSchema,
      status: z.literal('loading'),
      url: allowedBrowserUrlSchema,
    })
    .strict(),
  z
    .object({
      sequence: browserNavigationEventSequenceSchema,
      status: z.literal('ready'),
      url: allowedBrowserUrlSchema,
    })
    .strict(),
  z
    .object({
      sequence: browserNavigationEventSequenceSchema,
      status: z.literal('blocked'),
      reason: browserNavigationBlockReasonSchema,
    })
    .strict(),
  z
    .object({
      sequence: browserNavigationEventSequenceSchema,
      status: z.literal('failed'),
      code: browserNavigationFailureCodeSchema,
      url: allowedBrowserUrlSchema.optional(),
    })
    .strict(),
]);
export type BrowserGuestNavigationEvent = z.infer<typeof browserGuestNavigationEventSchema>;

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
  // Check the RAW form first. WHATWG URL parsing and String#trim both discard
  // leading/trailing ASCII controls, which would otherwise let a renderer hide
  // protocol-smuggling characters from main's policy decision.
  if (containsAsciiControlCharacter(input) || input.includes('\\')) return invalid;
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > BROWSER_URL_MAX_LENGTH) return invalid;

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
  if (
    value.length === 0 ||
    value.length > BROWSER_URL_MAX_LENGTH ||
    value !== value.trim() ||
    containsAsciiControlCharacter(value) ||
    value.includes('\\')
  ) {
    return false;
  }
  let url: ParsedUrl;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    url.hostname !== '' &&
    url.href.length <= BROWSER_URL_MAX_LENGTH
  );
}
