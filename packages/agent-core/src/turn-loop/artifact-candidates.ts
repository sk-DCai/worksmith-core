interface ArtifactCandidate {
  readonly title: string;
  readonly kind: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

const ARTIFACT_OPEN_RE = /<artifact\b([^>]*)>/giu;
const ARTIFACT_CLOSE = '</artifact>';
const ATTRIBUTE_RE = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;

function parseAttributes(raw: string): Readonly<Record<string, string>> {
  const entries: Array<readonly [string, string]> = [];
  ATTRIBUTE_RE.lastIndex = 0;
  let match = ATTRIBUTE_RE.exec(raw);
  while (match !== null) {
    const name = match[1];
    if (name) entries.push([name, match[2] ?? match[3] ?? '']);
    match = ATTRIBUTE_RE.exec(raw);
  }
  return Object.fromEntries(entries);
}

function normalizeKind(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('markdown') || lower === 'md') return 'markdown';
  if (lower.includes('code') || lower.includes('javascript') || lower.includes('typescript')) {
    return 'code';
  }
  return 'html';
}

function mimeForKind(kind: string, override?: string): string {
  if (override) return override.slice(0, 256);
  if (kind === 'markdown') return 'text/markdown';
  if (kind === 'code') return 'text/plain';
  return 'text/html';
}

export function extractArtifactCandidates(text: string): ArtifactCandidate[] {
  const candidates: ArtifactCandidate[] = [];
  ARTIFACT_OPEN_RE.lastIndex = 0;
  let match = ARTIFACT_OPEN_RE.exec(text);
  while (match !== null) {
    const openEnd = match.index + match[0].length;
    const closeIndex = text.indexOf(ARTIFACT_CLOSE, openEnd);
    if (closeIndex < 0) break;
    const body = text.slice(openEnd, closeIndex);
    const attrs = parseAttributes(match[1] ?? '');
    const kind = normalizeKind(attrs.kind ?? attrs.type ?? attrs.mediaType ?? 'text/plain');
    candidates.push({
      title: (
        attrs.title ??
        attrs.name ??
        attrs.identifier ??
        `artifact-${candidates.length + 1}`
      ).slice(0, 256),
      kind,
      mimeType: mimeForKind(kind, attrs.mediaType),
      sizeBytes: new TextEncoder().encode(body).byteLength,
    });
    match = ARTIFACT_OPEN_RE.exec(text);
  }
  return candidates;
}
