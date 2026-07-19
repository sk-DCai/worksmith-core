const TAG_NAME_RE = /^[A-Z][A-Z0-9_]*$/u;

/**
 * Neutralizes literal delimiter tags inside untrusted text so the content
 * cannot close (or reopen) the wrapper the caller is about to put around it.
 * Escapes only the leading `<` of `<TAG>` / `</TAG>` occurrences,
 * case-insensitively, leaving the rest of the text readable.
 */
export function escapeDelimiterTags(text: string, tagNames: readonly string[]): string {
  if (text.length === 0 || tagNames.length === 0) return text;
  for (const tagName of tagNames) {
    if (!TAG_NAME_RE.test(tagName)) {
      throw new Error(`invalid delimiter tag name: ${tagName}`);
    }
  }
  const pattern = new RegExp(`<(?=/?(?:${tagNames.join('|')})>)`, 'giu');
  return text.replace(pattern, '&lt;');
}
