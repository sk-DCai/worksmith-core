const TAG_NAME_RE = /^[A-Z][A-Z0-9_]*$/u;

/** `<` and the brackets a model or a page can use to look like one. */
const OPEN_BRACKETS = '<＜﹤‹〈⟨';
/** Characters that render as nothing and so can hide inside a lookalike tag. */
const INVISIBLE = '​-‍⁠﻿';

/**
 * Neutralizes delimiter tags inside untrusted text so the content cannot close
 * (or reopen) the wrapper the caller is about to put around it, nor look to a
 * model like a tag it did not write.
 *
 * Escapes only the opening bracket, to `&lt;`, leaving the rest of the text
 * readable. A match is any opening of one of `tagNames`, case-insensitively:
 * `<TAG>`, `</TAG>`, `< TAG >`, `<TAG attr="x">`, `</ TAG`, full-width
 * letters and brackets (`＜ＴＡＧ＞`), other angle-bracket lookalikes, and
 * zero-width characters hidden anywhere inside the name.
 */
export function escapeDelimiterTags(text: string, tagNames: readonly string[]): string {
  if (text.length === 0 || tagNames.length === 0) return text;
  for (const tagName of tagNames) {
    if (!TAG_NAME_RE.test(tagName)) {
      throw new Error(`invalid delimiter tag name: ${tagName}`);
    }
  }
  const gap = `[\\s${INVISIBLE}]*`;
  const names = tagNames.map((name) => [...name].map(lookalikes).join(`[${INVISIBLE}]*`));
  const pattern = new RegExp(
    `[${OPEN_BRACKETS}](?=${gap}(?:[/\\uFF0F]${gap})?(?:${names.join('|')})(?![A-Za-z0-9_\\uFF10-\\uFF19\\uFF21-\\uFF3A\\uFF3F\\uFF41-\\uFF5A]))`,
    'giu'
  );
  return text.replace(pattern, '&lt;');
}

/** One tag character, also as its full-width form. */
function lookalikes(char: string): string {
  const code = char.charCodeAt(0);
  const fullWidth = String.fromCharCode(char === '_' ? 0xff3f : code + 0xfee0);
  return `[${char}${fullWidth}]`;
}
