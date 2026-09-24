import type {
  FolderVersionMetadata,
  OutputRegistrationReceipt,
  RegisteredOutputVersion,
} from '@worksmith/protocol';
import type { JobAttemptId, JobId, OperationIntentId } from '../jobs/index.js';

export type { OutputRegistrationReceipt, RegisteredOutputVersion } from '@worksmith/protocol';
export * from './folder-manifest.js';

/** C1 supplies these already-admitted, already-claimed execution facts. */
export interface AdmittedOutputExecution {
  readonly jobId: JobId;
  readonly intentId: OperationIntentId;
  readonly jobAttemptId: JobAttemptId;
  readonly expectedFence: number;
  readonly leaseOwner: string;
}

export type OutputReadResult =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly mimeType: string | null }
  | ({ readonly kind: 'folder'; readonly root: string } & FolderVersionMetadata)
  | {
      readonly kind: 'unavailable';
      readonly reason:
        | 'not-authorized'
        | 'not-found'
        | 'snapshot-size-limit'
        | 'legacy-bytes-unavailable'
        | 'history-integrity-unconfirmed';
    };

/**
 * Trusted host port, bound to an authenticated principal by its adapter.
 * The immutable C1 input contains publication options and a writer-completion
 * reference; model-supplied paths/flags cannot mint completion or read authority.
 * C2 consumes the existing intent. It never admits or seals a plan/checkpoint.
 */
export interface OutputRegistrationPort {
  registerCompletedOutput(execution: AdmittedOutputExecution): Promise<OutputRegistrationReceipt>;
  reconcileOutput(input: {
    readonly jobId: JobId;
    readonly intentId: OperationIntentId;
    readonly expectedFence: number;
  }): Promise<
    | { readonly kind: 'applied'; readonly receipt: OutputRegistrationReceipt }
    | { readonly kind: 'not-applied' }
    | { readonly kind: 'uncertain' }
  >;
  readVersion(version: RegisteredOutputVersion): Promise<OutputReadResult>;
  /** Exact manifest membership and a live version grant are checked on each call. */
  readFolderMember(input: {
    readonly version: RegisteredOutputVersion;
    readonly path: string;
  }): Promise<OutputReadResult>;
  /** Owning composition clears its bounded manifest cache when the port is discarded. */
  dispose(): void;
  /** Producer or trusted person only; recipients cannot forward their grants. */
  grantRead(input: {
    readonly version: RegisteredOutputVersion;
    readonly recipientAgentId: string;
  }): Promise<void>;
  revokeRead(input: {
    readonly version: RegisteredOutputVersion;
    readonly recipientAgentId: string;
  }): Promise<void>;
}
