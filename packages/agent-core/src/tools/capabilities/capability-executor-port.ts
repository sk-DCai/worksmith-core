// The narrow transport boundary `execute_capability` depends on. agent-core
// stays free of every network and process module for the same reason it stays
// node:fs-free: this file is TYPES ONLY, and a composition injects the concrete
// client.
//
// The split is where the safety properties live, exactly as it is for
// `shell.run`. The PORT knows how to talk to one connected app and bound the
// answer; it makes no decision about WHICH capability or WHETHER the arguments
// are legal. The TOOL owns the catalog, the argument validation and the
// permission surface, and hands the port a fully-decided request. Neither half
// can widen the other: the port cannot invent a capability, and the tool cannot
// open a connection.
//
// The desktop Composio executor implements it; files cross it only through
// the run's `CapabilityFileAccess`, which the host binds per run.

import type { SafeToolError } from '@worksmith/protocol';
import type { Result } from '../../shared/result.js';

/** A fully-decided capability call. Nothing here is validated again downstream. */
export interface CapabilityExecutionRequest {
  readonly sourceId: string;
  readonly capabilityId: string;
  /** Already checked against the capability's DECLARED argument shape. */
  readonly arguments: Readonly<Record<string, unknown>>;
  /** Wall-clock bound on the whole exchange. */
  readonly timeoutMs: number;
  /** Characters KEPT of the answer; the total produced is still counted. */
  readonly maxTextChars: number;
  /** The model's call id: the publication of a returned file is keyed by it (C1). */
  readonly toolCallId?: string;
  /** Arguments declared `file`: their values are PATHS the host reads through the grants. */
  readonly fileArguments?: readonly string[];
  /** Where the model asked a file the app returns to be saved (inside its writable grants). */
  readonly saveTo?: string;
  /**
   * The run's file access, bound by the host's per-run composition and NEVER by
   * the tool. Absent, a call that carries or returns a file is refused.
   */
  readonly files?: CapabilityFileAccess;
  /** Trusted live permission check supplied by the executing lifecycle, never model input. */
  readonly authorizeDispatch?: () => void;
}

/** A file read for sending, or why it could not be. */
export type CapabilityFileRead =
  | {
      readonly ok: true;
      readonly name: string;
      readonly mimeType: string;
      readonly bytes: Uint8Array;
    }
  | { readonly ok: false; readonly reason: 'out_of_grant' | 'too_large' | 'unreadable' };

/** A returned file saved (and registered) at the model's target, or why not. */
export type CapabilityFileSave =
  | { readonly ok: true; readonly path: string; readonly version: number }
  | {
      readonly ok: false;
      readonly reason: 'out_of_grant' | 'target_conflict' | 'too_large' | 'not_saved';
    };

/**
 * The run's file bridge (L8-6a). Reads go through the run's READABLE folder
 * grants; saves go to a target inside its WRITABLE grants and are registered as
 * outputs, so no app bytes ever land at a path the grants do not cover.
 */
export interface CapabilityFileAccess {
  read(path: string): Promise<CapabilityFileRead>;
  /**
   * Remove a staged download once it has served its purpose. Only a regular
   * file inside the host's private download folder is removed; anything else is
   * refused (false) and reported, never deleted.
   */
  discard(path: string): Promise<boolean>;
  /**
   * Publish a file the host downloaded into its PRIVATE scratch to `target`.
   * `provenance` names where the bytes came from; it is evidence, never a path.
   */
  save(input: {
    readonly sourcePath: string;
    readonly target: string;
    readonly toolCallId: string;
    readonly provenance: {
      readonly app: string;
      readonly capability: string;
      readonly remoteId: string;
    };
  }): Promise<CapabilityFileSave>;
}

/**
 * What a connected app answered.
 *
 * `text` and not `data`, `body`, `contents` or `raw`: those four are blanked to
 * `[REDACTED]` by the PUBLIC sanitizer pass inside a replay payload, so a field
 * named for the obvious thing would survive every durable-pass test and still
 * render blank in the transcript the user reads. A capability result is the
 * likeliest payload in this product to have been named one of them.
 *
 * STRUCTURED CONTENT IS DEFERRED for the same reason and is not a shape gap: a
 * connected app is free to name a key inside its own JSON `data`, and passing
 * that through untouched would reintroduce the trap one level down where no
 * field name of ours can prevent it. Until the sanitizer can be told "this
 * subtree is a tool payload", an app's structured answer is serialized into
 * `text` by the implementing adapter.
 */
export interface CapabilityExecutionOutcome {
  readonly text: string;
  /** Characters PRODUCED, which is what lets the caller disclose what it cut. */
  readonly textChars: number;
  readonly textTruncated: boolean;
  /**
   * The app RECEIVED the step and reported that it failed. An outcome, not an
   * error: the exchange worked and the app said no, and both halves belong to
   * the caller — the reason is almost always in `text`.
   */
  readonly refused: boolean;
  /**
   * The durable connection row that SERVED this call, when the implementing
   * adapter models accounts (L6 F8). EVIDENCE, never payload: no model-facing
   * result carries it, and the caller stamps it on the footprint so an act is
   * attributed to the account that performed it. One toolkit can hold two
   * accounts, and resolving the row afterwards by toolkit alone names whichever
   * matched first — a receipt that says the wrong mailbox.
   *
   * Absent (and `''`) mean no row served this: a vendor meta call, an adapter
   * with no account model, or a call refused before any row was chosen.
   */
  readonly connectionId?: string;
  /** Files the app returned that were saved at the model's target (L8-6a). */
  readonly savedFiles?: readonly { readonly path: string; readonly version: number }[];
}

/**
 * The transport boundary injected into `execute_capability`.
 *
 * Implementations MUST report the four failures apart, because each implies a
 * different next move and the model has no local ground truth to work it out
 * from: `capability_source_unreachable` when the app could not be talked to at
 * all, and `capability_failed` (via `refused`) when it answered and declined.
 * The remaining two — an unknown capability and invalid arguments — are decided
 * before the port is ever called, so a request reaching here is one the catalog
 * already vouched for.
 */
export interface CapabilityExecutorPort {
  execute(
    request: CapabilityExecutionRequest
  ): Promise<Result<CapabilityExecutionOutcome, SafeToolError>>;
}
