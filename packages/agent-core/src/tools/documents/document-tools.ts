import type { FolderGrant } from '@worksmith/protocol';
import { createSafeToolError } from '@worksmith/protocol';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import type { Result } from '../../shared/result.js';
import type { ExecutionAbortOptions } from '../execution-control.js';
import type {
  FileWorkspaceError,
  FileWorkspacePort,
  WriteFileOptions,
  WriteFileOutcome,
} from '../fs/file-workspace-port.js';
import { createInMemoryFileReadReceipts, type FileReadReceipts } from '../fs/read-receipts.js';
import { summarizeRead, summarizeWrite } from '../fs/summaries.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import type { DocumentBlock, DocumentPort } from './document-port.js';

/**
 * W6's five document tools: `sheet.read`, `doc.read`, `doc.create`,
 * `pdf.read_text`, `pdf.create`.
 *
 * THEY ARE FILE TOOLS, and that is the point. Each one carries an EXISTING
 * permission key — `fs.read` for the three reads, `fs.write` for the two
 * creates — so nothing here is a new permission surface and nothing here is a
 * bypass. A user who granted an agent read access to a folder has granted it
 * the right to read the documents in that folder; a tool that could read a
 * `.docx` under some other key would be a second door into the same room.
 *
 * The consequence is that they are gated by the same evaluator, appear on the
 * same approval cards with the same authored copy, and leave the same
 * footprints — which is what makes a `.docx` an agent wrote become an artifact,
 * with a version and a hash, exactly as a `.csv` does.
 *
 * `sheet.write` is NOT here. It already exists as `fs.write_sheet` (it gained
 * multi-sheet support in this wave rather than a second spelling); adding a
 * duplicate under a new name would give the model two tools for one job and
 * split the permission surface for it in half.
 *
 * BUILT ONLY WHEN A PORT EXISTS. Like `fs.write_sheet`, absence is invisible
 * rather than a facade: a tool the model can call but that has no backend burns
 * a turn every time it is tried.
 */

const MAX_PATH_LENGTH = 4_096;
/** Most blocks one authored document may carry. */
export const MAX_DOCUMENT_BLOCKS = 5_000;
/** Longest text one block may carry. */
export const MAX_BLOCK_TEXT = 20_000;
export const MAX_DOCUMENT_TABLE_ROWS = 500;
export const MAX_DOCUMENT_TABLE_COLUMNS = 32;

const pathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_LENGTH)
  .describe('Absolute path inside a folder the agent has been granted.');

const readInputSchema = z.object({ path: pathSchema }).strict();
type ReadInput = z.infer<typeof readInputSchema>;

const blockSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('heading'),
      level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
      text: z.string().max(MAX_BLOCK_TEXT),
    })
    .strict(),
  z.object({ kind: z.literal('paragraph'), text: z.string().max(MAX_BLOCK_TEXT) }).strict(),
  z.object({ kind: z.literal('bullet'), text: z.string().max(MAX_BLOCK_TEXT) }).strict(),
  z.object({ kind: z.literal('numbered'), text: z.string().max(MAX_BLOCK_TEXT) }).strict(),
  z
    .object({
      kind: z.literal('table'),
      rows: z
        .array(z.array(z.string().max(MAX_BLOCK_TEXT)).max(MAX_DOCUMENT_TABLE_COLUMNS))
        .max(MAX_DOCUMENT_TABLE_ROWS),
    })
    .strict(),
]);

const createInputSchema = z
  .object({
    path: pathSchema,
    title: z.string().max(MAX_BLOCK_TEXT).optional(),
    blocks: z.array(blockSchema).min(1).max(MAX_DOCUMENT_BLOCKS),
  })
  .strict();
type CreateInput = z.infer<typeof createInputSchema>;

const OUT_OF_GRANT = {
  ok: false as const,
  error: createSafeToolError('out_of_grant'),
};

export interface DocumentToolContext {
  readonly port: FileWorkspacePort;
  readonly documents: DocumentPort;
  readonly grants: readonly FolderGrant[] | (() => readonly FolderGrant[]);
  readonly homeDir?: string;
  /**
   * Where this tool set records what it has seen on disk, so a later write can
   * refuse to overwrite bytes that moved (F-18).
   *
   * INJECT THE SAME STORE the fs tools use. A document create and a text write
   * to one path are two writers of one file; separate receipt stores would let
   * each one's drift check pass against a snapshot the other had already
   * invalidated.
   */
  readonly readReceipts?: FileReadReceipts;
}

const extensionOf = (path: string): string => {
  const name =
    path
      .split(/[/\\]+/)
      .filter(Boolean)
      .at(-1) ?? path;
  const dot = name.lastIndexOf('.');
  return dot <= 0 || dot === name.length - 1 ? '' : name.slice(dot + 1).toLowerCase();
};

/** Total characters a draft carries — the bound that actually binds. */
export function draftTextLength(blocks: readonly DocumentBlock[]): number {
  return blocks.reduce(
    (total, block) =>
      total +
      (block.kind === 'table'
        ? block.rows.reduce((row, cells) => row + cells.join('').length, 0)
        : block.text.length),
    0
  );
}

/** Most characters one authored document may carry across all its blocks. */
export const MAX_DOCUMENT_TEXT = 2_000_000;

export function buildDocumentTools(context: DocumentToolContext): ToolSet {
  const grantsNow = (): readonly FolderGrant[] =>
    typeof context.grants === 'function' ? context.grants() : context.grants;
  const receipts = context.readReceipts ?? createInMemoryFileReadReceipts();
  const preconditionFor = (resolved: string, control: ExecutionAbortOptions): WriteFileOptions => {
    const expected = receipts.expected(resolved);
    return {
      ...(control.abortSignal ? { abortSignal: control.abortSignal } : {}),
      ...(expected === undefined ? {} : { precondition: { expectedContentHash: expected } }),
    };
  };

  /** Resolve, then run `work`. Every tool here shares exactly this preamble. */
  const withResolved = async <T>(
    path: string,
    work: (resolved: string) => Promise<T>
  ): Promise<T | typeof OUT_OF_GRANT> => {
    const resolved = await context.port.resolveWithinGrant(path, grantsNow());
    if (resolved === null) return OUT_OF_GRANT;
    return work(resolved);
  };

  const readSheetTool = tool({
    description:
      'Read a spreadsheet (.xlsx) inside a granted folder. Returns every sheet with its cell values AND the formula text of each cell that has one, so a formula reads as `SUM(B2:B13)` rather than as the number it happens to have computed.',
    inputSchema: readInputSchema,
    async execute(input: ReadInput) {
      return withResolved(input.path, async (resolved) => {
        const result = await context.documents.readSheet(resolved);
        if (!result.ok) return { ok: false as const, error: result.error };
        const { contentHash, ...parsed } = result.value;
        receipts.observed(resolved, contentHash);
        return { ok: true as const, path: input.path, ...parsed };
      });
    },
  });

  const readDocumentTool = tool({
    description:
      'Read a Word document (.docx) inside a granted folder. Returns its text and its structure — headings, paragraphs, lists, tables. Formatting is not preserved; `coverage` says whether any of the document could not be read.',
    inputSchema: readInputSchema,
    async execute(input: ReadInput) {
      return withResolved(input.path, async (resolved) => {
        const result = await context.documents.readDocument(resolved);
        if (!result.ok) return { ok: false as const, error: result.error };
        const { contentHash, ...parsed } = result.value;
        receipts.observed(resolved, contentHash);
        return { ok: true as const, path: input.path, ...parsed };
      });
    },
  });

  const readPdfTool = tool({
    description:
      'Extract the text of a PDF inside a granted folder. `coverage` says how much of the file was readable: `partial` means real text was found and more exists that this reader could not decode — say so rather than treating it as the whole document.',
    inputSchema: readInputSchema,
    async execute(input: ReadInput) {
      return withResolved(input.path, async (resolved) => {
        const result = await context.documents.readPdfText(resolved);
        if (!result.ok) return { ok: false as const, error: result.error };
        const { contentHash, ...parsed } = result.value;
        receipts.observed(resolved, contentHash);
        return { ok: true as const, path: input.path, ...parsed };
      });
    },
  });

  /**
   * The shared body of the two create tools — same shape, different format.
   * Each port reports its length on the result: `doc.create` a page estimate,
   * `pdf.create` the exact page count.
   */
  const createWith = (
    extension: 'docx' | 'pdf',
    write: (
      ...args: Parameters<DocumentPort['createPdf']>
    ) => Promise<
      Result<
        WriteFileOutcome & { readonly estimatedPages?: number; readonly pages?: number },
        FileWorkspaceError
      >
    >
  ) =>
    async function execute(input: CreateInput, control: ExecutionAbortOptions = {}) {
      // Both checks read no disk and disclose nothing, so they run before the
      // grant probe: a call that cannot work is refused without touching the
      // filesystem, and the model gets an authored sentence rather than a bare
      // out-of-grant on a path it was never going to be allowed to name.
      if (extensionOf(input.path) !== extension) {
        return {
          ok: false as const,
          error: createSafeToolError('document_path_extension_mismatch'),
        };
      }
      if (draftTextLength(input.blocks) > MAX_DOCUMENT_TEXT) {
        return { ok: false as const, error: createSafeToolError('document_too_large') };
      }
      return withResolved(input.path, async (resolved) => {
        const result = await write(
          resolved,
          {
            blocks: input.blocks,
            ...(input.title === undefined ? {} : { title: input.title }),
          },
          preconditionFor(resolved, control)
        );
        if (!result.ok) return { ok: false as const, error: result.error };
        receipts.observed(resolved, result.value.contentHash);
        // None of these field names is a bulk-content key the public sanitizer
        // blanks (`body`/`contents`/`data`/`raw`), so the outcome renders in the
        // transcript instead of reading as [REDACTED].
        return {
          ok: true as const,
          path: input.path,
          created: result.value.created,
          bytesWritten: result.value.bytesWritten,
          format: extension,
          ...(result.value.estimatedPages === undefined
            ? {}
            : { estimatedPages: result.value.estimatedPages }),
          ...(result.value.pages === undefined ? {} : { pages: result.value.pages }),
        };
      });
    };

  const createDocumentTool = tool({
    description:
      'Create a Word document (.docx) inside a granted folder from a list of blocks — headings, paragraphs, bullets, numbered items, and simple tables. The path must end in .docx. Overwrites the file if it already exists. This is the only way to produce a real .docx; fs.write only writes text. `title` is shown as the first heading, so do not repeat it as the first block. The result carries `estimatedPages`, how many US Letter pages the file is expected to print on: check it before telling the person how long the document is or that it fits a length they asked for, and when it is over, shorten or tighten the blocks and create the document again.',
    inputSchema: createInputSchema,
    execute: createWith('docx', context.documents.createDocument.bind(context.documents)),
  });

  const createPdfTool = tool({
    description:
      'Create a PDF inside a granted folder from a list of blocks — headings, paragraphs, bullets, numbered items, and simple tables. The path must end in .pdf. Text wraps and pages break automatically. Overwrites the file if it already exists. `title` is shown as the first heading, so do not repeat it as the first block. The result carries `pages`, the exact number of US Letter pages the PDF has: check it before telling the person how long the PDF is or that it fits a length they asked for, and when it is over, shorten or tighten the blocks and create the PDF again.',
    inputSchema: createInputSchema,
    execute: createWith('pdf', context.documents.createPdf.bind(context.documents)),
  });

  const coercePath = (input: unknown): string =>
    typeof input === 'object' && input !== null && 'path' in input
      ? String((input as { path: unknown }).path)
      : '';

  return {
    'sheet.read': attachGatedToolMetadata(readSheetTool, {
      permissionKey: 'fs.read',
      riskProfile: 'low',
      summarize: (input) => summarizeRead(coercePath(input), context),
    }),
    'doc.read': attachGatedToolMetadata(readDocumentTool, {
      permissionKey: 'fs.read',
      riskProfile: 'low',
      summarize: (input) => summarizeRead(coercePath(input), context),
    }),
    'pdf.read_text': attachGatedToolMetadata(readPdfTool, {
      permissionKey: 'fs.read',
      riskProfile: 'low',
      summarize: (input) => summarizeRead(coercePath(input), context),
    }),
    'doc.create': attachGatedToolMetadata(createDocumentTool, {
      permissionKey: 'fs.write',
      riskProfile: 'medium',
      summarize: (input, facts) => summarizeWrite(coercePath(input), context, facts),
    }),
    'pdf.create': attachGatedToolMetadata(createPdfTool, {
      permissionKey: 'fs.write',
      riskProfile: 'medium',
      summarize: (input, facts) => summarizeWrite(coercePath(input), context, facts),
    }),
  };
}
