// The narrow network boundary `web.fetch` depends on. agent-core stays
// node:http-free for the same reason it stays node:fs-free and
// node:child_process-free: this module is TYPES ONLY, and the desktop
// composition injects the concrete transport.
//
// The split is where the security properties live, and here it is load-bearing
// in a way the command runner's was not. The PORT performs ONE hop and does not
// decide anything: it does not follow redirects, it does not resolve names, and
// it does not choose headers. The TOOL owns the URL policy, the DNS check, the
// redirect loop and the header set, and hands the port a fully-decided request.
// Neither half can widen the other — the port cannot invent a destination, and
// the tool cannot open a socket.

import type { SafeToolErrorReason } from '@worksmith/protocol';

/** Why a hop never produced a response. Each is a protocol catalog reason. */
export type TransportFailureReason = Extract<
  SafeToolErrorReason,
  'fetch_timed_out' | 'fetch_request_failed' | 'fetch_response_too_large'
>;

/** One fully-decided HTTP request. Nothing here is parsed again downstream. */
export interface HttpHopRequest {
  /** The absolute URL for this hop, already checked by `url-policy.ts`. */
  readonly url: string;
  /** Always `GET`. Stated rather than implied so an implementation cannot drift. */
  readonly method: 'GET';
  /**
   * The IP address the connection MUST be made to.
   *
   * Implementations MUST connect to exactly this address and MUST NOT resolve
   * {@link HttpHopRequest.url}'s hostname themselves. This is the whole
   * DNS-rebinding defence: the tool resolved the name, checked every address it
   * got back, and pinned one — a transport that re-resolves would be asking the
   * attacker's nameserver a second time, and the second answer is the one that
   * does not have to match the first.
   *
   * TLS verification still uses the HOSTNAME (SNI + certificate name), not this
   * address, so pinning does not weaken certificate checking.
   */
  readonly pinnedAddress: string;
  /** The `Host` header / TLS server name for the pinned connection. */
  readonly hostHeader: string;
  /**
   * The COMPLETE header set. Implementations MUST send exactly these and MUST
   * NOT add a cookie jar, an `Authorization` header, a `Referer`, or a default
   * user agent naming the machine. A fetch tells a third party that this user
   * is looking; it must not also tell them who or from what.
   */
  readonly headers: Readonly<Record<string, string>>;
  /** Wall-clock bound for this hop, connection included. */
  readonly timeoutMs: number;
  /** Stop reading and report `fetch_response_too_large` past this many bytes. */
  readonly maxBytes: number;
  /**
   * Implementations MUST NOT follow redirects. A 3xx is returned as-is so the
   * TOOL can re-run the full policy on the `Location` — checking once at the
   * start and then trusting the chain is the defect this field exists to
   * prevent.
   */
  readonly followRedirects: false;
}

/** What one hop returned. A non-2xx is an OUTCOME, not a failure. */
export interface HttpHopResponse {
  readonly status: number;
  /** Lower-cased header names. */
  readonly headers: Readonly<Record<string, string>>;
  /** Decoded as UTF-8. At most {@link HttpHopRequest.maxBytes} of source bytes. */
  readonly body: string;
  readonly byteLength: number;
  readonly truncatedAtByteCap: boolean;
}

export type HttpHopResult =
  | { readonly ok: true; readonly value: HttpHopResponse }
  | { readonly ok: false; readonly reason: TransportFailureReason };

/**
 * The single-hop network boundary injected into `web.fetch`.
 *
 * Implementations MUST: connect to {@link HttpHopRequest.pinnedAddress}; send
 * exactly {@link HttpHopRequest.headers}; verify TLS against
 * {@link HttpHopRequest.hostHeader}; not follow redirects; not persist or send
 * cookies; and stop reading at {@link HttpHopRequest.maxBytes}.
 */
export interface HttpTransportPort {
  request(request: HttpHopRequest): Promise<HttpHopResult>;
}

export type DnsResolution =
  | { readonly ok: true; readonly addresses: readonly string[] }
  | { readonly ok: false; readonly reason: Extract<SafeToolErrorReason, 'fetch_dns_failed'> };

/**
 * Name resolution, separated from the transport so the addresses can be CHECKED
 * between resolving and connecting. A single `fetch(url)` cannot express that
 * gap, which is precisely why this slice does not use one.
 */
export interface DnsResolverPort {
  resolve(hostname: string): Promise<DnsResolution>;
}
