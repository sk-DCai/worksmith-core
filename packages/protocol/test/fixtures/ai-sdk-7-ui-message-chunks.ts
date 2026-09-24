import type { UIMessageChunk } from 'ai';
import {
  type AI_SDK_7_UI_MESSAGE_CHUNK_TYPES,
  type JSONValue,
  type UIMessageChunk as MirrorUIMessageChunk,
  type ProviderMetadataMirror,
  SAFE_CHUNK_ERROR_TEXT,
} from '../../src/index.js';

/**
 * Core streamText's supported wire union. reset-step is WorkflowAgent rollback;
 * ai 7.0.113 core has no producer, including default/explicit stream retry paths.
 * See reports/W0-3-protocol-audit.md for the exact installed-source audit.
 */
type CoreStreamChunk = Exclude<
  UIMessageChunk<JSONValue, Record<string, JSONValue>>,
  { type: 'reset-step' }
>;

/** One reviewed fixture for every supported member of ai@7.0.113 UIMessageChunk. */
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
  {
    type: 'tool-approval-request',
    approvalId: 'approval-1',
    toolCallId: 'call-1',
    approvalDescriptor: { action: 'read', paths: ['notes.md'] },
    inputSchemaInput: { path: 'notes.md' },
    reason: 'Read the selected note',
  },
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

type VendorChunkType = CollapseDataFamily<CoreStreamChunk['type']>;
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
 * Per-chunk FIELD drift. The four assertions above compare the SET of chunk
 * types; these compare the FIELDS within each type, which is the drift that
 * actually breaks the stream at runtime: the mirror's members are `.strict()`,
 * so a field the SDK adds to an existing chunk is not ignored — the whole chunk
 * is REJECTED, and the run's stream fails on a vendor bump that changed nothing
 * we use.
 *
 * This was previously unexpressible. `z.infer<typeof uiMessageChunkSchema>` was
 * `any`, because `withSerializedByteCap` returned unannotated and Zod resolved
 * `.refine()`'s output against its `z.ZodTypeAny` constraint. Asserting `keyof`
 * against `any` passes vacuously, which is the exact failure mode this file
 * exists to remove; the helper now carries a return type, so the mirror's real
 * union is visible here.
 */

/**
 * Every chunk `type` the installed SDK declares, `data-*` left as the template
 * the vendor actually uses so it pairs with the mirror's own `data-*` member.
 *
 * The comparison is driven by a MAPPED type rather than a distributive
 * conditional over the members. That is not style: inside a conditional,
 * `Extract<Chunk, { type: TMember['type'] }>` keeps the filter deferred, never
 * narrows, and `keyof` of the whole union collapses to `'type'` — which makes
 * every chunk look like it dropped all its fields. A mapped type binds `TType`
 * concretely per key, so both sides resolve to the one member being compared.
 */
type VendorChunkTypeExact = CoreStreamChunk['type'];

type VendorFieldsByChunk = {
  [TType in VendorChunkTypeExact]: Exclude<
    keyof Extract<CoreStreamChunk, { readonly type: TType }>,
    keyof Extract<MirrorUIMessageChunk, { readonly type: TType }>
  >;
};

type MirrorFieldsByChunk = {
  [TType in VendorChunkTypeExact]: Exclude<
    keyof Extract<MirrorUIMessageChunk, { readonly type: TType }>,
    keyof Extract<CoreStreamChunk, { readonly type: TType }>
  >;
};

/** Names the chunk alongside its offending keys, so the error says WHAT drifted. */
type DriftReport<TByChunk> = {
  [TType in keyof TByChunk]: [TByChunk[TType]] extends [never]
    ? never
    : { readonly chunk: TType; readonly fields: TByChunk[TType] };
}[keyof TByChunk];

/**
 * The SDK added a field to a chunk we already mirror. The mirror's members are
 * `.strict()`, so this is not a missing nicety — the chunk is REJECTED and the
 * run's stream breaks. Add the field to `uiMessageChunkSchema`.
 */
export type VendorChunkFieldsMissingFromMirror = NoDrift<DriftReport<VendorFieldsByChunk>>;
/** The mirror carries a field the installed SDK no longer has: drop or rename it. */
export type MirrorChunkFieldsMissingFromVendor = NoDrift<DriftReport<MirrorFieldsByChunk>>;

/*
 * And the guard on the guard. Every assertion in this file is `keyof`- or
 * `Exclude`-shaped, and all of them pass VACUOUSLY against `any` — which is
 * precisely the state this file was written in. If `UIMessageChunk` ever
 * collapses to `any` again, the drift assertions go quiet rather than failing,
 * so the collapse itself is what must be caught.
 */
type IsAny<T> = 0 extends 1 & T ? true : false;
type NotAny<T extends false> = T;

/** Fails the moment `z.infer` of the mirror degrades back to `any`. */
export type MirrorChunkIsNotAny = NotAny<IsAny<MirrorUIMessageChunk>>;
/** The same guard for the vendor side, so a broken `ai` import cannot hide drift either. */
export type VendorChunkIsNotAny = NotAny<IsAny<UIMessageChunk>>;

/**
 * The named bounded-JSON/safe-error subset of the vendor union we transport.
 * Unknown tool payloads must be JSON; provider/tool metadata forbids undefined
 * object values; error and abort prose is replaced with the public safe literal.
 * Optionality and every other field come directly from the vendor member. Runtime
 * byte/depth/URL bounds are refinements TypeScript cannot express, and are tested
 * by w1-runtime-contract.test.ts. This is NOT full-SDK mutual assignability.
 */
type PublicErrorText<T extends CoreStreamChunk> = T['type'] extends 'error'
  ? typeof SAFE_CHUNK_ERROR_TEXT.model
  : T['type'] extends 'tool-input-error'
    ? typeof SAFE_CHUNK_ERROR_TEXT.toolInput
    : typeof SAFE_CHUNK_ERROR_TEXT.toolOutput;

type BoundedChunk<T extends CoreStreamChunk> = T extends CoreStreamChunk
  ? {
      [K in keyof T]: K extends 'input' | 'output' | 'approvalDescriptor' | 'inputSchemaInput'
        ? JSONValue
        : K extends 'providerMetadata'
          ? ProviderMetadataMirror
          : K extends 'toolMetadata'
            ? { readonly [key: string]: JSONValue }
            : K extends 'errorText'
              ? PublicErrorText<T>
              : K extends 'reason'
                ? T['type'] extends 'abort'
                  ? typeof SAFE_CHUNK_ERROR_TEXT.abort
                  : T[K]
                : T[K];
    }
  : never;

type SupportedBoundedJsonSafeErrorSDKChunk = BoundedChunk<CoreStreamChunk>;
type Assert<T extends true> = T;

/** Both directions are required: neither widening nor narrowing may hide drift. */
export type MirrorAssignableToSupportedSDK = Assert<
  [MirrorUIMessageChunk] extends [SupportedBoundedJsonSafeErrorSDKChunk] ? true : false
>;
export type SupportedSDKAssignableToMirror = Assert<
  [SupportedBoundedJsonSafeErrorSDKChunk] extends [MirrorUIMessageChunk] ? true : false
>;
/** The normalized subset must still be legal SDK data, never an invented shape. */
export type SupportedSubsetAssignableToFullSDK = Assert<
  [SupportedBoundedJsonSafeErrorSDKChunk] extends [UIMessageChunk] ? true : false
>;
export type SupportedSubsetIsNotAny = NotAny<IsAny<SupportedBoundedJsonSafeErrorSDKChunk>>;
