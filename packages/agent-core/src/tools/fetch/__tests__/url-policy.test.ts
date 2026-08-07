import { describe, expect, it } from 'vitest';
import {
  ALLOWED_PORTS,
  ALLOWED_SCHEMES,
  checkUrl,
  verifyResolvedAddresses,
} from '../url-policy.js';

function refusal(raw: unknown): string {
  const checked = checkUrl(raw);
  if (checked.allowed) throw new Error(`expected a refusal for ${String(raw)}`);
  return checked.reason;
}

describe('checkUrl — schemes', () => {
  it('allows http and https, and nothing else is on the list', () => {
    expect([...ALLOWED_SCHEMES]).toEqual(['http:', 'https:']);
    expect(checkUrl('https://example.com/a').allowed).toBe(true);
    expect(checkUrl('http://example.com/a').allowed).toBe(true);
  });

  it.each([
    ['file, which reads the disk around every folder grant', 'file:///etc/passwd'],
    ['gopher, which forges arbitrary TCP payloads', 'gopher://127.0.0.1:6379/_INFO'],
    ['data, which is not a fetch at all', 'data:text/html,<b>hi</b>'],
    ['javascript', 'javascript:alert(1)'],
    ['ftp', 'ftp://example.com/x'],
    ['ws', 'ws://example.com/'],
    ['a custom app scheme', 'worksmith://open'],
  ])('refuses %s', (_label, raw) => {
    expect(refusal(raw)).toBe('fetch_scheme_not_allowed');
  });
});

describe('checkUrl — shape', () => {
  it.each([
    ['', 'not a url', 'https://', '://example.com', 'https://exa mple.com'],
  ])('refuses malformed input %o', (raw) => {
    expect(refusal(raw)).toBe('fetch_url_invalid');
  });

  it('refuses a non-string', () => {
    expect(refusal(42)).toBe('fetch_url_invalid');
    expect(refusal(null)).toBe('fetch_url_invalid');
    expect(refusal({ url: 'https://example.com' })).toBe('fetch_url_invalid');
  });

  it('refuses credentials in the URL rather than forwarding them', () => {
    expect(refusal('https://user:secret@example.com/')).toBe('fetch_credentials_in_url');
    expect(refusal('https://user@example.com/')).toBe('fetch_credentials_in_url');
  });
});

describe('checkUrl — ports', () => {
  it('allows only the two default web ports', () => {
    expect([...ALLOWED_PORTS]).toEqual([80, 443]);
  });

  it('defaults the port from the scheme', () => {
    const http = checkUrl('http://example.com/a');
    const https = checkUrl('https://example.com/a');
    expect(http.allowed && http.url.port).toBe(80);
    expect(https.allowed && https.url.port).toBe(443);
  });

  it('allows an explicit default port', () => {
    expect(checkUrl('https://example.com:443/a').allowed).toBe(true);
    expect(checkUrl('http://example.com:80/a').allowed).toBe(true);
  });

  it.each([
    'http://example.com:6379/',
    'http://example.com:22/',
    'https://example.com:8080/',
  ])('refuses %o — a port allowlist is what stops internal port scanning', (raw) => {
    expect(refusal(raw)).toBe('fetch_port_not_allowed');
  });
});

describe('checkUrl — what it reports back', () => {
  it('reports the origin the approval card and the permission target use', () => {
    const checked = checkUrl('https://Example.COM/some/path?q=1#frag');
    expect(checked.allowed).toBe(true);
    if (!checked.allowed) return;
    expect(checked.url.origin).toBe('https://example.com');
    expect(checked.url.hostname).toBe('example.com');
  });

  it('drops the fragment, which is never sent, and keeps the query', () => {
    const checked = checkUrl('https://example.com/a?q=1#frag');
    expect(checked.allowed && checked.url.href).toBe('https://example.com/a?q=1');
  });

  it('marks a bare IP literal host so the caller can skip DNS', () => {
    const literal = checkUrl('https://93.184.216.34/');
    expect(literal.allowed && literal.url.ipLiteral).toBe('93.184.216.34');
    const named = checkUrl('https://example.com/');
    expect(named.allowed && named.url.ipLiteral).toBe(null);
  });

  it('refuses a loopback IP literal without any DNS round trip', () => {
    expect(refusal('http://127.0.0.1/')).toBe('fetch_address_not_allowed');
    expect(refusal('http://[::1]/')).toBe('fetch_address_not_allowed');
    expect(refusal('http://169.254.169.254/latest/meta-data/')).toBe('fetch_address_not_allowed');
  });

  it('refuses the decimal and octal spellings of loopback', () => {
    // 2130706433 === 0x7f000001. A host the URL parser keeps as a name but
    // every resolver turns into 127.0.0.1.
    expect(refusal('http://2130706433/')).toBe('fetch_address_not_allowed');
    expect(refusal('http://0177.0.0.1/')).toBe('fetch_address_not_allowed');
  });
});

describe('verifyResolvedAddresses', () => {
  it('allows when every resolved address is public', () => {
    const verdict = verifyResolvedAddresses(['93.184.216.34', '2606:2800:220:1::1']);
    expect(verdict.allowed).toBe(true);
  });

  it('refuses when ANY resolved address is refused', () => {
    // The rebinding shape: a name that answers with one routable address and
    // one loopback address. Picking the public one and connecting would be a
    // race the attacker wins.
    const verdict = verifyResolvedAddresses(['93.184.216.34', '127.0.0.1']);
    expect(verdict.allowed).toBe(false);
    expect(verdict.allowed || verdict.reason).toBe('fetch_address_not_allowed');
  });

  it('refuses an empty answer as a DNS failure, not an address refusal', () => {
    const verdict = verifyResolvedAddresses([]);
    expect(verdict.allowed || verdict.reason).toBe('fetch_dns_failed');
  });

  it('refuses an unparseable answer rather than passing it to the transport', () => {
    const verdict = verifyResolvedAddresses(['not-an-address']);
    expect(verdict.allowed || verdict.reason).toBe('fetch_address_not_allowed');
  });

  it('returns the addresses to pin, so the connect cannot re-resolve', () => {
    const verdict = verifyResolvedAddresses(['93.184.216.34']);
    expect(verdict.allowed && verdict.addresses).toEqual(['93.184.216.34']);
  });
});
