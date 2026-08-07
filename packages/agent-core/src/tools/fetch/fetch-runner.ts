// The redirect loop, and the only place a hop is dispatched.
//
// THE WHOLE POINT OF THIS FILE IS THAT THE CHECK RUNS PER HOP. Checking a URL
// once and then handing it to something that follows redirects is the same
// mistake as validating a path and then letting a symlink move: the thing that
// was checked is not the thing that is reached. A public host answering `302
// Location: http://169.254.169.254/` turns an approved fetch of a documentation
// page into a read of cloud credentials, and it costs the attacker one header.
//
// So every hop goes through the identical sequence — parse, scheme, port,
// credentials, literal-address check, resolve, verify every answer, pin — with
// no shortcut for "we already checked this chain". `runFetch` is the only
// caller of the transport in the slice.

import { MAX_RESPONSE_BYTES, readableContentType, readContentType } from './content-policy.js';
import { FETCH_REQUEST_TIMEOUT_MS } from './permission-keys.js';
import type { DnsResolverPort, HttpHopResponse, HttpTransportPort } from './transport-port.js';
import {
  type AllowedUrl,
  checkUrl,
  MAX_REDIRECT_HOPS,
  type UrlRefusalReason,
  verifyResolvedAddresses,
} from './url-policy.js';

/**
 * The request headers, in full.
 *
 * A fetch discloses to a third party that this user is looking at something.
 * What it must NOT also disclose is who they are or what they are running, so:
 *
 *   - `User-Agent` names the PRODUCT and nothing else. Node's default names the
 *     runtime and version; a browser-shaped one would name the OS build. Both
 *     are fingerprinting material about the user's machine and neither buys
 *     anything.
 *   - `Accept-Language` is ABSENT. It is a strong fingerprinting signal and it
 *     leaks the user's locale to every site the agent touches.
 *   - No `Cookie`, no `Authorization`, no `Referer`, no `Origin`. There is no
 *     session to carry, nothing may be authenticated as the user, and the
 *     referrer would tell the site which other page the agent had been reading.
 *   - `Accept` advertises only what `content-policy.ts` can actually read, so a
 *     server that content-negotiates has a chance to send text rather than a
 *     binary the tool would then refuse.
 */
const REQUEST_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  accept: 'text/html, text/plain, application/json, text/markdown;q=0.9, */*;q=0.1',
  'accept-encoding': 'identity',
  'user-agent': 'Worksmith',
});

/** Statuses that mean "look elsewhere" rather than "here is the page". */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export type FetchFailureReason =
  | UrlRefusalReason
  | 'fetch_redirect_not_allowed'
  | 'fetch_too_many_redirects'
  | 'fetch_timed_out'
  | 'fetch_request_failed'
  | 'fetch_http_error'
  | 'fetch_response_too_large'
  | 'fetch_content_type_not_readable';

export interface FetchSuccess {
  readonly ok: true;
  readonly response: HttpHopResponse;
  readonly contentType: string | null;
  /** Where the bytes actually came from, which may differ from the request. */
  readonly finalUrl: string;
  readonly redirected: boolean;
}

export interface FetchFailure {
  readonly ok: false;
  readonly reason: FetchFailureReason;
  /** Present when a hop answered and the answer itself was the problem. */
  readonly status?: number;
  readonly finalUrl?: string;
}

export interface FetchRunnerPorts {
  readonly transport: HttpTransportPort;
  readonly resolver: DnsResolverPort;
}

/**
 * Resolve one hop's hostname and check every address it answers with, then
 * return the address to PIN. A host that is already an IP literal was checked
 * by `checkUrl` and needs no round trip.
 */
async function pinnedAddressFor(
  url: AllowedUrl,
  resolver: DnsResolverPort
): Promise<{ readonly ok: true; readonly address: string } | FetchFailure> {
  if (url.ipLiteral !== null) return { ok: true, address: url.ipLiteral };

  const resolution = await resolver.resolve(url.hostname);
  if (!resolution.ok) return { ok: false, reason: resolution.reason };

  const verified = verifyResolvedAddresses(resolution.addresses);
  if (!verified.allowed) return { ok: false, reason: verified.reason };

  // The FIRST verified address, and every address in the set was verified — so
  // which one is chosen cannot matter. That is the property worth having: it
  // means there is no "pick the safe one" logic to get wrong later.
  const address = verified.addresses[0];
  if (address === undefined) return { ok: false, reason: 'fetch_dns_failed' };
  return { ok: true, address };
}

/**
 * Follow a URL to its content, re-running the full policy at every hop.
 *
 * Returns the response whose body is content. A non-2xx that is not a redirect
 * is reported as a failure carrying its status, because "the server said 404"
 * and "we refused to connect" are different answers to the model and flattening
 * them is F-03.
 */
export async function runFetch(
  requestedUrl: string,
  ports: FetchRunnerPorts
): Promise<FetchSuccess | FetchFailure> {
  let current = requestedUrl;
  let redirected = false;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    // Identical on hop 0 and hop 5. A redirect target gets no credit for the
    // check its predecessor passed.
    const checked = checkUrl(current);
    if (!checked.allowed) {
      return {
        ok: false,
        // A refusal on the FIRST hop is about what the model asked for; the
        // same refusal on a later hop is about where a site tried to send us,
        // and the user reading the transcript needs to be able to tell those
        // apart.
        reason: hop === 0 ? checked.reason : 'fetch_redirect_not_allowed',
        finalUrl: current,
      };
    }

    const pinned = await pinnedAddressFor(checked.url, ports.resolver);
    if (!('address' in pinned)) {
      return hop === 0
        ? pinned
        : { ok: false, reason: 'fetch_redirect_not_allowed', finalUrl: current };
    }

    const hopResult = await ports.transport.request({
      url: checked.url.href,
      method: 'GET',
      pinnedAddress: pinned.address,
      hostHeader: checked.url.hostname,
      headers: REQUEST_HEADERS,
      timeoutMs: FETCH_REQUEST_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      followRedirects: false,
    });
    if (!hopResult.ok) {
      return { ok: false, reason: hopResult.reason, finalUrl: checked.url.href };
    }

    const response = hopResult.value;
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.location;
      if (typeof location !== 'string' || location.trim().length === 0) {
        // A 3xx with nowhere to go is not content; treating its body as the
        // page would hand the model a redirect stub and call it an answer.
        return {
          ok: false,
          reason: 'fetch_redirect_not_allowed',
          status: response.status,
          finalUrl: checked.url.href,
        };
      }
      // Resolved against the CURRENT hop, so a relative Location works and an
      // absolute one wins — then re-checked from scratch at the top of the loop.
      current = safeResolve(location, checked.url.href);
      redirected = true;
      continue;
    }

    if (response.status < 200 || response.status > 299) {
      // A server answered and said no. Reported apart from
      // `fetch_request_failed` (nothing answered at all) because the two imply
      // different next moves: try another page, versus stop and say the host
      // is unreachable.
      return {
        ok: false,
        reason: 'fetch_http_error',
        status: response.status,
        finalUrl: checked.url.href,
      };
    }

    const declared = Number.parseInt(response.headers['content-length'] ?? '', 10);
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      return {
        ok: false,
        reason: 'fetch_response_too_large',
        status: response.status,
        finalUrl: checked.url.href,
      };
    }

    const contentType = readContentType(response.headers['content-type']);
    if (!readableContentType(contentType)) {
      return {
        ok: false,
        reason: 'fetch_content_type_not_readable',
        status: response.status,
        finalUrl: checked.url.href,
      };
    }

    return {
      ok: true,
      response,
      contentType,
      finalUrl: checked.url.href,
      redirected,
    };
  }

  return { ok: false, reason: 'fetch_too_many_redirects', finalUrl: current };
}

/** Resolve a `Location` against its hop. An unparseable one fails the next check. */
function safeResolve(location: string, base: string): string {
  try {
    return new URL(location, base).href;
  } catch {
    return location;
  }
}
