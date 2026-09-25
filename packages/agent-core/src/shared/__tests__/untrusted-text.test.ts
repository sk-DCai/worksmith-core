import { describe, expect, it } from 'vitest';

import { escapeDelimiterTags } from '../untrusted-text.js';

const TAG = 'WORKSMITH_TURN_CONTEXT';
const escapeContext = (text: string) => escapeDelimiterTags(text, [TAG]);

describe('escapeDelimiterTags', () => {
  it.each([
    ['exact open', `<${TAG}>`],
    ['exact close', `</${TAG}>`],
    ['lower case', `<${TAG.toLowerCase()}>`],
    ['space before the close bracket', `<${TAG} >`],
    ['space after the open bracket', `< ${TAG}>`],
    ['attributes', `<${TAG} source="summary">`],
    ['spaced close', `</ ${TAG} >`],
    ['full-width brackets', `＜${TAG}＞`],
    ['full-width close slash', `＜／${TAG}＞`],
    [
      'full-width letters',
      `＜${[...TAG].map((c) => String.fromCharCode(c === '_' ? 0xff3f : c.charCodeAt(0) + 0xfee0)).join('')}＞`,
    ],
    ['small form bracket', `﹤${TAG}﹥`],
    ['angle quotation', `‹${TAG}›`],
    ['zero-width inside the name', `<WORK​SMITH_TURN‍_CONTEXT>`],
    ['zero-width after the bracket', `<⁠${TAG}>`],
  ])('escapes the %s form', (_label, tag) => {
    const escaped = escapeContext(`before ${tag} after`);
    expect(escaped.startsWith('before &lt;')).toBe(true);
    expect(escaped.endsWith(' after')).toBe(true);
  });

  it('leaves a longer name, and ordinary text, alone', () => {
    expect(escapeContext(`<${TAG}S>`)).toBe(`<${TAG}S>`);
    expect(escapeContext('a < b and <b>bold</b>')).toBe('a < b and <b>bold</b>');
  });

  it('rejects a tag name it could not match safely', () => {
    expect(() => escapeDelimiterTags('x', ['bad name'])).toThrow();
  });
});
