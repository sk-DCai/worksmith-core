// WHERE A FILE LIVES, IN THE WORDS AN APPROVAL CARD USES (C-29).
//
// A permission card is a short question and a few short rows. What it had
// instead was one sentence carrying a whole absolute path — "Save a new file
// w3-gate-note.md in /private/tmp/…/workspace/?" — and, directly beneath it, a
// `Path` row printing the very same characters again. Two thirds of the card
// was one path, said twice, wrapping mid-token.
//
// The design's question names the OBJECT and the FOLDER BY NAME ("Save a new
// file w3-gate-note.md in Acme / Drafts?") and leaves the location to the rows.
// This module is that naming rule, on its own, as string arithmetic: absolute
// path + the folders this agent was granted + the home directory in, a label
// and a path out. It is pure and POSIX-only for the same reason the summaries
// beside it are — agent-core does not import `node:path`.

const SEPARATOR = '/';

/** Drop one trailing separator, keeping a bare root intact. */
function withoutTrailingSeparator(path: string): string {
  return path.length > 1 && path.endsWith(SEPARATOR) ? path.slice(0, -1) : path;
}

/** The last segment of a path — a folder's own name. */
function lastSegment(path: string): string {
  const trimmed = withoutTrailingSeparator(path);
  const index = trimmed.lastIndexOf(SEPARATOR);
  return index < 0 ? trimmed : trimmed.slice(index + 1);
}

/** Shorten an absolute path for display, collapsing the home directory to `~`. */
export function homeRelativePath(path: string, homeDir?: string): string {
  if (homeDir === undefined || homeDir.length === 0) return path;
  const home = withoutTrailingSeparator(homeDir);
  if (path === home) return '~';
  if (path.startsWith(`${home}${SEPARATOR}`)) return `~${path.slice(home.length)}`;
  return path;
}

/** `{ dir, name }` for an absolute path; `dir` is `''` for a bare name. */
export function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const trimmed = withoutTrailingSeparator(path);
  const lastSeparator = trimmed.lastIndexOf(SEPARATOR);
  if (lastSeparator < 0) return { dir: '', name: trimmed };
  return { dir: trimmed.slice(0, lastSeparator), name: trimmed.slice(lastSeparator + 1) };
}

export interface FolderDisplayOptions {
  /** Absolute home directory, so a folder under it reads `~/…`. */
  readonly homeDir?: string;
  /**
   * The folders this agent has been granted, as absolute paths. A folder inside
   * one of them is named RELATIVE TO IT — the grant is what the user chose and
   * therefore the name they know it by.
   */
  readonly workspaceRoots?: readonly string[];
}

export interface FolderDisplay {
  /**
   * What the QUESTION calls the folder: `Acme / Drafts` inside a granted folder,
   * `~/Design/spring` under home, and otherwise the folder's own name. Never a
   * system path — the sentence a person answers is not the place for one.
   *
   * Empty only when the caller passed no folder at all, which is the one case
   * where the question has to be asked without naming a place.
   */
  readonly label: string;
  /**
   * The whole folder, home-collapsed — what the card's detail row prints, and
   * the only place the full location appears.
   */
  readonly path: string;
}

/**
 * The segments of `folder` below `root`, or null when it is not inside it.
 * `[]` means the folder IS the root.
 */
function segmentsBelow(root: string, folder: string): readonly string[] | null {
  const from = withoutTrailingSeparator(root);
  const to = withoutTrailingSeparator(folder);
  if (from.length === 0) return null;
  if (to === from) return [];
  if (!to.startsWith(`${from}${SEPARATOR}`)) return null;
  return to
    .slice(from.length + 1)
    .split(SEPARATOR)
    .filter((segment) => segment.length > 0);
}

/**
 * Name a folder the way a card should: a short label for the question, and the
 * full home-collapsed path for the detail row.
 *
 * The NEAREST granted folder wins when grants nest, because the nearer one is
 * the more specific thing the user chose and so the name they would use.
 */
export function describeFolder(folder: string, options: FolderDisplayOptions = {}): FolderDisplay {
  const trimmed = withoutTrailingSeparator(folder);
  const path = homeRelativePath(trimmed, options.homeDir);
  if (trimmed.length === 0) return { label: '', path: '' };

  let nearest: { readonly root: string; readonly rest: readonly string[] } | null = null;
  for (const root of options.workspaceRoots ?? []) {
    const rest = segmentsBelow(root, trimmed);
    if (rest === null) continue;
    if (nearest === null || root.length > nearest.root.length) nearest = { root, rest };
  }
  if (nearest !== null) {
    const rootName = lastSegment(nearest.root);
    if (rootName.length > 0) return { label: [rootName, ...nearest.rest].join(' / '), path };
  }

  // Outside every granted folder. `~/…` is short and familiar enough to say in
  // a sentence; an absolute system path is neither, so the question names the
  // folder and the row below keeps the location.
  if (path === '~' || path.startsWith(`~${SEPARATOR}`)) return { label: path, path };
  const name = lastSegment(trimmed);
  return { label: name.length === 0 ? path : name, path };
}

/**
 * Name the folder an object SITS IN — the shape every file-tool question needs.
 */
export function describeParentFolder(
  path: string,
  options: FolderDisplayOptions = {}
): FolderDisplay {
  return describeFolder(splitPath(path).dir, options);
}
