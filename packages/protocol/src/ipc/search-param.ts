/**
 * One query value out of a raw search string, without `URLSearchParams`.
 *
 * This package's `lib` is the ECMAScript core alone — no DOM, no Node — which is
 * what "pure-Zod leaf" costs and buys. Percent- and `+`-decoding are done the
 * way a form-encoded query is defined, so the parse agrees with the browser's.
 *
 * Shared by every main→renderer handshake that travels as a query parameter on
 * the document main loads (`?windowControls=inset`'s road, UX-FEEL r6 #17): the transcript
 * reader cutover flag and the desk layout rollback flag both read their value
 * through this, rather than each carrying its own parser to disagree with.
 */
export function searchParamValue(search: string, key: string): string | undefined {
  const query = search.startsWith('?') ? search.slice(1) : search;
  const decode = (part: string): string => {
    try {
      return decodeURIComponent(part.replace(/\+/gu, ' '));
    } catch {
      return part;
    }
  };
  for (const pair of query.split('&')) {
    if (pair.length === 0) continue;
    const separator = pair.indexOf('=');
    const name = separator < 0 ? pair : pair.slice(0, separator);
    if (decode(name) !== key) continue;
    return separator < 0 ? '' : decode(pair.slice(separator + 1));
  }
  return undefined;
}
