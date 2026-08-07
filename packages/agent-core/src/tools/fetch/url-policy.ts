// The syntactic half of the `web.fetch` boundary: what a URL may be before
// anything is resolved or connected.
//
// WHAT A URL ALLOWLIST CAN AND CANNOT CONTAIN — the honest version, stated here
// the way the shell slice states what a folder grant cannot promise.
//
// It CANNOT contain a list of sites. `shell.run` ships one program because the
// useful set of programs is enumerable in advance; the useful set of URLs is
// not, and a tool that could only reach a list someone wrote at build time
// would be a tool that never reaches the page the user is actually asking
// about. There is no host allowlist in this file and there is not going to be
// one.
//
// It CAN contain — and does — the three things that are enumerable:
//
//   1. SCHEMES. Two. `file:` reads the disk around every folder grant the
//      product has; `gopher:` forges arbitrary TCP payloads into anything
//      listening (the classic SSRF-to-Redis primitive); `data:` is not a fetch.
//      None of these has a legitimate use in a tool for reading web pages.
//   2. PORTS. Two. A port allowlist is what turns "fetch a page" into something
//      that cannot enumerate services, and it costs one thing — a site on :8080
//      — which is a refusal the model can report rather than a hole nobody sees.
//   3. METHOD AND HEADERS, by omission. The input schema is `{url}` and nothing
//      else, so there is no model-settable header (a credential exfiltration
//      channel) and no request body (a way to make the agent act on a remote
//      service with no card describing the act). GET only.
//
// Everything the enumerable rules cannot cover is pushed onto two other
// mechanisms: `address-policy.ts` refuses the ranges that are not the public
// internet, and the APPROVAL CARD names the origin so the user is the
// allowlist, one site at a time. That is the actual boundary. It is worth
// saying plainly that it is weaker than the shell slice's: a folder grant
// bounds `shell.run`'s starting directory, and nothing here bounds anything
// until a human reads the card.

import type { SafeToolErrorReason } from '@worksmith/protocol';
import { classifyAddress } from './address-policy.js';

/** The only two schemes a page can be read over. */
export const ALLOWED_SCHEMES = ['http:', 'https:'] as const;

/** The only two ports. See the header for what this buys and what it costs. */
export const ALLOWED_PORTS = [80, 443] as const;

/** Longest URL accepted. Far past any real one; short of a payload. */
export const MAX_URL_CHARS = 2_048;

/**
 * REDIRECTS followed before the chain is abandoned — so at most `1 + this`
 * requests leave the machine, the first of which is not a redirect. Spelled out
 * because "5 hops" reads as five requests to about half of readers, and the
 * difference matters when the number is a bound on egress.
 */
export const MAX_REDIRECT_HOPS = 5;

/** Which refusals this module can produce; each is a protocol catalog reason. */
export type UrlRefusalReason = Extract<
  SafeToolErrorReason,
  | 'fetch_url_invalid'
  | 'fetch_scheme_not_allowed'
  | 'fetch_port_not_allowed'
  | 'fetch_credentials_in_url'
  | 'fetch_address_not_allowed'
  | 'fetch_dns_failed'
>;

/** A URL the syntactic rules accepted, resolved once and read by every caller. */
export interface AllowedUrl {
  /** The exact URL to request, fragment removed. */
  readonly href: string;
  /** `https://example.com` — the approval card's subject and the rule target. */
  readonly origin: string;
  readonly hostname: string;
  readonly port: number;
  /**
   * The host as an IP literal when it already was one, so the caller knows to
   * skip DNS entirely. Null for a name, which must be resolved and re-checked.
   */
  readonly ipLiteral: string | null;
}

export type UrlCheck =
  | { readonly allowed: true; readonly url: AllowedUrl }
  | { readonly allowed: false; readonly reason: UrlRefusalReason };

const DEFAULT_PORTS: Readonly<Record<string, number>> = { 'http:': 80, 'https:': 443 };

const refuse = (reason: UrlRefusalReason): UrlCheck => ({ allowed: false, reason });

/**
 * Decide one URL, without touching DNS or the network. Total: any input at all
 * produces an allowed URL or a refusal reason, and this never throws.
 *
 * Note what the WHATWG parser does for us before any rule here runs: it
 * normalizes every alternative IPv4 spelling to a canonical dotted quad, so
 * `http://2130706433/`, `http://0177.0.0.1/` and `http://127.1/` all arrive as
 * `127.0.0.1` and are refused by the literal check below. A hand-rolled host
 * parser would have had to know all three spellings; this one does not.
 */
export function checkUrl(raw: unknown): UrlCheck {
  if (typeof raw !== 'string') return refuse('fetch_url_invalid');
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_CHARS) return refuse('fetch_url_invalid');

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return refuse('fetch_url_invalid');
  }

  if (!(ALLOWED_SCHEMES as readonly string[]).includes(parsed.protocol)) {
    return refuse('fetch_scheme_not_allowed');
  }
  // Checked before the port so `https://user@host:22/` reports the credential
  // rather than the port: the credential is the thing the user must know about.
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return refuse('fetch_credentials_in_url');
  }

  const port =
    parsed.port === '' ? DEFAULT_PORTS[parsed.protocol] : Number.parseInt(parsed.port, 10);
  if (port === undefined || !(ALLOWED_PORTS as readonly number[]).includes(port)) {
    return refuse('fetch_port_not_allowed');
  }

  const hostname = parsed.hostname;
  if (hostname.length === 0) return refuse('fetch_url_invalid');

  // The fragment is never sent on the wire; carrying it would only put it in
  // the transcript and the approval card for no purpose.
  parsed.hash = '';

  const bare = hostname.replace(/^\[|\]$/gu, '');
  const verdict = classifyAddress(bare);
  if (verdict === 'refused') return refuse('fetch_address_not_allowed');

  return {
    allowed: true,
    url: {
      href: parsed.href,
      origin: parsed.origin,
      hostname: bare,
      port,
      ipLiteral: verdict === 'public' ? bare : null,
    },
  };
}

export type AddressCheck =
  | { readonly allowed: true; readonly addresses: readonly string[] }
  | { readonly allowed: false; readonly reason: UrlRefusalReason };

/**
 * Decide the answer a resolver gave for a hostname.
 *
 * ANY refused address refuses the whole name, rather than picking a public one
 * out of the set. That is the DNS-rebinding case and the reason it has to work
 * this way: a name that answers with both a routable address and a loopback
 * address is not a name with one good option, it is a name asking us to race.
 * The caller then PINS the address it checked (see `transport-port.ts`), so the
 * connect cannot resolve again and get a different answer.
 */
export function verifyResolvedAddresses(addresses: readonly string[]): AddressCheck {
  if (addresses.length === 0) return { allowed: false, reason: 'fetch_dns_failed' };
  for (const address of addresses) {
    if (classifyAddress(address) !== 'public') {
      return { allowed: false, reason: 'fetch_address_not_allowed' };
    }
  }
  return { allowed: true, addresses };
}
