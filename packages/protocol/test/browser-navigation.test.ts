import { describe, expect, it } from 'vitest';
import {
  BROWSER_URL_MAX_LENGTH,
  browserGuestNavigationEventSchema,
  browserNavigationResultSchema,
  channelMap,
  isAllowedBrowserNavigationUrl,
  resolveBrowserNavigationTarget,
} from '../src/index.js';

/**
 * The built-in browser side panel's navigation contract (QA remediation #4).
 * `resolveBrowserNavigationTarget` is the single normalization + scheme-policy
 * authority: the renderer uses it for instant feedback and MAIN re-runs it as
 * the trusted decision, so the two can never disagree.
 */

describe('resolveBrowserNavigationTarget', () => {
  it('normalizes a bare domain to https', () => {
    expect(resolveBrowserNavigationTarget('example.com')).toEqual({
      ok: true,
      url: 'https://example.com/',
    });
  });

  it('keeps an explicit http(s) URL, path, and query intact', () => {
    expect(resolveBrowserNavigationTarget('https://example.com/docs?q=1')).toEqual({
      ok: true,
      url: 'https://example.com/docs?q=1',
    });
    expect(resolveBrowserNavigationTarget('http://example.com')).toEqual({
      ok: true,
      url: 'http://example.com/',
    });
  });

  it('trims surrounding whitespace and canonicalizes scheme/host case', () => {
    expect(resolveBrowserNavigationTarget('  HTTPS://EXAMPLE.com  ')).toEqual({
      ok: true,
      url: 'https://example.com/',
    });
  });

  it('treats host:port input as an address, not a scheme', () => {
    expect(resolveBrowserNavigationTarget('localhost:3000/app')).toEqual({
      ok: true,
      url: 'https://localhost:3000/app',
    });
  });

  it.each([
    'file:///etc/passwd',
    'chrome://settings',
    'javascript:alert(1)',
    'about:blank',
    'data:text/html,<b>x</b>',
  ])('blocks the unsupported scheme %s', (input) => {
    expect(resolveBrowserNavigationTarget(input)).toEqual({
      ok: false,
      reason: 'unsupported-scheme',
    });
  });

  it('rejects empty, malformed, credentialed, backslash, and control-character input', () => {
    expect(resolveBrowserNavigationTarget('')).toEqual({ ok: false, reason: 'invalid-url' });
    expect(resolveBrowserNavigationTarget('   ')).toEqual({ ok: false, reason: 'invalid-url' });
    expect(resolveBrowserNavigationTarget('not a url')).toEqual({
      ok: false,
      reason: 'invalid-url',
    });
    expect(resolveBrowserNavigationTarget('https://user:pass@example.com')).toEqual({
      ok: false,
      reason: 'invalid-url',
    });
    expect(resolveBrowserNavigationTarget('https://exam\u0000ple.com')).toEqual({
      ok: false,
      reason: 'invalid-url',
    });
    expect(resolveBrowserNavigationTarget('\nhttps://example.com')).toEqual({
      ok: false,
      reason: 'invalid-url',
    });
    expect(resolveBrowserNavigationTarget('https://example.com\r')).toEqual({
      ok: false,
      reason: 'invalid-url',
    });
    expect(resolveBrowserNavigationTarget('https:\\example.com')).toEqual({
      ok: false,
      reason: 'invalid-url',
    });
    expect(
      resolveBrowserNavigationTarget(`https://example.com/${'a'.repeat(BROWSER_URL_MAX_LENGTH)}`)
    ).toEqual({
      ok: false,
      reason: 'invalid-url',
    });
  });

  it('canonicalizes IDN/IPv6 and permits explicit loopback HTTP without credentials', () => {
    expect(resolveBrowserNavigationTarget('https://faß.de')).toEqual({
      ok: true,
      url: 'https://xn--fa-hia.de/',
    });
    expect(resolveBrowserNavigationTarget('http://[::1]:3000/path')).toEqual({
      ok: true,
      url: 'http://[::1]:3000/path',
    });
    expect(resolveBrowserNavigationTarget('http://localhost:3000/path')).toEqual({
      ok: true,
      url: 'http://localhost:3000/path',
    });
  });
});

describe('isAllowedBrowserNavigationUrl', () => {
  it('allows exactly credential-free http(s) URLs', () => {
    expect(isAllowedBrowserNavigationUrl('https://example.com/')).toBe(true);
    expect(isAllowedBrowserNavigationUrl('http://localhost:3000/')).toBe(true);
    expect(isAllowedBrowserNavigationUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedBrowserNavigationUrl('chrome://settings')).toBe(false);
    expect(isAllowedBrowserNavigationUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedBrowserNavigationUrl('https://user:pass@example.com/')).toBe(false);
    expect(isAllowedBrowserNavigationUrl('\nhttps://example.com/')).toBe(false);
    expect(isAllowedBrowserNavigationUrl('https:\\example.com/')).toBe(false);
    expect(
      isAllowedBrowserNavigationUrl(`https://example.com/${'a'.repeat(BROWSER_URL_MAX_LENGTH)}`)
    ).toBe(false);
    expect(isAllowedBrowserNavigationUrl('not a url')).toBe(false);
  });
});

describe('browserGuestNavigationEventSchema', () => {
  it('accepts sequenced main-authoritative lifecycle events only for allowed URLs', () => {
    for (const event of [
      { sequence: 1, status: 'loading', url: 'https://example.com/' },
      { sequence: 2, status: 'ready', url: 'http://localhost:3000/' },
      { sequence: 3, status: 'blocked', reason: 'unsupported-scheme' },
      { sequence: 4, status: 'failed', code: 'ERR_NAME_NOT_RESOLVED' },
    ]) {
      expect(browserGuestNavigationEventSchema.safeParse(event).success).toBe(true);
    }
    expect(
      browserGuestNavigationEventSchema.safeParse({
        sequence: 5,
        status: 'ready',
        url: 'file:///etc/passwd',
      }).success
    ).toBe(false);
    expect(
      browserGuestNavigationEventSchema.safeParse({
        sequence: 0,
        status: 'loading',
        url: 'https://example.com/',
      }).success
    ).toBe(false);
  });
});

describe('channelMap.browser', () => {
  it('declares the navigate, setViewport and resolveExternal invoke channels', () => {
    expect(Object.keys(channelMap.browser).sort()).toEqual([
      'navigate',
      'resolveExternal',
      'setViewport',
    ]);
    expect(channelMap.browser.navigate.kind).toBe('invoke');
    expect(channelMap.browser.setViewport.kind).toBe('invoke');
    expect(channelMap.browser.resolveExternal.kind).toBe('invoke');
  });

  it('answers an external-open question only by a request id, and carries no URL back', () => {
    const request = channelMap.browser.resolveExternal.request;
    expect(request.safeParse({ requestId: 'a'.repeat(32), open: true }).success).toBe(true);
    expect(request.safeParse({ requestId: 'https://evil.example/', open: true }).success).toBe(
      false
    );
    expect(
      request.safeParse({ requestId: 'a'.repeat(32), open: true, url: 'https://x/' }).success
    ).toBe(false);
  });

  it('accepts only the raw url string on navigate (strict)', () => {
    expect(channelMap.browser.navigate.request.safeParse({ url: 'example.com' }).success).toBe(
      true
    );
    expect(channelMap.browser.navigate.request.safeParse({ url: '' }).success).toBe(false);
    expect(
      channelMap.browser.navigate.request.safeParse({ url: 'example.com', extra: 1 }).success
    ).toBe(false);
  });

  it('round-trips every navigation outcome through the response schema', () => {
    for (const value of [
      { outcome: 'loaded', url: 'https://example.com/' },
      { outcome: 'blocked', reason: 'unsupported-scheme' },
      { outcome: 'failed', code: 'ERR_NAME_NOT_RESOLVED' },
    ]) {
      expect(browserNavigationResultSchema.safeParse(value).success).toBe(true);
      expect(channelMap.browser.navigate.response.safeParse({ ok: true, value }).success).toBe(
        true
      );
    }
    expect(
      browserNavigationResultSchema.safeParse({ outcome: 'failed', code: 'lower case!' }).success
    ).toBe(false);
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@example.com/',
    ]) {
      expect(browserNavigationResultSchema.safeParse({ outcome: 'loaded', url }).success).toBe(
        false
      );
    }
  });

  it('bounds the viewport request to nonnegative integers (strict)', () => {
    const request = channelMap.browser.setViewport.request;
    expect(
      request.safeParse({
        bounds: { x: 0, y: 46, width: 448, height: 600 },
        visible: true,
        navigationSequence: 7,
      }).success
    ).toBe(true);
    expect(
      request.safeParse({
        bounds: { x: -1, y: 0, width: 10, height: 10 },
        visible: true,
        navigationSequence: 7,
      }).success
    ).toBe(false);
    expect(
      request.safeParse({
        bounds: { x: 0, y: 0, width: 10.5, height: 10 },
        visible: true,
        navigationSequence: 7,
      }).success
    ).toBe(false);
    expect(
      request.safeParse({
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        visible: true,
        navigationSequence: -1,
      }).success
    ).toBe(false);
    expect(
      request.safeParse({
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        visible: true,
      }).success
    ).toBe(false);
  });
});
