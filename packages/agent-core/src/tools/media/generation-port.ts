// The seam the media tools execute through. agent-core defines the tools and
// their gating; the desktop composition implements this port over its media
// stack (dispatch, credential leases, artifact landing) — the same split the
// capability facade draws with `CapabilityExecutorPort`, and for the same
// reason: the tool layer must not know which vendor answered.

/**
 * A refusal is a NORMAL outcome of a port that succeeded at deciding — nothing
 * broke, and the note rides back as an ordinary result field the model can act
 * on (the `message_agent` convention, not the safe-tool-error catalog).
 *
 * - `modality_unavailable`: nothing serves this modality for this agent —
 *   honest absence (D-55), never a silent fallback.
 * - `vendor_refused`: the provider answered and said no (content policy).
 * - `generation_failed`: the exchange itself failed (network, auth, timeout).
 */
export type MediaGenerationRefusal =
  | 'modality_unavailable'
  | 'vendor_refused'
  | 'generation_failed';

export interface MediaGenerationArtifact {
  /** Absolute path of the landed file; the artifact ledger already knows it. */
  readonly path: string;
  readonly mimeType?: string;
}

export type MediaGenerationOutcome =
  | {
      readonly ok: true;
      readonly artifacts: readonly MediaGenerationArtifact[];
      /** Verified speech-to-text output; present only for transcription. */
      readonly text?: string;
    }
  | {
      readonly ok: false;
      readonly refusal: MediaGenerationRefusal;
      readonly detail?: string;
      readonly retryable?: boolean;
    };

export interface MusicGenerationInput {
  readonly prompt: string;
  readonly lyrics?: string;
  readonly instrumental?: boolean;
}
export interface MediaExecutionContext {
  readonly toolCallId: string;
  readonly abortSignal?: AbortSignal;
}

export interface MediaGenerationPort {
  /** False suppresses an unsupported music capability from the bot's tools. */
  readonly musicAvailable?: boolean;
  readonly musicUnavailableReason?: string;
  transcribeAudio?(
    input: { readonly path: string },
    context: MediaExecutionContext
  ): Promise<MediaGenerationOutcome>;
  generateVideo?(
    input: {
      readonly prompt: string;
      readonly seconds?: number;
      readonly resolution?: string;
      readonly aspectRatio?: string;
    },
    context?: MediaExecutionContext
  ): Promise<MediaGenerationOutcome>;
  /** Missing sources return a normal, non-retryable capability refusal. */
  generateMusic?(
    input: MusicGenerationInput,
    context: MediaExecutionContext
  ): Promise<MediaGenerationOutcome>;
  generateImage(
    input: { readonly prompt: string },
    context?: MediaExecutionContext
  ): Promise<MediaGenerationOutcome>;
  speakText(
    input: {
      readonly text: string;
      readonly voice?: string;
    },
    context?: MediaExecutionContext
  ): Promise<MediaGenerationOutcome>;
}
