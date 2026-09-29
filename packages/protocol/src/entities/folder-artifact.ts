import { z } from 'zod';
import { utf8ByteLength } from '../runtime/limits.js';
import { nonnegativeSafeIntegerSchema } from './common.js';

export const FOLDER_OUTPUT_LIMITS = {
  files: 10_000,
  fileBytes: 67_108_864,
  totalBytes: 536_870_912,
  depth: 32,
  enumeratedEntries: 50_000,
  pathBytes: 1_024,
  // JSON escaping can expand every path character to six bytes.
  metadataBytes: 64 * 1_024 * 1_024,
} as const;

export const FOLDER_ALWAYS_EXCLUDED = [
  '.git',
  'node_modules',
  '.DS_Store',
  '.worksmith-revisions',
  '.worksmith',
] as const;

export function isAlwaysExcludedFolderName(name: string): boolean {
  return FOLDER_ALWAYS_EXCLUDED.some((excluded) => excluded === name);
}

/**
 * The file types a website the agent built is made of (SITE-1, CL-849). Only
 * these are members of a site's Website card, its snapshot and its preview;
 * any other file written in a site folder (a price list CSV, a PDF menu) is a
 * deliverable of its own with its own card.
 */
export const SITE_WEB_ASSET_EXTENSIONS = [
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'json',
  'map',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'ico',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'webmanifest',
] as const;

const siteWebAssetExtensions: ReadonlySet<string> = new Set(SITE_WEB_ASSET_EXTENSIONS);

/** Whether a file (by its path or name) is a web asset, so part of a site rather than its own card. */
export function isSiteWebAsset(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && siteWebAssetExtensions.has(name.slice(dot + 1).toLowerCase());
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: The C4 path contract excludes C0/C1 controls.
const forbiddenPathCharacter = /[\\\u0000-\u001f\u007f-\u009f]/u;
const loneSurrogate = /[\uD800-\uDFFF]/u;

export const folderRelativePathSchema = z
  .string()
  .min(1)
  .max(FOLDER_OUTPUT_LIMITS.pathBytes)
  .refine(
    (value) => {
      const components = value.split('/');
      return (
        !/^[A-Za-z]:/u.test(value) &&
        !forbiddenPathCharacter.test(value) &&
        !loneSurrogate.test(value) &&
        utf8ByteLength(value) <= FOLDER_OUTPUT_LIMITS.pathBytes &&
        components.length <= FOLDER_OUTPUT_LIMITS.depth &&
        components.every((part) => part !== '' && part !== '.' && part !== '..')
      );
    },
    { message: 'Invalid folder-relative path' }
  );

export const folderManifestEntrySchema = z
  .object({
    path: folderRelativePathSchema.refine(
      (value) => !value.split('/').some(isAlwaysExcludedFolderName),
      'Excluded folder member'
    ),
    size: nonnegativeSafeIntegerSchema.max(FOLDER_OUTPUT_LIMITS.fileBytes),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();

/** Valid UTF-8 byte order is Unicode scalar order, unlike JS UTF-16 or locale order. */
export function compareFolderPaths(left: string, right: string): number {
  const a = left[Symbol.iterator]();
  const b = right[Symbol.iterator]();
  for (;;) {
    const x = a.next();
    const y = b.next();
    if (x.done || y.done) return x.done ? (y.done ? 0 : -1) : 1;
    const order = (x.value.codePointAt(0) ?? 0) - (y.value.codePointAt(0) ?? 0);
    if (order !== 0) return order;
  }
}

export const folderManifestSchema = z
  .array(folderManifestEntrySchema)
  .min(1)
  .max(FOLDER_OUTPUT_LIMITS.files)
  .superRefine((entries, context) => {
    const names = new Set(entries.map((entry) => entry.path));
    let total = 0;
    for (const [index, entry] of entries.entries()) {
      total += entry.size;
      const previous = entries[index - 1];
      const parts = entry.path.split('/');
      if (
        (previous && compareFolderPaths(previous.path, entry.path) >= 0) ||
        parts.slice(0, -1).some((_, end) => names.has(parts.slice(0, end + 1).join('/')))
      ) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'Conflicting manifest paths' });
        break;
      }
    }
    if (total > FOLDER_OUTPUT_LIMITS.totalBytes)
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Folder byte limit exceeded' });
  });

export const folderSelectionSchema = z
  .object({
    entry: folderRelativePathSchema.default('index.html'),
    includeDotfiles: z.array(folderRelativePathSchema).max(FOLDER_OUTPUT_LIMITS.files).default([]),
  })
  .strict()
  .superRefine((selection, context) => {
    if (
      new Set(selection.includeDotfiles).size !== selection.includeDotfiles.length ||
      selection.includeDotfiles.some(
        (path) => !path.split('/').some((part) => part.startsWith('.'))
      ) ||
      [selection.entry, ...selection.includeDotfiles].some((path) =>
        path.split('/').some(isAlwaysExcludedFolderName)
      )
    )
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid folder selection' });
  });

export const folderVersionMetadataSchema = z
  .object({
    format: z.literal('worksmith.folder.v1'),
    entry: folderRelativePathSchema,
    manifest: folderManifestSchema,
    rootHash: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict()
  .superRefine((folder, context) => {
    if (!folder.manifest.some((member) => member.path === folder.entry && member.size > 0))
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Missing or empty folder entry' });
  });

export type FolderManifestEntry = z.infer<typeof folderManifestEntrySchema>;
export type FolderSelection = z.infer<typeof folderSelectionSchema>;
export type FolderVersionMetadata = z.infer<typeof folderVersionMetadataSchema>;

/** The shared C4 wire encoding; callers use their platform SHA-256, not a second serializer. */
export function encodeFolderManifest(
  entry: string,
  manifest: readonly FolderManifestEntry[]
): string {
  return JSON.stringify([
    'worksmith.folder.v1',
    entry,
    manifest.map((member) => [member.path, member.size, member.contentHash]),
  ]);
}
