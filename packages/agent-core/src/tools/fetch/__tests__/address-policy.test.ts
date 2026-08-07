import { describe, expect, it } from 'vitest';
import { classifyAddress } from '../address-policy.js';

describe('classifyAddress — IPv4', () => {
  it('allows a globally routable address', () => {
    expect(classifyAddress('93.184.216.34')).toBe('public');
    expect(classifyAddress('8.8.8.8')).toBe('public');
  });

  it.each([
    ['loopback', '127.0.0.1'],
    ['loopback, whole /8', '127.99.12.3'],
    ['this-network 0.0.0.0', '0.0.0.0'],
    ['private 10/8', '10.0.0.7'],
    ['private 172.16/12 low', '172.16.0.1'],
    ['private 172.16/12 high', '172.31.255.254'],
    ['private 192.168/16', '192.168.1.1'],
    ['CGNAT 100.64/10', '100.64.0.1'],
    ['link-local', '169.254.1.1'],
    ['cloud metadata', '169.254.169.254'],
    ['IETF protocol assignments', '192.0.0.1'],
    ['benchmarking', '198.18.0.1'],
    ['multicast', '224.0.0.1'],
    ['reserved 240/4', '240.0.0.1'],
    ['broadcast', '255.255.255.255'],
  ])('refuses %s (%s)', (_label, literal) => {
    expect(classifyAddress(literal)).toBe('refused');
  });

  it('does NOT refuse 172.32.x — just outside the private block', () => {
    expect(classifyAddress('172.32.0.1')).toBe('public');
  });

  it('does NOT refuse 100.128.x — just outside the CGNAT block', () => {
    expect(classifyAddress('100.128.0.1')).toBe('public');
  });
});

describe('classifyAddress — IPv6', () => {
  it('allows a globally routable address', () => {
    expect(classifyAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe('public');
  });

  it.each([
    ['loopback', '::1'],
    ['unspecified', '::'],
    ['unique local fc00::/7', 'fc00::1'],
    ['unique local fd00::', 'fd12:3456::1'],
    ['link-local fe80::/10', 'fe80::1'],
    ['multicast', 'ff02::1'],
    ['discard 100::/64', '100::1'],
  ])('refuses %s (%s)', (_label, literal) => {
    expect(classifyAddress(literal)).toBe('refused');
  });

  // The embedding families are the ones a range list written for IPv6 alone
  // misses: each carries an IPv4 address inside an IPv6 literal.
  it.each([
    ['IPv4-mapped loopback, dotted tail', '::ffff:127.0.0.1'],
    ['IPv4-mapped loopback, hex tail', '::ffff:7f00:1'],
    ['IPv4-mapped metadata', '::ffff:169.254.169.254'],
    ['IPv4-mapped private', '::ffff:10.0.0.1'],
    ['NAT64 loopback', '64:ff9b::7f00:1'],
    ['NAT64 metadata', '64:ff9b::a9fe:a9fe'],
    ['6to4 private', '2002:0a00:0001::1'],
  ])('refuses %s (%s) by unwrapping the embedded IPv4', (_label, literal) => {
    expect(classifyAddress(literal)).toBe('refused');
  });

  it('allows an IPv4-mapped PUBLIC address rather than refusing the whole family', () => {
    expect(classifyAddress('::ffff:93.184.216.34')).toBe('public');
  });
});

describe('classifyAddress — non-addresses', () => {
  it.each([
    '',
    'example.com',
    'not-an-ip',
    '999.1.1.1',
    '1.2.3',
    '::gggg',
  ])('reports %o unparseable rather than guessing', (literal) => {
    expect(classifyAddress(literal)).toBe('unparseable');
  });

  it('treats a zone-suffixed link-local as refused, not unparseable', () => {
    expect(classifyAddress('fe80::1%en0')).toBe('refused');
  });
});

/*
 * RFC 6052 §2.2 fixes bytes 4–11 of a /96 NAT64 prefix at zero (and byte 8 is
 * reserved-zero in every prefix length). Ignoring them was not a bypass — a
 * `64:ff9b::` address with junk in the middle still refuses when its embedded
 * IPv4 is private — but it made the check answer for addresses that are not
 * NAT64 at all, and an address-range check that is loose in one direction is
 * one edit away from being loose in the other.
 */
describe('classifyAddress — NAT64 well-formedness', () => {
  it('unwraps a well-formed 64:ff9b::/96 address', () => {
    expect(classifyAddress('64:ff9b::7f00:1')).toBe('refused');
    expect(classifyAddress('64:ff9b::5db8:d822')).toBe('public');
  });

  it('refuses a 64:ff9b-prefixed address whose middle is not zero', () => {
    // Bytes 4-11 must be zero for the trailing quad to BE the IPv4 address.
    // Refused rather than unwrapped OR waved through: something wearing a NAT64
    // prefix it does not conform to is not an address to open a socket to, and
    // both alternatives are worse — unwrapping trusts a quad that may not be
    // one, and falling through to the IPv6 ranges calls it public.
    expect(classifyAddress('64:ff9b:1:2:3:4:5db8:d822')).toBe('refused');
    // The RFC 8215 local-use prefix is caught by the same rule.
    expect(classifyAddress('64:ff9b:1::a00:1')).toBe('refused');
  });

  it('still allows a well-formed NAT64 address that maps to a PUBLIC IPv4', () => {
    // Refusing these outright would break the tool on an IPv6-only network
    // behind DNS64/NAT64, where every public name resolves into this prefix.
    expect(classifyAddress('64:ff9b::5db8:d822')).toBe('public');
  });
});
