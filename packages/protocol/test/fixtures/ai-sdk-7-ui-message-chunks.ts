import type { UIMessageChunk } from 'ai';
import { type AI_SDK_7_UI_MESSAGE_CHUNK_TYPES, SAFE_CHUNK_ERROR_TEXT } from '../../src/index.js';

/** One reviewed fixture for every member of ai@7.0.18 UIMessageChunk. */
export const aiSdk7UIMessageChunkConformanceFixtures = [
  { type: 'text-start', id: 'text-1', providerMetadata: { provider: { trace: 'safe' } } },
  { type: 'text-delta', id: 'text-1', delta: '' },
  { type: 'text-end', id: 'text-1' },
  { type: 'error', errorText: SAFE_CHUNK_ERROR_TEXT.model },
  { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'read_file' },
  { type: 'tool-input-delta', toolCallId: 'call-1', inputTextDelta: '' },
  {
    type: 'tool-input-available',
    toolCallId: 'call-1',
    toolName: 'read_file',
    input: { path: 'notes.md' },
  },
  {
    type: 'tool-input-error',
    toolCallId: 'call-1',
    toolName: 'read_file',
    input: {},
    errorText: SAFE_CHUNK_ERROR_TEXT.toolInput,
  },
  { type: 'tool-approval-request', approvalId: 'approval-1', toolCallId: 'call-1' },
  { type: 'tool-approval-response', approvalId: 'approval-1', approved: true },
  { type: 'tool-output-available', toolCallId: 'call-1', output: { ok: true } },
  {
    type: 'tool-output-error',
    toolCallId: 'call-1',
    errorText: SAFE_CHUNK_ERROR_TEXT.toolOutput,
  },
  { type: 'tool-output-denied', toolCallId: 'call-1' },
  { type: 'reasoning-start', id: 'reasoning-1' },
  { type: 'reasoning-delta', id: 'reasoning-1', delta: '' },
  { type: 'reasoning-end', id: 'reasoning-1' },
  { type: 'custom', kind: 'worksmith.progress' },
  { type: 'source-url', sourceId: 'source-1', url: 'https://example.com/source' },
  {
    type: 'source-document',
    sourceId: 'source-2',
    mediaType: 'application/pdf',
    title: 'Reference',
    filename: 'reference.pdf',
  },
  {
    type: 'file',
    url: 'worksmith-artifact://run-1/report.pdf',
    mediaType: 'application/pdf',
  },
  {
    type: 'reasoning-file',
    url: 'data:text/plain;base64,b2s=',
    mediaType: 'text/plain',
  },
  { type: 'data-progress', id: 'progress-1', data: { percent: 50 }, transient: true },
  { type: 'start-step' },
  { type: 'finish-step' },
  { type: 'start', messageId: 'message-1', messageMetadata: { source: 'live' } },
  { type: 'finish', finishReason: 'stop', messageMetadata: { complete: true } },
  { type: 'abort', reason: SAFE_CHUNK_ERROR_TEXT.abort },
  { type: 'message-metadata', messageMetadata: { phase: 'working' } },
] as const satisfies readonly UIMessageChunk[];

/*
 * Drift guard. The authority for this fixture and for the hand-written mirror in
 * src/runtime/ui-message-chunk.ts is the *installed* AI SDK, never this file:
 * without the four assertions below, mirror, fixture and the runtime test move
 * together and a vendor change lands silently on the W1 stream boundary.
 *
 * `import type` keeps this compile-time only — the SDK (and its Zod 4 runtime)
 * never loads in the protocol package's tests.
 */

/** The vendor's one templated family (`data-${string}`) is mirrored as a single `data-*` entry. */
type CollapseDataFamily<TChunkType extends string> = TChunkType extends `data-${string}`
  ? 'data-*'
  : TChunkType;

type VendorChunkType = CollapseDataFamily<UIMessageChunk['type']>;
type MirrorChunkType = (typeof AI_SDK_7_UI_MESSAGE_CHUNK_TYPES)[number];
type FixtureChunkType = CollapseDataFamily<
  (typeof aiSdk7UIMessageChunkConformanceFixtures)[number]['type']
>;

/** Any drift instantiates this with the offending member, which typecheck names in the error. */
type NoDrift<TDrift extends never> = TDrift;

/** The AI SDK gained a chunk type: mirror it in `uiMessageChunkSchema` and list it. */
export type VendorChunkTypesMissingFromMirror = NoDrift<Exclude<VendorChunkType, MirrorChunkType>>;
/** The mirror lists a chunk type the installed AI SDK no longer has: drop or rename it. */
export type MirrorChunkTypesMissingFromVendor = NoDrift<Exclude<MirrorChunkType, VendorChunkType>>;
/** A vendor chunk type has no conformance fixture above: add one. */
export type VendorChunkTypesMissingFromFixture = NoDrift<
  Exclude<VendorChunkType, FixtureChunkType>
>;
/** A fixture claims a chunk type the installed AI SDK no longer has: drop or rename it. */
export type FixtureChunkTypesMissingFromVendor = NoDrift<
  Exclude<FixtureChunkType, VendorChunkType>
>;

/*
 * Not covered here: per-chunk *field* drift (a field the SDK adds to an existing
 * chunk, which the mirror's `.strict()` objects would reject at runtime). It needs
 * `keyof` over the mirror's own inferred members, and `z.infer<typeof
 * uiMessageChunkSchema>` is `any` today — `withSerializedByteCap` in
 * src/runtime/limits.ts returns without a return-type annotation, so the concrete
 * union is erased to its `z.ZodTypeAny` constraint. Annotate that helper and the
 * key-level assertion becomes expressible; asserting it against `any` would pass
 * vacuously, which is the failure mode this file exists to remove.
 */
