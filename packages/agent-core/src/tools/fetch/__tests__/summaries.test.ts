import { describe, expect, it } from 'vitest';
import { summarizeWebFetch } from '../summaries.js';

describe('summarizeWebFetch — the approval card', () => {
  it('quotes the actual URL the agent asked for', () => {
    const summary = summarizeWebFetch({ url: 'https://docs.example.com/guide/intro' });
    expect(summary.question).toContain('docs.example.com');
    expect(summary.redactedArgs.url).toBe('https://docs.example.com/guide/intro');
  });

  it('names the site plainly, with no raw tool id', () => {
    const summary = summarizeWebFetch({ url: 'https://example.com/a' });
    expect(summary.question).not.toContain('web.fetch');
    expect(summary.question.endsWith('?')).toBe(true);
  });

  it('is always high risk — the user is the allowlist here', () => {
    expect(summarizeWebFetch({ url: 'https://example.com/' }).riskProfile).toBe('high');
  });

  it('reports the origin as the permission target, so a rule can name a site', () => {
    const summary = summarizeWebFetch({ url: 'https://example.com/deep/path?q=1' });
    expect(summary.target).toBe('https://example.com');
  });

  it('strips credentials out of the quoted URL rather than showing them', () => {
    const summary = summarizeWebFetch({ url: 'https://user:hunter2@example.com/x' });
    expect(summary.question).not.toContain('hunter2');
    expect(JSON.stringify(summary.redactedArgs)).not.toContain('hunter2');
  });

  it('bounds the echoed URL so a long one cannot fill the card', () => {
    const long = `https://example.com/${'a'.repeat(500)}`;
    const summary = summarizeWebFetch({ url: long });
    expect(summary.question.length).toBeLessThan(300);
  });

  it('never puts a question the answer cannot change', () => {
    // A refused URL is refused whatever the user says (F-12). The card says so
    // rather than asking permission for something that cannot happen.
    const summary = summarizeWebFetch({ url: 'http://169.254.169.254/latest/meta-data/' });
    expect(summary.question).toMatch(/not one this agent may open|cannot/i);
  });

  it('does not throw on odd input', () => {
    expect(() => summarizeWebFetch(null)).not.toThrow();
    expect(() => summarizeWebFetch({ url: 42 })).not.toThrow();
    expect(summarizeWebFetch(undefined).riskProfile).toBe('high');
  });
});

/**
 * WS-35 / leak #17, the fetch half. "Read the page at
 * “https://example.com/pricing?ref=nav#plans” and bring the text back?" is a
 * URL, not a sentence. The site is what a reader recognises; the full address
 * stays in `redactedArgs` for the card's "Show the full web address" disclosure
 * and for the Log drill-in.
 */
describe('the fetch card in plain words', () => {
  it('names the site, not the whole address', () => {
    const summary = summarizeWebFetch({ url: 'https://example.com/pricing?ref=nav#plans' });

    expect(summary.question).toBe('Read the page at example.com and bring the text back?');
    expect(summary.redactedArgs).toMatchObject({
      site: 'example.com',
      url: 'https://example.com/pricing?ref=nav',
    });
  });

  it('keeps the refused question to the host, never the page it aimed at', () => {
    const summary = summarizeWebFetch({ url: 'http://169.254.169.254/latest/meta-data' });

    expect(summary.question).not.toContain('/latest/meta-data');
    expect(summary.question).toContain('not one this agent may open');
  });

  it('says “an unnamed address” when the refused string has no host to name', () => {
    expect(summarizeWebFetch({ url: 'not even a url' }).question).toContain('(an unnamed address)');
  });
});
