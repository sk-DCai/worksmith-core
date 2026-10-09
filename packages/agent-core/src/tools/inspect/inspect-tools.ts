// `inspect_output` — the agent looks at what it made (L5-6).
//
// It takes a path inside the agent's reach (judged exactly as `fs.read` is) or
// a registered artifact version (judged as `artifact.read`, read from C2's
// retained snapshot), and gives the model PICTURES of it: a PDF's pages, an
// image file (a scanned invoice), within INSPECT_OUTPUT_LIMITS. `fs.read` stays
// text-only; this is the one way an image reaches the model from a tool.
//
// WHICH KEY, PER CALL (CL-277 option A). The tool's metadata resolves the
// target kind from the input: a path is a filesystem target and meets the
// gate's grant checks; an artifact version is a capability target. The tool
// never checks its own grants — the gate does, before anything is reserved.
//
// WHERE THE PICTURES GO. The tool result is text (Bedrock refuses images in a
// tool result, CL-201); the pictures go to the run's image store and the step
// runner attaches them after this result (`tool-output-images.ts`).
//
// OPTIONS THAT DO NOTHING ARE REFUSED (INSPECT-IMG-1). `pages` applies to a PDF
// or a workbook and `widths` to a site; a single image takes neither. A call
// that gives one where it does nothing is refused in plain words and shows no
// picture, rather than quietly ignored: in inv-t02 r1 the model "zoomed" into a
// photo with ever-changing widths, and each look was a new call to RG-1. Only
// the port knows the kind (it reads the bytes), so this is checked on its answer.
//
// A SITE THE RUN WROTE, BY ITS PATH (PI1). A site is pictured by its registered
// folder version, and sites were registered only at turn finalization, so an
// agent could not check a site before answering. Its index.html path (or its
// folder) now registers the run's own site through the port and pictures that
// version; the result names it in `site`, and the refusals say which route works.

import { estimateImageTokens, INSPECT_OUTPUT_LIMITS } from '@worksmith/protocol';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { ARTIFACT_READ_PERMISSION_KEY, artifactVersionTarget } from '../a2a/permission-keys.js';
import type { FolderGrantsSource } from '../fs/file-workspace-port.js';
import { summarizeRead } from '../fs/summaries.js';
import { attachGatedToolMetadata, type ToolTargetKind } from '../tool-metadata.js';
import type {
  InspectFileKind,
  InspectImage,
  InspectOutputPort,
  InspectRefusal,
  InspectRequest,
  InspectTarget,
} from './inspect-port.js';
import { INSPECT_OUTPUT_TOOL_NAME, type ToolOutputImageStore } from './tool-output-images.js';

// Flat, with no refinement: a refined zod schema is opaque to the tool
// fingerprint and would change the run's tool hash on every restart. "Exactly
// one target" is checked in `targetOf` instead.
const inspectInputSchema = z
  .object({
    /** A file inside the agent's granted folders, as for fs.read. */
    path: z.string().min(1).max(4096).optional(),
    /** A registered output version, as a message or receipt names it. */
    artifactId: z.string().min(1).max(128).optional(),
    version: z.number().int().positive().optional(),
    pages: z.array(z.number().int().min(1)).min(1).max(INSPECT_OUTPUT_LIMITS.maxImages).optional(),
    widths: z
      .array(z.number().int().min(320).max(INSPECT_OUTPUT_LIMITS.maxLongSidePx))
      .min(1)
      .max(4)
      .optional(),
  })
  .strict();
type InspectInput = z.infer<typeof inspectInputSchema>;

const INSPECT_DESCRIPTION = `Look at a file you made, as pictures: a PDF's pages, an image file (for example a scanned invoice), a workbook's sheets as they show in the grid, or a website you built as screenshots. Give either a path inside your folders, or an artifactId and version. For a website you wrote in this job, give the path of its index.html (or its folder): Worksmith registers the site as it is now and names its artifactId and version, so you can check it before you answer; code.publish is for single files, not sites. "pages" picks up to ${INSPECT_OUTPUT_LIMITS.maxImages} PDF pages or workbook sheets, numbered from 1 (the first ones by default). "widths" sets a website's screenshot widths in pixels (1440 and 390 by default). Neither applies to anything else, and a call that gives one where it does not apply is refused. A picture is shown at one fixed size; looking again shows the same picture. The pictures follow the result as an attachment from Worksmith, once, and stay only for the next step, so write down everything you will need from them in your reply. Use it to check a layout, read a scan, or confirm a fix.`;

/** The options each kind of file takes; any other option given is refused. */
const APPLIES_TO: Readonly<Record<InspectFileKind, readonly ('pages' | 'widths')[]>> = {
  image: [],
  pdf: ['pages'],
  workbook: ['pages'],
  site: ['widths'],
};

/** The one target this input names, or null when it names none or both. */
function targetOf(input: InspectInput): InspectTarget | null {
  if (input.path !== undefined && input.artifactId === undefined) {
    return { kind: 'path', path: input.path };
  }
  if (input.path === undefined && input.artifactId !== undefined && input.version !== undefined) {
    return { kind: 'artifact', artifactId: input.artifactId, version: input.version };
  }
  return null;
}

/**
 * The call's target kind. Anything that is not a well-formed artifact target is
 * a filesystem target, so the gate's grant checks run (fail closed).
 */
function targetKindOf(input: unknown): ToolTargetKind {
  const parsed = inspectInputSchema.safeParse(input);
  const target = parsed.success ? targetOf(parsed.data) : null;
  return target?.kind === 'artifact' ? 'capability' : 'filesystem';
}

/** Refusals the tool makes itself, besides the port's. */
type ToolRefusal =
  | 'no_image_input'
  | 'invalid_target'
  | 'options_not_for_image'
  | 'widths_not_for_document'
  | 'pages_not_for_site';

const REFUSAL_NOTES: Readonly<Record<InspectRefusal | ToolRefusal, string>> = {
  no_image_input:
    'The model this agent uses cannot read images, so it cannot look at files. Read the text with fs.read instead, or tell the user a model that reads images is needed.',
  invalid_target: 'Give either a path, or an artifactId with its version — exactly one of the two.',
  out_of_grant: 'That path is outside the folders this agent may read.',
  not_found: 'There is no file there. Check the path, or the artifactId and version.',
  not_granted:
    'That version does not exist, or it is not yours and was not handed to you, so it cannot be opened. Check the artifactId and version; if another agent made it, ask it to hand it over.',
  unavailable: 'Worksmith no longer holds that version’s bytes, so it cannot be shown.',
  too_large: `The file is too large to picture (the limit is ${INSPECT_OUTPUT_LIMITS.maxInputBytes / (1024 * 1024)} MB, or ${INSPECT_OUTPUT_LIMITS.maxSourceMegapixels} megapixels for an image).`,
  unsupported_kind:
    'Only PDFs and PNG or JPEG images can be pictured. Read other files with fs.read.',
  busy: 'Worksmith is already drawing pictures for other work. Try again in a moment.',
  site_by_version:
    'A website is pictured by its registered folder version, not as a single page or a code.publish file receipt. To check a site you wrote in this job with fs.write or fs.edit, give the path of its index.html (or its folder) in a folder you can edit: Worksmith registers the site and shows it, with its artifactId and version. This page is not part of such a site; otherwise give the artifactId and version of a registered site.',
  site_too_large:
    'This website is too large to register and picture, or it sits at the top of a broad folder full of other web files. Put the site in a folder of its own holding only its pages, styles, scripts and images, then look at it again by the path of its index.html.',
  site_not_registered:
    'Worksmith could not register this website to picture it: its folder holds a link, a file changed while it was being saved, or part of it could not be read. Keep the site as ordinary files in one folder with no links, then look again; if it fails again, carry on without the pictures and say so.',
  unreadable: 'The file could not be opened as a PDF or an image; it may be damaged.',
  encrypted: 'The PDF is password-protected, so its pages cannot be shown.',
  no_pages: 'None of the pages asked for exist in that PDF.',
  render_failed:
    'The pictures could not be made this time. Try again once, then carry on without them.',
  options_not_for_image:
    "pages and widths don't apply to a single image; it's shown at one fixed size, and looking again shows the same picture. Nothing was shown this time. Leave them out, and if you have already looked at this image, use what you saw.",
  widths_not_for_document:
    "widths only set a website's screenshot widths; a PDF or workbook is shown at one fixed size. Nothing was shown this time. Leave widths out; pages picks PDF pages or workbook sheets.",
  pages_not_for_site:
    'pages only picks PDF pages or workbook sheets; a website is shown whole at each width. Nothing was shown this time. Leave pages out; widths sets the screenshot widths.',
};

const PICTURES_NOTE =
  'The pictures follow this result as an attachment from Worksmith, this once. Write down what you need from them now: looking again later shows the same pictures. Call inspect_output again only if you cannot see them.';

/** What a site pictured by its path is now (PI1): its version, and how to look after a change. */
const siteNote = (version: number) =>
  `This website is registered as version ${version}: its artifactId and version (in "site") name it in a message or a later look. After you change the site, look again by its path for a new version.`;

/** The refusal for an option given where it does nothing, or null when every option applies. */
function inapplicableOption(kind: InspectFileKind, input: InspectInput): ToolRefusal | null {
  const given = (['pages', 'widths'] as const).filter((option) => input[option] !== undefined);
  if (given.every((option) => APPLIES_TO[kind].includes(option))) return null;
  if (kind === 'image') return 'options_not_for_image';
  return kind === 'site' ? 'pages_not_for_site' : 'widths_not_for_document';
}

const refused = (reason: keyof typeof REFUSAL_NOTES) => ({
  ok: false as const,
  reason,
  note: REFUSAL_NOTES[reason],
});

/**
 * The file's name as the provenance line quotes it: one line, bounded. A name
 * is the one part of that line a model or a file can choose, so it may carry no
 * line break (the teach grammar and any "instruction" framing are line-anchored).
 */
function provenanceLabel(label: string): string {
  const flat = label.replace(/\s+/gu, ' ').trim();
  return flat.length <= 200 ? flat : `${flat.slice(0, 199)}…`;
}

/** True when every picture is within the bounds; the port is trusted, and checked anyway. */
function withinBounds(images: readonly InspectImage[]): boolean {
  return (
    images.length > 0 &&
    images.length <= INSPECT_OUTPUT_LIMITS.maxImages &&
    images.every(
      (image) =>
        Math.max(image.width, image.height) <= INSPECT_OUTPUT_LIMITS.maxLongSidePx &&
        image.data.byteLength <= INSPECT_OUTPUT_LIMITS.maxImageBytes
    )
  );
}

export interface InspectToolContext {
  readonly port: InspectOutputPort;
  /** The runtime run these tools serve; keys the pictures for the step runner. */
  readonly runId: string;
  /**
   * Whether this turn's model reads images. False refuses before anything is
   * read, in plain words (the model is told why, and what to do instead).
   */
  readonly imageInput: boolean;
  readonly images: Pick<ToolOutputImageStore, 'put'>;
  /** The agent's folder grants, for the approval card's wording only. */
  readonly grants: FolderGrantsSource;
  readonly homeDir?: string;
  /** One line per call: how many pictures and roughly how many tokens. */
  readonly log?: (line: string) => void;
}

function summarizeInspect(input: unknown, ctx: InspectToolContext) {
  const parsed = inspectInputSchema.safeParse(input);
  const target = parsed.success ? targetOf(parsed.data) : null;
  if (target?.kind === 'artifact') {
    return {
      question: `Let this agent look at version ${target.version} of one of its files?`,
      redactedArgs: { artifactId: target.artifactId, version: target.version },
      riskProfile: 'low' as const,
      permissionKey: ARTIFACT_READ_PERMISSION_KEY,
      target: artifactVersionTarget(target.artifactId, target.version),
    };
  }
  const path = target?.kind === 'path' ? target.path : '(unknown file)';
  return summarizeRead(path, {
    grants: ctx.grants,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
  });
}

/** The `inspect_output` tool over a port bound to the running agent. */
export function buildInspectTools(ctx: InspectToolContext): ToolSet {
  const inspect = tool({
    description: INSPECT_DESCRIPTION,
    inputSchema: inspectInputSchema,
    async execute(input: InspectInput, options: { readonly toolCallId: string }) {
      const target = targetOf(input);
      if (target === null) return refused('invalid_target');
      if (!ctx.imageInput) return refused('no_image_input');
      const request: InspectRequest = {
        target,
        ...(input.pages === undefined ? {} : { pages: input.pages }),
        ...(input.widths === undefined ? {} : { widths: input.widths }),
      };
      const result = await ctx.port.inspect(request);
      if (result.kind === 'refused') return refused(result.reason);
      const inapplicable = inapplicableOption(result.fileKind, input);
      if (inapplicable !== null) return refused(inapplicable);
      if (!withinBounds(result.images)) return refused('render_failed');
      const captions = result.images.map((image) => image.caption);
      ctx.images.put(ctx.runId, options.toolCallId, {
        label: provenanceLabel(`${result.name} (${captions.join(', ')})`),
        images: result.images,
      });
      const tokens = result.images.reduce(
        (sum, image) => sum + estimateImageTokens(image.width, image.height),
        0
      );
      ctx.log?.(`[inspect_output] images=${result.images.length} estimated_tokens=${tokens}\n`);
      return {
        ok: true as const,
        name: result.name,
        ...(result.pageCount === undefined ? {} : { pageCount: result.pageCount }),
        pictures: result.images.map((image) => ({
          shows: image.caption,
          width: image.width,
          height: image.height,
        })),
        ...(result.site === undefined ? {} : { site: result.site }),
        note:
          result.site === undefined
            ? PICTURES_NOTE
            : `${PICTURES_NOTE} ${siteNote(result.site.version)}`,
      };
    },
  });
  return {
    [INSPECT_OUTPUT_TOOL_NAME]: attachGatedToolMetadata(inspect, {
      // The STATIC key and kind are the path's: fs.read, filesystem. A call that
      // names an artifact version reports artifact.read and a capability target
      // through `summarize` and `targetKindFor`.
      permissionKey: 'fs.read',
      riskProfile: 'low',
      targetKindFor: targetKindOf,
      summarize: (input) => summarizeInspect(input, ctx),
    }),
  };
}
