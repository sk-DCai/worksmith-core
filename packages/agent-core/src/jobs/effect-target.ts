import { canonicalEffectJson } from './job-identity.js';

// biome-ignore lint/suspicious/noControlCharactersInRegex: Deliberately reject C0 controls in durable identity fields.
const c0Controls = /[\u0000-\u001f]/u;

/**
 * Issued only by C2's trusted resolver adapter. comparisonPath contains the
 * OS-issued on-disk spelling for an existing target, or C2's NFC spelling for
 * a missing target (CL-068). It is never generic case/Unicode folding.
 * C1 cannot establish these facts: it performs no filesystem I/O.
 */
export interface TrustedFileTargetFacts {
  readonly kind: 'file';
  readonly volumeId: string;
  readonly canonicalPath: string;
  readonly comparisonPath: string;
  readonly resolution: 'existing' | 'verified-ancestor';
  readonly targetKind: 'file' | 'directory';
  readonly requestedTrailingSeparator: boolean;
}

export interface TrustedResourceTargetFacts {
  readonly kind: 'app' | 'message' | 'scratch';
  readonly provider: string;
  readonly accountId: string;
  readonly resourceId: string;
}

export type TrustedEffectTargetFacts = TrustedFileTargetFacts | TrustedResourceTargetFacts;

function requireText(value: string): string {
  if (!value || value.length > 8192 || /[\uD800-\uDFFF]/u.test(value) || c0Controls.test(value)) {
    throw new TypeError('Invalid trusted target fact');
  }
  return value;
}

/** Never resolves symlinks, collapses .., lowercases or probes nonexistent paths. */
export function normalizeEffectTarget(facts: TrustedEffectTargetFacts): string {
  if (facts.kind !== 'file') {
    if (!['app', 'message', 'scratch'].includes(facts.kind))
      throw new TypeError('Unknown target kind');
    return canonicalEffectJson([
      facts.kind,
      requireText(facts.provider),
      requireText(facts.accountId),
      requireText(facts.resourceId),
    ]);
  }
  if (!['existing', 'verified-ancestor'].includes(facts.resolution)) {
    throw new TypeError('Unverified target resolution');
  }
  if (facts.targetKind !== 'file' && facts.targetKind !== 'directory')
    throw new TypeError('Unknown file target kind');
  if (facts.targetKind === 'file' && facts.requestedTrailingSeparator)
    throw new TypeError('A file target cannot have a trailing separator');
  for (const path of [facts.canonicalPath, facts.comparisonPath]) {
    requireText(path);
    if (facts.targetKind === 'file' && path.endsWith('/'))
      throw new TypeError('A file target cannot have a trailing separator');
    const segments = (facts.targetKind === 'directory' ? path.replace(/\/+$/u, '') : path)
      .split('/')
      .slice(1);
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      segments.some((part) => !part || part === '.' || part === '..')
    ) {
      throw new TypeError('Target path must already be resolved');
    }
  }
  const path =
    facts.targetKind === 'directory'
      ? facts.comparisonPath.replace(/\/+$/u, '') || '/'
      : facts.comparisonPath;
  if (facts.targetKind === 'file' && path.endsWith('/'))
    throw new TypeError('A file target cannot have a trailing separator');
  return canonicalEffectJson(['file', requireText(facts.volumeId), path]);
}
