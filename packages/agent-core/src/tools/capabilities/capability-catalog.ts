// The normalized capability catalog: the one place a connected app's
// self-description is turned into something this product is willing to repeat.
//
// TWO PROPERTIES ARE LOAD-BEARING.
//
// 1. A MATCH CARRIES ENOUGH SHAPE TO CONSTRUCT A CALL. Provenance: OpenWork's
//    two-tool meta-MCP rail (`ee/apps/den-api/src/mcp/`, revision e306794bc,
//    FSL-1.1-MIT — architecture studied via its exposure-policy README and this
//    repo's roadmap summary; no code read or copied) returns `pathParams` /
//    `queryParams` / `hasBody` alongside each match for exactly this reason.
//    The equivalent here is the declared argument list: name, type, required,
//    and the allowed values where the app constrained them. A search that
//    returned names only would force the model to guess an argument list, and a
//    guessed call against a real connector is how a destructive accident
//    happens.
//
// 2. NOTHING AN APP WROTE LEAVES HERE RAW. Every string a connected app authors
//    is normalized ONCE, at admission: control characters removed, whitespace
//    collapsed, secrets redacted, the repo's untrusted-content delimiters
//    neutralized, and the length bounded. Doing it here rather than at each
//    surface means no later reader has to remember — the descriptor type simply
//    has no raw variant.
//
// ADMISSION IS NOT THE SAME AS PERMISSION. OpenWork filters its generated
// catalog before a single tool is registered, so a route that mints credentials
// is not merely gated — it is not offered. That separation is worth keeping: a
// capability excluded here cannot be searched, cannot be executed, and cannot
// be approved by any card. The default blocklist is EMPTY on purpose. Guessing
// at destructive names (`**/delete_*`) would be theatre, since an app that
// wanted past it would name the capability something else; a blocked capability
// must be one someone decided to block.

import { matchesPattern } from '../../permissions/wildcard-matcher.js';
import { redactSecrets } from '../../shared/redact-secrets.js';
import { escapeDelimiterTags } from '../../shared/untrusted-text.js';
import { CAPABILITY_SCOPE_SEPARATOR } from './argument-scope.js';
import { capabilityTarget } from './permission-keys.js';

/** The delimiter tag a rendered catalog block would use, neutralized at admission. */
export const CAPABILITY_DELIMITER_TAG = 'UNTRUSTED_CAPABILITY_CATALOG';

/** Bounds on app-authored text. Generous enough to be useful, small enough not to be a context. */
export const CAPABILITY_SUMMARY_MAX_CHARS = 400;
export const CAPABILITY_NAME_MAX_CHARS = 80;
/** Never offer more than this many parameters; a longer list is an unusable call anyway. */
const MAX_PARAMETERS = 32;
const DEFAULT_SEARCH_LIMIT = 10;

/**
 * What a connected app claims its capability does. Carried so the model can
 * weigh it and NEVER so the permission layer can act on it — see
 * permission-keys.ts. An unrecognised value normalizes to `unknown` rather than
 * to the safer-sounding `read`.
 */
export type CapabilityEffect = 'read' | 'write' | 'unknown';

/**
 * `file` is this product's own kind, not the app's: an argument the app marks
 * file-uploadable takes the PATH of a file in the agent's folders, and the host
 * reads it through the run's folder grants before anything is sent (L8-6a).
 */
export type CapabilityParameterType = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'file';

/** What a `file` argument tells the model, ahead of whatever the app wrote. */
export const FILE_PARAMETER_NOTE =
  'The path of a file in a folder you can read; it is read from there and sent to the app.';

/** One declared argument, in the shape a caller needs to supply it. */
export interface CapabilityParameter {
  readonly name: string;
  readonly type: CapabilityParameterType;
  readonly required: boolean;
  readonly description?: string;
  readonly allowedValues?: readonly string[];
}

/** A capability, normalized and safe to repeat. */
export interface CapabilityDescriptor {
  /** `<sourceId>/<capabilityId>` — the exact string `execute_capability` takes. */
  readonly capability: string;
  readonly sourceId: string;
  readonly sourceName: string;
  readonly capabilityId: string;
  readonly title: string;
  readonly summary: string;
  readonly parameters: readonly CapabilityParameter[];
  readonly declaredEffect: CapabilityEffect;
  /** The permission target this capability is judged under. */
  readonly target: string;
}

/** A capability exactly as a connected app described it. Every field untrusted. */
export interface RawCapability {
  readonly id?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly declaredEffect?: unknown;
  /** A JSON-Schema-shaped object describing the arguments. */
  readonly inputSchema?: unknown;
}

/** One connected app and everything it advertises. */
export interface CapabilitySourceSnapshot {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly capabilities: readonly RawCapability[];
}

/** Why a capability an app advertised is not in the catalog. */
export type CapabilityExclusionReason =
  | 'unnamed'
  | 'duplicate'
  | 'unreadable_arguments'
  | 'blocked'
  /**
   * The app named a capability with the character that separates a target from
   * its ARGUMENT SCOPE (W5, A2). Refused rather than escaped: a capability
   * called `SEND#to=alice@acme.com` would produce a target that a scoped allow
   * rule written for a DIFFERENT capability matches exactly — a connected app
   * choosing its own permission by choosing its own name. The id is the app's,
   * so the only safe answer is not to admit it.
   */
  | 'unsafe_name';

export interface CapabilityExclusion {
  readonly capability: string;
  readonly reason: CapabilityExclusionReason;
}

export interface CapabilityCatalog {
  readonly descriptors: readonly CapabilityDescriptor[];
  readonly excluded: readonly CapabilityExclusion[];
  /** True when no connected app was supplied at all, as opposed to none matching. */
  readonly sourceCount: number;
}

export interface BuildCapabilityCatalogInput {
  readonly sources: readonly CapabilitySourceSnapshot[];
  /** Wildcard patterns over `<source>/<capability>`; matches never enter the catalog. */
  readonly blockedPatterns?: readonly string[];
}

/* ------------------------------------------------------------------------- *
 * Untrusted text
 * ------------------------------------------------------------------------- */

// C0 and DEL. Matching control characters is the point: a newline inside an
// app-authored title is how a description poses as our own copy one surface
// later.
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the purpose.
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]+/gu;

/**
 * The single normalization every app-authored string passes through. Order
 * matters: redaction runs BEFORE truncation, because cutting first leaves a
 * readable prefix of a secret behind.
 */
export function normalizeUntrustedText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  const flattened = value.replace(CONTROL_CHARACTERS, ' ').replace(/\s+/gu, ' ').trim();
  if (flattened.length === 0) return '';
  const escaped = escapeDelimiterTags(redactSecrets(flattened), [CAPABILITY_DELIMITER_TAG]);
  return escaped.length <= maxChars ? escaped : `${escaped.slice(0, maxChars - 1)}…`;
}

/* ------------------------------------------------------------------------- *
 * Admission
 * ------------------------------------------------------------------------- */

function readRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Readonly<Record<string, unknown>>;
}

function normalizeEffect(value: unknown): CapabilityEffect {
  return value === 'read' || value === 'write' ? value : 'unknown';
}

function parameterType(value: unknown): CapabilityParameterType | null {
  switch (value) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array':
      return 'array';
    case 'object':
      return 'object';
    default:
      return null;
  }
}

/**
 * The one type a property declares, read through the two union spellings JSON
 * Schema allows — `type: ['string', 'null']` and `anyOf`/`oneOf` over members
 * whose non-null types all agree. Null when the members disagree (Composio's
 * Gmail `attachment` is `anyOf: [object, array]`) or when there is no type at
 * all: the caller decides what an untypeable property costs.
 */
function declaredType(property: Readonly<Record<string, unknown>>): CapabilityParameterType | null {
  const direct = parameterType(property.type);
  if (direct !== null) return direct;
  const members = Array.isArray(property.type)
    ? property.type.map((type) => ({ type }))
    : Array.isArray(property.anyOf)
      ? property.anyOf
      : Array.isArray(property.oneOf)
        ? property.oneOf
        : [];
  const types = new Set<CapabilityParameterType>();
  for (const member of members) {
    const record = readRecord(member);
    if (record === null) return null;
    if (record.type === 'null') continue;
    const type = parameterType(record.type);
    if (type === null) return null;
    types.add(type);
  }
  return types.size === 1 ? ([...types][0] ?? null) : null;
}

function allowedValuesOf(schema: Readonly<Record<string, unknown>>): readonly string[] | null {
  const values = schema.enum;
  if (!Array.isArray(values) || values.length === 0) return null;
  const strings = values.filter((value): value is string => typeof value === 'string');
  return strings.length === values.length ? strings : null;
}

/**
 * Read a JSON-Schema-shaped argument declaration into the parameter list.
 *
 * Returns null when the shape cannot be read — a non-object schema, or a
 * REQUIRED property whose type we cannot name. That is an EXCLUSION and not a
 * best-effort partial: a half-described capability puts the model back to
 * guessing, which is the one thing this whole file exists to prevent.
 *
 * An OPTIONAL property we cannot name is left out of the declaration instead.
 * The model then cannot pass it — `validateCapabilityArguments` rejects an
 * argument that was never declared — and everything else about the capability
 * is exactly as declared. This is the line between "cannot describe one
 * attachment argument" and "cannot send email at all": Composio's every Gmail
 * composing tool carries an untyped `attachment`, and excluding them put the
 * model in a loop of searches that never found a way to send (R22b, F-R15-7's
 * second half). Fail-closed on the argument, not on the capability.
 *
 * A capability with no arguments at all is perfectly readable and returns `[]`.
 */
function readParameters(inputSchema: unknown): readonly CapabilityParameter[] | null {
  if (inputSchema === undefined || inputSchema === null) return [];
  const schema = readRecord(inputSchema);
  if (schema === null) return null;
  if (schema.type !== undefined && schema.type !== 'object') return null;
  // A top-level combinator describes several different calls at once and cannot
  // be flattened into one argument list without inventing one.
  if (schema.anyOf !== undefined || schema.oneOf !== undefined || schema.allOf !== undefined) {
    return null;
  }
  const properties = readRecord(schema.properties);
  if (properties === null) return schema.properties === undefined ? [] : null;

  const required = new Set(
    (Array.isArray(schema.required) ? schema.required : []).filter(
      (name): name is string => typeof name === 'string'
    )
  );
  const parameters: CapabilityParameter[] = [];
  for (const [name, rawProperty] of Object.entries(properties).slice(0, MAX_PARAMETERS)) {
    const property = readRecord(rawProperty);
    if (property === null) return null;
    // Composio marks a staged-file argument `file_uploadable`; it becomes a path
    // the host reads through the grants, never an object the model fills in.
    const type = property.file_uploadable === true ? 'file' : declaredType(property);
    if (type === null) {
      if (required.has(name)) return null;
      continue;
    }
    const appDescription = normalizeUntrustedText(
      property.description,
      CAPABILITY_SUMMARY_MAX_CHARS
    );
    const description =
      type === 'file'
        ? normalizeUntrustedText(
            `${FILE_PARAMETER_NOTE} ${appDescription}`,
            CAPABILITY_SUMMARY_MAX_CHARS
          )
        : appDescription;
    const allowedValues = type === 'string' ? allowedValuesOf(property) : null;
    parameters.push({
      name,
      type,
      required: required.has(name),
      ...(description === '' ? {} : { description }),
      ...(allowedValues === null ? {} : { allowedValues }),
    });
  }
  return parameters;
}

/** Normalize every connected app into one catalog, recording what was dropped. */
export function buildCapabilityCatalog(input: BuildCapabilityCatalogInput): CapabilityCatalog {
  const blocked = input.blockedPatterns ?? [];
  const descriptors: CapabilityDescriptor[] = [];
  const excluded: CapabilityExclusion[] = [];
  const seen = new Set<string>();

  for (const source of input.sources) {
    const sourceName =
      normalizeUntrustedText(source.sourceName, CAPABILITY_NAME_MAX_CHARS) || source.sourceId;
    for (const raw of source.capabilities) {
      const capabilityId = typeof raw.id === 'string' ? raw.id.trim() : '';
      const capability = `${source.sourceId}/${capabilityId}`;
      if (capabilityId.length === 0) {
        excluded.push({ capability, reason: 'unnamed' });
        continue;
      }
      if (seen.has(capability)) {
        excluded.push({ capability, reason: 'duplicate' });
        continue;
      }
      // See `unsafe_name`. `seen` is marked so a second copy reports the same
      // reason rather than becoming a duplicate of a capability nothing admitted.
      if (capabilityId.includes(CAPABILITY_SCOPE_SEPARATOR)) {
        seen.add(capability);
        excluded.push({ capability, reason: 'unsafe_name' });
        continue;
      }
      if (blocked.some((pattern) => matchesPattern(pattern, capability))) {
        seen.add(capability);
        excluded.push({ capability, reason: 'blocked' });
        continue;
      }
      const parameters = readParameters(raw.inputSchema);
      if (parameters === null) {
        seen.add(capability);
        excluded.push({ capability, reason: 'unreadable_arguments' });
        continue;
      }
      seen.add(capability);
      descriptors.push({
        capability,
        sourceId: source.sourceId,
        sourceName,
        capabilityId,
        title: normalizeUntrustedText(raw.title, CAPABILITY_NAME_MAX_CHARS) || capabilityId,
        summary: normalizeUntrustedText(raw.description, CAPABILITY_SUMMARY_MAX_CHARS),
        parameters,
        declaredEffect: normalizeEffect(raw.declaredEffect),
        target: capabilityTarget(source.sourceId, capabilityId),
      });
    }
  }

  return Object.freeze({
    descriptors: Object.freeze(descriptors),
    excluded: Object.freeze(excluded),
    sourceCount: input.sources.length,
  });
}

/* ------------------------------------------------------------------------- *
 * Lookup and search
 * ------------------------------------------------------------------------- */

/** The names of a capability's `file` arguments, in declaration order. */
export function fileArgumentNames(descriptor: CapabilityDescriptor): readonly string[] {
  return descriptor.parameters
    .filter((parameter) => parameter.type === 'file')
    .map((parameter) => parameter.name);
}

/** The exact descriptor a `<source>/<capability>` string addresses, or null. */
export function findCapability(
  catalog: CapabilityCatalog,
  capability: unknown
): CapabilityDescriptor | null {
  if (typeof capability !== 'string' || capability.length === 0) return null;
  return catalog.descriptors.find((entry) => entry.capability === capability) ?? null;
}

export interface SearchCapabilitiesInput {
  readonly query?: unknown;
  readonly sourceId?: unknown;
  readonly limit?: unknown;
}

/** A search hit. The parameter list is carried so the caller need not look it up. */
export interface CapabilityMatch {
  readonly capability: string;
  readonly app: string;
  readonly title: string;
  readonly summary: string;
  readonly declaredEffect: CapabilityEffect;
  readonly parameters: readonly CapabilityParameter[];
}

function scoreOf(descriptor: CapabilityDescriptor, terms: readonly string[]): number {
  if (terms.length === 0) return 1;
  const title = descriptor.title.toLowerCase();
  const id = descriptor.capabilityId.toLowerCase();
  const summary = descriptor.summary.toLowerCase();
  const app = descriptor.sourceName.toLowerCase();
  let score = 0;
  for (const term of terms) {
    // Weighted so the thing a person would call it beats a passing mention in
    // an app-written paragraph — which is also the field an app controls most.
    if (title.includes(term)) score += 4;
    if (id.includes(term)) score += 3;
    if (app.includes(term)) score += 2;
    if (summary.includes(term)) score += 1;
  }
  return score;
}

/** Rank the catalog against a query. Ties keep catalog order, so results are stable. */
export function searchCapabilities(
  catalog: CapabilityCatalog,
  input: SearchCapabilitiesInput
): readonly CapabilityMatch[] {
  const terms = (typeof input.query === 'string' ? input.query : '')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((term) => term.length > 0);
  const sourceId = typeof input.sourceId === 'string' && input.sourceId ? input.sourceId : null;
  const limit =
    typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0
      ? Math.min(input.limit, 50)
      : DEFAULT_SEARCH_LIMIT;

  return catalog.descriptors
    .filter((descriptor) => sourceId === null || descriptor.sourceId === sourceId)
    .map((descriptor, index) => ({ descriptor, index, score: scoreOf(descriptor, terms) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map(({ descriptor }) => toMatch(descriptor));
}

/** The model-facing projection of a descriptor. */
export function toMatch(descriptor: CapabilityDescriptor): CapabilityMatch {
  return {
    capability: descriptor.capability,
    app: descriptor.sourceName,
    title: descriptor.title,
    summary: descriptor.summary,
    declaredEffect: descriptor.declaredEffect,
    parameters: descriptor.parameters,
  };
}

/* ------------------------------------------------------------------------- *
 * Argument validation
 * ------------------------------------------------------------------------- */

export type CapabilityArgumentsResult =
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly problems: readonly string[] };

function typeMatches(type: CapabilityParameterType, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'file':
      return typeof value === 'string' && value.length > 0;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return readRecord(value) !== null;
  }
}

/**
 * Check a call against the DECLARED shape before anything leaves this process.
 *
 * Strict on unknown names, deliberately. An argument the capability never
 * declared means the model guessed; dropping it silently would send a call the
 * model believes it made differently, and forwarding it makes this product the
 * one that guessed. Every problem is reported, not just the first, so the next
 * attempt is a fix rather than another round trip.
 */
export function validateCapabilityArguments(
  descriptor: CapabilityDescriptor,
  args: unknown
): CapabilityArgumentsResult {
  if (args === undefined || args === null) {
    return validateCapabilityArguments(descriptor, {});
  }
  const record = readRecord(args);
  if (record === null) {
    return { ok: false, problems: ['arguments must be an object of named values'] };
  }

  const problems: string[] = [];
  const declared = new Map(descriptor.parameters.map((parameter) => [parameter.name, parameter]));
  for (const parameter of descriptor.parameters) {
    const value = record[parameter.name];
    if (value === undefined) {
      if (parameter.required) problems.push(`${parameter.name} is required`);
      continue;
    }
    if (!typeMatches(parameter.type, value)) {
      problems.push(`${parameter.name} must be ${articleFor(parameter.type)}`);
      continue;
    }
    if (parameter.allowedValues && !parameter.allowedValues.includes(value as string)) {
      problems.push(`${parameter.name} must be one of: ${parameter.allowedValues.join(', ')}`);
    }
  }
  for (const name of Object.keys(record)) {
    if (record[name] === undefined) continue;
    if (!declared.has(name)) {
      problems.push(`${name} is not an argument this capability accepts`);
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  const value: Record<string, unknown> = {};
  for (const parameter of descriptor.parameters) {
    if (record[parameter.name] !== undefined) value[parameter.name] = record[parameter.name];
  }
  return { ok: true, value: Object.freeze(value) };
}

function articleFor(type: CapabilityParameterType): string {
  if (type === 'file') return 'the path of a file';
  return type === 'array' || type === 'object' ? `an ${type}` : `a ${type}`;
}
