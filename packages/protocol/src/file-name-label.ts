/**
 * The ONE rule for naming a file a person can see without seeing its path
 * (LOG-LABEL-1, crisp CR-5): a path's last segment, kept only when it reads as
 * a plain file name and the product's secret mask leaves it untouched.
 *
 * Two surfaces name files this way and must never disagree: the Log's tool rows
 * (`toolActivityLabel`, @worksmith/db) and the public run stream's
 * `pathName` (`withPublicPathName`, @worksmith/agent-core), which feeds the
 * chat's live activity line. Each passes the same mask (`redactSensitiveDetailed`),
 * so the live line can never show a name the Log would hide.
 */

/**
 * Hides secrets in text a person typed or a model wrote. Must never throw. It
 * gets the raw text, hidden characters included, so it must read through them
 * itself, as the product's mask does (SECRET-MASK-2).
 */
type FileNameMask = (text: string) => string;

/** Control and format characters (U+202E and the other bidi controls among them). */
export const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

/** The longest name a label repeats; a longer one is not a name. */
const NAME_CHARACTERS = 120;

/** The mask left it alone: a masked subject is dropped rather than shown half-hidden. */
export function survivesMask(value: string, mask: FileNameMask): boolean {
  try {
    return mask(value) === value;
  } catch {
    return false;
  }
}

/** A path's last segment when it reads as a plain file name, or null. */
export function fileNameLabel(path: string, mask: FileNameMask): string | null {
  if (path.includes('[REDACTED')) return null;
  const segments = path.split(/[/\\]+/u).filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '..')) return null;
  const last = segments.at(-1)?.trim() ?? '';
  if (last.length === 0 || last === '.' || last.length > NAME_CHARACTERS) return null;
  if (CONTROL_OR_FORMAT.test(last)) return null;
  return survivesMask(last, mask) ? last : null;
}
