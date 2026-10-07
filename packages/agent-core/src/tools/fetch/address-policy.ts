// Which IP addresses `web.fetch` may open a socket to. This module and
// `url-policy.ts` are the security boundary of the slice; everything else is
// plumbing around the answer they give.
//
// WHY THIS IS A RANGE LIST AND NOT AN ALLOWLIST. Every other boundary in this
// repo is an allowlist, and the shell slice argues that case well. It does not
// transfer here, and pretending it does would be the more dangerous mistake.
// `shell.run` can enumerate the useful set of programs because it is one entry
// long; the useful set of IP addresses is "the public internet", which nobody
// can write down. So the allowlist in this slice lives one level up — schemes,
// ports, and the USER, who approves an origin at a time (see url-policy.ts and
// summaries.ts) — and this module does the only thing left: refuse the
// addresses that are, by registry definition, not the public internet.
//
// The set is IANA's special-purpose address registries. That list is closed and
// published, which is what makes a range list defensible here where a blocklist
// of shell metacharacters was not: there is no undiscovered `--output=<file>`
// hiding in it, because the registry IS the enumeration.
//
// THE FOUR EMBEDDING FAMILIES ARE THE PART A HAND-WRITTEN LIST MISSES. An IPv6
// range list assembled from "loopback, ULA, link-local, multicast" is complete
// for native IPv6 and still lets `::ffff:127.0.0.1`, `64:ff9b::7f00:1` and
// `2002:0a00:0001::1` through — three different ways to write an IPv4 address
// inside an IPv6 literal, none of which matches any IPv6 range. Each is
// unwrapped and re-classified as IPv4 below.
//
// WHAT THIS CANNOT PROMISE. It refuses addresses that are not globally
// routable. It cannot refuse an internal service that holds a PUBLIC address —
// a corporate host, a VPN-reachable box on routable space, a partner API behind
// IP allowlisting. Nothing in an address tells us whether the user considers it
// internal. That residual is real, it is why the approval card names the origin,
// and it is why the user is the allowlist.

/** Whether one resolved address may be connected to. */
export type AddressVerdict = 'public' | 'refused' | 'unparseable';

/** An IPv4 special-purpose range, as [first octet-quad, prefix length]. */
interface Cidr4 {
  readonly base: number;
  readonly prefix: number;
  /** Why it is refused; documentation only, never shown to a model or a user. */
  readonly note: string;
}

const IPV4_REFUSED: readonly Cidr4[] = [
  { base: octets(0, 0, 0, 0), prefix: 8, note: '"this network"; 0.0.0.0 reaches localhost' },
  { base: octets(10, 0, 0, 0), prefix: 8, note: 'private' },
  { base: octets(100, 64, 0, 0), prefix: 10, note: 'carrier NAT / tailnets' },
  { base: octets(127, 0, 0, 0), prefix: 8, note: 'loopback — the whole /8, not just .0.1' },
  { base: octets(169, 254, 0, 0), prefix: 16, note: 'link-local; holds 169.254.169.254 metadata' },
  { base: octets(172, 16, 0, 0), prefix: 12, note: 'private' },
  { base: octets(192, 0, 0, 0), prefix: 24, note: 'IETF protocol assignments' },
  { base: octets(192, 0, 2, 0), prefix: 24, note: 'TEST-NET-1' },
  { base: octets(192, 88, 99, 0), prefix: 24, note: '6to4 relay anycast' },
  { base: octets(192, 168, 0, 0), prefix: 16, note: 'private' },
  { base: octets(198, 18, 0, 0), prefix: 15, note: 'benchmarking' },
  { base: octets(198, 51, 100, 0), prefix: 24, note: 'TEST-NET-2' },
  { base: octets(203, 0, 113, 0), prefix: 24, note: 'TEST-NET-3' },
  { base: octets(224, 0, 0, 0), prefix: 4, note: 'multicast' },
  { base: octets(240, 0, 0, 0), prefix: 4, note: 'reserved; includes 255.255.255.255' },
];

/** An IPv6 special-purpose range, as [first 16 bytes, prefix length]. */
interface Cidr6 {
  readonly base: Uint8Array;
  readonly prefix: number;
  readonly note: string;
}

const IPV6_REFUSED: readonly Cidr6[] = [
  { base: bytes6('00000000000000000000000000000001'), prefix: 128, note: 'loopback' },
  { base: bytes6('00000000000000000000000000000000'), prefix: 128, note: 'unspecified' },
  { base: bytes6('01000000000000000000000000000000'), prefix: 64, note: 'discard-only' },
  { base: bytes6('20010000000000000000000000000000'), prefix: 32, note: 'Teredo' },
  { base: bytes6('20010db8000000000000000000000000'), prefix: 32, note: 'documentation' },
  { base: bytes6('fc000000000000000000000000000000'), prefix: 7, note: 'unique local' },
  { base: bytes6('fe800000000000000000000000000000'), prefix: 10, note: 'link-local' },
  { base: bytes6('ff000000000000000000000000000000'), prefix: 8, note: 'multicast' },
];

function octets(a: number, b: number, c: number, d: number): number {
  return ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;
}

function bytes6(hex: string): Uint8Array {
  const out = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

const IPV4_TEXT = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;

/**
 * Parse a canonical dotted quad. Deliberately strict: the alternative spellings
 * (`2130706433`, `0177.0.0.1`, `127.1`) are normalized to this form by the
 * WHATWG URL parser before `url-policy.ts` ever calls here, and a resolver
 * answers in this form, so anything else is not an address we should guess at.
 */
export function parseIpv4(text: string): number | null {
  const match = IPV4_TEXT.exec(text);
  if (match === null) return null;
  let value = 0;
  for (let index = 1; index <= 4; index += 1) {
    const part = Number.parseInt(match[index] ?? '', 10);
    if (!Number.isInteger(part) || part < 0 || part > 255) return null;
    value = value * 256 + part;
  }
  return value >>> 0;
}

/** Parse an IPv6 literal (zone suffix tolerated) into its 16 bytes, or null. */
export function parseIpv6(input: string): Uint8Array | null {
  // A zone index (`fe80::1%en0`) scopes the address to an interface. It is not
  // part of the address, and dropping it must NOT make the address parse as
  // something else — fe80::1 stays link-local either way.
  const text = input.split('%')[0] ?? '';
  if (text.length === 0 || !text.includes(':')) return null;

  const doubleColon = text.indexOf('::');
  if (doubleColon !== text.lastIndexOf('::')) return null;

  const head = doubleColon === -1 ? text : text.slice(0, doubleColon);
  const tail = doubleColon === -1 ? '' : text.slice(doubleColon + 2);

  const headParts = head.length === 0 ? [] : head.split(':');
  const tailParts = tail.length === 0 ? [] : tail.split(':');

  const groups: number[] = [];
  const trailing: number[] = [];

  // A trailing dotted quad (`::ffff:127.0.0.1`) occupies the last two groups.
  const source = tailParts.length > 0 ? tailParts : headParts;
  const last = source[source.length - 1];
  let embedded: number | null = null;
  if (last?.includes('.')) {
    embedded = parseIpv4(last);
    if (embedded === null) return null;
    source.pop();
  }

  for (const part of headParts) {
    const group = parseGroup(part);
    if (group === null) return null;
    groups.push(group);
  }
  for (const part of tailParts) {
    const group = parseGroup(part);
    if (group === null) return null;
    trailing.push(group);
  }
  if (embedded !== null) {
    trailing.push((embedded >>> 16) & 0xffff, embedded & 0xffff);
    if (tailParts.length === 0 && doubleColon === -1) {
      // `1:2:3:4:5:6:7.8.9.10` — the quad belonged to the head.
      trailing.length = 0;
      groups.push((embedded >>> 16) & 0xffff, embedded & 0xffff);
    }
  }

  const total = groups.length + trailing.length;
  if (doubleColon === -1) {
    if (total !== 8) return null;
  } else if (total > 7) {
    return null;
  }

  const out = new Uint8Array(16);
  const full = [...groups, ...new Array<number>(8 - total).fill(0), ...trailing];
  full.forEach((group, index) => {
    out[index * 2] = (group >>> 8) & 0xff;
    out[index * 2 + 1] = group & 0xff;
  });
  return out;
}

function parseGroup(part: string): number | null {
  if (!/^[0-9a-fA-F]{1,4}$/u.test(part)) return null;
  return Number.parseInt(part, 16);
}

function withinCidr4(value: number, cidr: Cidr4): boolean {
  if (cidr.prefix === 0) return true;
  const mask = (0xffffffff << (32 - cidr.prefix)) >>> 0;
  return (value & mask) >>> 0 === (cidr.base & mask) >>> 0;
}

function withinCidr6(value: Uint8Array, cidr: Cidr6): boolean {
  const wholeBytes = Math.floor(cidr.prefix / 8);
  for (let index = 0; index < wholeBytes; index += 1) {
    if (value[index] !== cidr.base[index]) return false;
  }
  const remainder = cidr.prefix % 8;
  if (remainder === 0) return true;
  const mask = (0xff << (8 - remainder)) & 0xff;
  return ((value[wholeBytes] ?? 0) & mask) === ((cidr.base[wholeBytes] ?? 0) & mask);
}

/** The 64:ff9b prefix both NAT64 forms share (RFC 6052 well-known, RFC 8215 local). */
function isNat64Prefix(value: Uint8Array): boolean {
  return value[0] === 0x00 && value[1] === 0x64 && value[2] === 0xff && value[3] === 0x9b;
}

/** Read the IPv4 address an IPv6 literal embeds, for the families that do. */
function embeddedIpv4(value: Uint8Array): number | null {
  const be32 = (offset: number): number =>
    ((((value[offset] ?? 0) << 24) >>> 0) +
      ((value[offset + 1] ?? 0) << 16) +
      ((value[offset + 2] ?? 0) << 8) +
      (value[offset + 3] ?? 0)) >>>
    0;

  // 2002::/16 — 6to4. The IPv4 address sits in bytes 2..5.
  if (value[0] === 0x20 && value[1] === 0x02) return be32(2);

  // 64:ff9b::/96 — NAT64 (RFC 6052). The IPv4 address is the last quad, and
  // §2.2 fixes bytes 4..11 at zero for a /96 prefix. Checked rather than
  // assumed: without it this unwraps the tail of anything merely WEARING the
  // prefix and calls that an IPv4 address.
  //
  // A non-conforming 64:ff9b address is refused outright (see the caller's
  // `nat64Malformed`) rather than unwrapped or waved through. Both alternatives
  // are worse — unwrapping trusts a quad that may not be one, and falling
  // through to the IPv6 range list calls it ordinary global unicast, which also
  // lets the RFC 8215 local-use prefix 64:ff9b:1::/48 pass.
  if (isNat64Prefix(value)) {
    for (let index = 4; index < 12; index += 1) {
      if (value[index] !== 0x00) return null;
    }
    return be32(12);
  }

  // ::ffff:0:0/96 (IPv4-mapped) and ::/96 (deprecated IPv4-compatible). Both
  // are ten leading zero bytes; the mapped form sets the next two to 0xffff.
  for (let index = 0; index < 10; index += 1) {
    if (value[index] !== 0x00) return null;
  }
  const marker = ((value[10] ?? 0) << 8) + (value[11] ?? 0);
  if (marker === 0xffff || marker === 0x0000) return be32(12);
  return null;
}

/**
 * Decide one address. Total: any string produces a verdict and this never
 * throws.
 *
 * `unparseable` is its own answer rather than being folded into `refused`
 * because the two mean opposite things to the caller — a name that did not
 * resolve is a DNS failure, while an address we understood and rejected is a
 * policy refusal, and F-03 is what happens when those are flattened. Both are
 * treated as "do not connect"; only the sentence differs.
 */
export function classifyAddress(literal: string): AddressVerdict {
  const trimmed = literal.trim();
  if (trimmed.length === 0) return 'unparseable';

  const ipv4 = parseIpv4(trimmed);
  if (ipv4 !== null) {
    return IPV4_REFUSED.some((cidr) => withinCidr4(ipv4, cidr)) ? 'refused' : 'public';
  }

  const ipv6 = parseIpv6(trimmed.replace(/^\[|\]$/gu, ''));
  if (ipv6 === null) return 'unparseable';

  const embedded = embeddedIpv4(ipv6);
  if (embedded !== null) {
    return IPV4_REFUSED.some((cidr) => withinCidr4(embedded, cidr)) ? 'refused' : 'public';
  }
  // Wearing a NAT64 prefix without conforming to it. `embeddedIpv4` declined to
  // read a quad out of it, and letting it fall to the range list below would
  // call it ordinary global unicast.
  if (isNat64Prefix(ipv6)) return 'refused';
  return IPV6_REFUSED.some((cidr) => withinCidr6(ipv6, cidr)) ? 'refused' : 'public';
}
