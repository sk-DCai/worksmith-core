// The narrow boundary `read_handover` depends on (L5-5). Types only, like
// `messenger-port.ts`: agent-core stays free of SQLite and of C2's registry.
//
// WHAT THE PORT PROMISES. It reads ONE exact registered version (artifact,
// version and the content hash that version was registered with) under the
// RUNNING agent's own principal, bound by trusted composition and never by tool
// input. It checks the grant on every call, so a revoked grant stops the very
// next read, and it never goes through the file tools or a working path: the
// bytes come from the registry's retained snapshot of that version, not from
// wherever the sender's file lives now.

/** A version handed over to this agent, as the message named it. */
export interface HandoverReadRequest {
  readonly artifactId: string;
  readonly version: number;
  /** One file inside a folder version (C4), by its path within the folder. */
  readonly member?: string;
}

/** Why a handed-over version could not be read. Each is a different next move. */
export type HandoverReadRefusal =
  /** No grant to this agent for that exact version (never granted, or revoked). */
  | 'not_granted'
  /** No such registered version. */
  | 'not_found'
  /** The registry no longer holds that version's bytes. */
  | 'unavailable'
  /** A folder version (C4), whole or one member: folder versions are not readable yet. */
  | 'folder_member_unsupported';

export type HandoverReadResult =
  | {
      readonly kind: 'text';
      readonly name: string;
      readonly mimeType: string | null;
      readonly text: string;
      /** True when the text was cut to the tool's bound; the rest is not shown. */
      readonly truncated: boolean;
    }
  | {
      /** Bytes this product cannot turn into text (an image, an archive). */
      readonly kind: 'binary';
      readonly name: string;
      readonly mimeType: string | null;
      readonly sizeBytes: number;
    }
  | { readonly kind: 'refused'; readonly reason: HandoverReadRefusal };

/** Bound to the running agent by composition; the tool never names a reader. */
export interface HandoverReadPort {
  read(request: HandoverReadRequest): Promise<HandoverReadResult>;
}
