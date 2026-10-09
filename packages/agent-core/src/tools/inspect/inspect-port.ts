// The narrow boundary `inspect_output` depends on (L5-6). Types only, like the
// other tool ports: agent-core stays free of node:fs, SQLite and Electron.
//
// WHAT THE PORT PROMISES. It is bound by trusted composition to ONE running
// agent. A path target is resolved and read exactly as `fs.read` reads it (the
// agent's live folder grants, no links); an artifact target is read from C2's
// retained snapshot of that exact version under the agent's own principal
// (producer or granted, checked on the read). It then turns the bytes into
// pictures through the trusted renderers, within INSPECT_OUTPUT_LIMITS.
//
// A path to a page (or the folder) of a site THIS RUN wrote is the one path that
// is pictured by version (PI1): the port registers that site's current folder
// snapshot as the run's own output, then reads that version as above.

/** What the model asked to look at. Exactly one kind per call. */
export type InspectTarget =
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'artifact'; readonly artifactId: string; readonly version: number };

export interface InspectRequest {
  readonly target: InspectTarget;
  /** PDF pages or workbook sheets, numbered from 1. Absent: the first ones, up to the bound. */
  readonly pages?: readonly number[];
  /** Site screenshot widths in CSS pixels. Absent: 1440 and 390. */
  readonly widths?: readonly number[];
}

/** One picture for the model. Always within INSPECT_OUTPUT_LIMITS. */
export interface InspectImage {
  readonly mediaType: 'image/png' | 'image/jpeg';
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** What the picture shows, in words: "page 2", "the image". */
  readonly caption: string;
}

/** Why nothing could be shown. Each maps to one plain next step for the model. */
export type InspectRefusal =
  | 'out_of_grant'
  | 'not_found'
  | 'not_granted'
  | 'unavailable'
  | 'too_large'
  | 'unsupported_kind'
  /** Main is already drawing its bound of pictures for this app session. */
  | 'busy'
  /**
   * A web page that is not part of a site this run wrote (or a FILE version of
   * one): a site is pictured by its registered folder version.
   */
  | 'site_by_version'
  /** The run's own site is over the registration limits (PI1). */
  | 'site_too_large'
  /** The run's own site could not be registered: a link, a change mid-capture (PI1). */
  | 'site_not_registered'
  | 'unreadable'
  | 'encrypted'
  | 'no_pages'
  | 'render_failed';

/**
 * What kind of file was pictured. It decides which options apply: `pages` to a
 * PDF or a workbook, `widths` to a site, and neither to a single image
 * (INSPECT-IMG-1).
 */
export type InspectFileKind = 'image' | 'pdf' | 'workbook' | 'site';

export type InspectResult =
  | {
      readonly kind: 'images';
      /** The file's name, for the result text; never a full path. */
      readonly name: string;
      readonly fileKind: InspectFileKind;
      readonly images: readonly InspectImage[];
      /** Pages in a PDF, so the model can ask for the rest. */
      readonly pageCount?: number;
      /**
       * A site pictured by its path (PI1): the folder version this look
       * registered (or found unchanged), so the model can name it again.
       */
      readonly site?: { readonly artifactId: string; readonly version: number };
    }
  | { readonly kind: 'refused'; readonly reason: InspectRefusal };

/** Bound to the running agent by composition; the tool never names a reader. */
export interface InspectOutputPort {
  inspect(request: InspectRequest): Promise<InspectResult>;
}
