import { JSONParseError } from '@ai-sdk/provider';
import { createSafeToolError, type SafeToolErrorReason } from '@worksmith/protocol';
import { InvalidToolInputError, type ModelMessage, NoSuchToolError, type ToolSet } from 'ai';
import type { ZodIssue } from 'zod';
import { nextStepForToolFailure } from './tool-failure-next-steps.js';

/**
 * TOOL-ERR-1: what the model is told about a tool call the SDK refused before
 * any tool ran (an unknown name, JSON that would not parse, or input its schema
 * rejects).
 *
 * The SDK's own text is `Invalid input for tool …: Type validation failed:
 * Value: {…the whole input…}`, so the durable sanitizer blanks it to a generic
 * sentence and the model cannot tell what to fix. This replaces that one tool
 * result with the refusal shape our tools already return — `{ ok: false,
 * error: <canonical SafeToolError>, problems }` — where every string comes
 * from OUR schema or our catalog, never from the model's input or the SDK.
 * The UI chunk (`tool-input-error` and its locked text) is not touched.
 *
 * TOOL-ERRORS-1 widens the same seam to every failure the model reads:
 * - a tool that THREW gets the `tool_failed` refusal instead of the sanitizer's
 *   generic line, which named no cause and gave no next move;
 * - every canonical failure gains `nextStep`, saying whether to retry, change
 *   the call or stop and tell the person (`tool-failure-next-steps.ts`).
 */
export interface ToolInputProblem {
  /** Path inside the input; omitted for a problem with the whole call. */
  readonly field?: string;
  readonly rule: ProblemRule;
  readonly message: string;
  /** Values our schema accepts here (enum options, declared keys). */
  readonly allowed?: readonly string[];
}

type ProblemRule =
  | 'required'
  | 'wrong_type'
  | 'not_allowed_value'
  | 'too_short'
  | 'too_long'
  | 'too_small'
  | 'too_large'
  | 'bad_format'
  | 'unknown_field'
  | 'no_matching_form'
  | 'rule'
  | 'invalid';

const MAX_PROBLEMS = 8;
const MAX_ALLOWED = 12;
const MAX_MESSAGE_CHARS = 300;
const MAX_FIELD_CHARS = 200;
/** Input strings/keys at least this long must not appear in a refine message. */
const MIN_ECHO_STRING = 4;
/** Input numbers with at least this many characters must not appear either. */
const MIN_ECHO_NUMBER = 2;
const ZOD_DEFAULT_CUSTOM_MESSAGE = 'Invalid input';
const RULE_SENTENCE = 'breaks a rule this tool enforces.';
const INVALID_SENTENCE = 'does not match what this tool accepts.';
/** zod v3's `ZodParsedType` names: a closed set describing a value's TYPE, never the value. */
const PARSED_TYPES = new Set([
  'string',
  'nan',
  'number',
  'integer',
  'float',
  'boolean',
  'date',
  'bigint',
  'symbol',
  'function',
  'undefined',
  'null',
  'array',
  'object',
  'unknown',
  'promise',
  'void',
  'never',
  'map',
  'set',
]);

type Refusal = Readonly<Record<string, unknown>>;
type StepContent = { readonly content?: readonly unknown[] };
type StepTools = { readonly tools: ToolSet; readonly activeTools: readonly string[] };

/**
 * Replace the model-facing result of every SDK-refused call in this step with
 * a refusal built from our schema. Everything else is returned untouched.
 */
export function withToolInputProblems(
  responseMessages: readonly ModelMessage[],
  step: StepContent,
  input: StepTools
): ModelMessage[] {
  const refusals = new Map<string, Refusal>();
  for (const part of step.content ?? []) {
    const refused = refusedCall(part) ?? thrownCall(part);
    if (refused && !refusals.has(refused.toolCallId)) {
      refusals.set(
        refused.toolCallId,
        refused.error === THROWN
          ? refusal('tool_failed')
          : describeRefusal(refused.toolName, refused.error, input)
      );
    }
  }
  return responseMessages.map((message) => {
    if (message.role !== 'tool') return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'tool-result') return part;
        const refused = refusals.get(part.toolCallId);
        // `json`, not `error-json`, on purpose: `problems` stays structured; isToolError still sees a failure.
        const output = refused ? { type: 'json' as const, value: refused } : part.output;
        const guided = output.type === 'json' ? withNextStep(output.value) : null;
        if (guided) return { ...part, output: { type: 'json' as const, value: guided } };
        return refused ? { ...part, output } : part;
      }),
    } as ModelMessage;
  });
}

/** The failure with its `nextStep` added, or null when it needs none. */
function withNextStep(value: unknown): Refusal | null {
  const nextStep = nextStepForToolFailure(value);
  return nextStep === null ? null : { ...(value as Refusal), nextStep };
}

/** Marks a call whose tool threw: its own error text never reaches the model. */
const THROWN = Symbol('thrown');

/**
 * A `tool-error` the tool itself raised. An abort is left alone: the run is
 * stopping, and "try once more" would be wrong advice for a person's Stop.
 */
function thrownCall(part: unknown): RefusedCall | null {
  if (part === null || typeof part !== 'object') return null;
  const record = part as Record<string, unknown>;
  if (record.type !== 'tool-error') return null;
  if (typeof record.toolCallId !== 'string' || typeof record.toolName !== 'string') return null;
  if (record.error instanceof Error && record.error.name === 'AbortError') return null;
  return { toolCallId: record.toolCallId, toolName: record.toolName, error: THROWN };
}

interface RefusedCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly error: unknown;
}

/** An invalid `tool-call` (SDK validation) or a `tool-error` from execute-time re-validation. */
function refusedCall(part: unknown): RefusedCall | null {
  if (part === null || typeof part !== 'object') return null;
  const record = part as Record<string, unknown>;
  if (typeof record.toolCallId !== 'string' || typeof record.toolName !== 'string') return null;
  const error = record.error;
  const isRefusal = NoSuchToolError.isInstance(error) || InvalidToolInputError.isInstance(error);
  if (record.type === 'tool-call' && record.invalid === true && isRefusal) {
    return { toolCallId: record.toolCallId, toolName: record.toolName, error };
  }
  if (record.type === 'tool-error' && isRefusal) {
    return { toolCallId: record.toolCallId, toolName: record.toolName, error };
  }
  return null;
}

/** The refusal for one call. Exported for the seam's unit tests. */
export function describeRefusal(toolName: string, error: unknown, input: StepTools): Refusal {
  const definition = Object.hasOwn(input.tools, toolName) ? input.tools[toolName] : undefined;
  if (NoSuchToolError.isInstance(error) || definition === undefined) {
    // The model's tool name is never echoed: only our own active names.
    return refusal('tool_unknown', { availableTools: [...input.activeTools] });
  }
  if (causeChain(error).some((cause) => JSONParseError.isInstance(cause))) {
    return refusal('tool_input_not_json');
  }
  const zodError = causeChain(error).find(hasZodIssues);
  const schema = (definition as { readonly inputSchema?: unknown }).inputSchema;
  const problems = zodError
    ? zodError.issues
        .slice(0, MAX_PROBLEMS)
        .map((issue) =>
          describeIssue(issue, schema, echoableValues(invalidInput(error), declaredKeys(schema)))
        )
    : [{ rule: 'invalid' as const, message: INVALID_SENTENCE }];
  return refusal('tool_input_invalid', { problems });
}

function refusal(reason: SafeToolErrorReason, extra: Record<string, unknown> = {}): Refusal {
  return { ok: false, error: { ...createSafeToolError(reason) }, ...extra };
}

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== null && typeof current === 'object' && chain.length < 8) {
    chain.push(current);
    current = (current as { readonly cause?: unknown }).cause;
  }
  return chain;
}

/** Duck-typed so it holds whichever zod copy validated the input. */
function hasZodIssues(value: unknown): value is { readonly issues: readonly ZodIssue[] } {
  const issues = (value as { readonly issues?: unknown }).issues;
  return Array.isArray(issues) && issues.every((issue) => typeof issue?.code === 'string');
}

/** The value the schema rejected, read from the SDK's error — only to guard against echoing it. */
function invalidInput(error: unknown): unknown {
  for (const cause of causeChain(error)) {
    if ('value' in (cause as object)) return (cause as { readonly value: unknown }).value;
  }
  return undefined;
}

function describeIssue(
  issue: ZodIssue,
  schema: unknown,
  echoable: readonly string[]
): ToolInputProblem {
  const { field, node } = resolvePath(schema, issue.path);
  const at = field === undefined ? {} : { field };
  switch (issue.code) {
    case 'invalid_type': {
      if (issue.received === 'undefined') {
        return { ...at, rule: 'required', message: 'is required.' };
      }
      const options = enumOptions(node);
      if (options) return allowedValues(at, options);
      const expected = PARSED_TYPES.has(issue.expected)
        ? `must be ${article(issue.expected)}`
        : 'has the wrong type';
      const received = PARSED_TYPES.has(issue.received) ? `, not ${article(issue.received)}` : '';
      return { ...at, rule: 'wrong_type', message: `${expected}${received}.` };
    }
    case 'invalid_enum_value':
    case 'invalid_union_discriminator':
      return allowedValues(at, issue.options.map(String));
    case 'invalid_literal':
      return allowedValues(at, [String(issue.expected)]);
    case 'too_small':
    case 'too_big':
      return sizeProblem(at, issue);
    case 'invalid_string':
      return {
        ...at,
        rule: 'bad_format',
        message:
          typeof issue.validation === 'string'
            ? `must be a valid ${issue.validation}.`
            : 'is not in the required format.',
      };
    case 'unrecognized_keys': {
      // The model's extra key names are never echoed: only our declared ones.
      const allowed = objectKeys(node);
      return {
        ...at,
        rule: 'unknown_field',
        message: 'has a field this tool does not accept.',
        ...(allowed.length > 0 ? { allowed: allowed.slice(0, MAX_ALLOWED) } : {}),
      };
    }
    case 'invalid_union':
      return { ...at, rule: 'no_matching_form', message: 'does not match any accepted form.' };
    case 'custom':
      return { ...at, rule: 'rule', message: authoredMessage(issue.message, echoable) };
    default:
      return { ...at, rule: 'invalid', message: INVALID_SENTENCE };
  }
}

function allowedValues(at: { readonly field?: string }, options: string[]): ToolInputProblem {
  return {
    ...at,
    rule: 'not_allowed_value',
    message: 'must be one of the allowed values.',
    allowed: options.slice(0, MAX_ALLOWED).map((option) => option.slice(0, MAX_FIELD_CHARS)),
  };
}

function sizeProblem(
  at: { readonly field?: string },
  issue: Extract<ZodIssue, { code: 'too_small' | 'too_big' }>
): ToolInputProblem {
  const small = issue.code === 'too_small';
  const bound = Number(small ? issue.minimum : issue.maximum);
  const edge = issue.exact ? 'exactly' : small ? 'at least' : 'at most';
  const limit = Number.isFinite(bound) ? `${edge} ${bound}` : edge;
  const plural = bound === 1 ? '' : 's';
  if (issue.type === 'string') {
    const message = `must be ${limit} character${plural} long.`;
    return { ...at, rule: small ? 'too_short' : 'too_long', message };
  }
  if (issue.type === 'array' || issue.type === 'set') {
    const message = `must have ${limit} item${plural}.`;
    return { ...at, rule: small ? 'too_short' : 'too_long', message };
  }
  return { ...at, rule: small ? 'too_small' : 'too_large', message: `must be ${limit}.` };
}

/**
 * A refine's message is kept when it is ours: bounded, not zod's default, and
 * not carrying any string, key or number from the input (a `superRefine` can
 * interpolate the value it rejects). Anything else fails closed.
 */
function authoredMessage(message: string, echoable: readonly string[]): string {
  const trimmed = message.trim();
  if (
    trimmed.length === 0 ||
    trimmed === ZOD_DEFAULT_CUSTOM_MESSAGE ||
    trimmed.length > MAX_MESSAGE_CHARS ||
    echoable.some((value) => trimmed.includes(value))
  ) {
    return RULE_SENTENCE;
  }
  return trimmed;
}

/**
 * Every string, undeclared key and multi-digit number of the input, for the
 * refine guard. Keys OUR schema declares are ours to name (`script`, `path`).
 */
function echoableValues(value: unknown, declared: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const visit = (node: unknown, depth: number) => {
    if (depth > 32 || found.length > 4_096) return;
    if (typeof node === 'string') {
      if (node.length >= MIN_ECHO_STRING) found.push(node);
    } else if (typeof node === 'number' || typeof node === 'bigint') {
      const text = String(node);
      if (text.length >= MIN_ECHO_NUMBER) found.push(text);
    } else if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
    } else if (node !== null && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        if (key.length >= MIN_ECHO_STRING && !declared.has(key)) found.push(key);
        visit(child, depth + 1);
      }
    }
  };
  visit(value, 0);
  return found;
}

type ZodNode = { readonly _def?: Record<string, unknown>; readonly shape?: unknown };

/**
 * Render an issue path, keeping a string segment only when OUR schema declares
 * it as an object key on that path. A record key or anything under a union is
 * the model's text, so it becomes `*`. Also returns the schema node reached.
 */
function resolvePath(
  schema: unknown,
  path: readonly (string | number)[]
): { readonly field?: string; readonly node: unknown } {
  let node: unknown = schema;
  let field = '';
  for (const segment of path) {
    node = unwrap(node);
    if (typeof segment === 'number') {
      field += `[${segment}]`;
      node = elementAt(node, segment);
      continue;
    }
    const shape = objectShape(node);
    const declared = shape !== null && Object.hasOwn(shape, segment);
    field += `${field === '' ? '' : '.'}${declared ? segment : '*'}`;
    node = declared ? shape[segment] : recordValue(node);
  }
  return field === ''
    ? { node: unwrap(node) }
    : { field: field.slice(0, MAX_FIELD_CHARS), node: unwrap(node) };
}

/** Peel wrappers that do not change the input's shape. */
function unwrap(node: unknown): unknown {
  let current = node;
  for (let depth = 0; depth < 16; depth += 1) {
    const def = (current as ZodNode | null)?._def;
    if (!def) return current;
    const inner = def.innerType ?? (def.typeName === 'ZodEffects' ? def.schema : undefined);
    if (inner === undefined) return current;
    current = inner;
  }
  return current;
}

/** Every object key declared anywhere in OUR schema. */
function declaredKeys(schema: unknown): Set<string> {
  const keys = new Set<string>();
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number) => {
    const current = unwrap(node);
    if (depth > 16 || seen.has(current)) return;
    seen.add(current);
    const shape = objectShape(current);
    const def = (current as ZodNode | null)?._def;
    const children: unknown[] = shape ? Object.values(shape) : [];
    for (const key of Object.keys(shape ?? {})) keys.add(key);
    if (def) {
      children.push(def.type, def.valueType, def.left, def.right);
      if (Array.isArray(def.items)) children.push(...def.items);
      if (Array.isArray(def.options)) children.push(...def.options);
    }
    for (const child of children) if (child) visit(child, depth + 1);
  };
  visit(schema, 0);
  return keys;
}

function objectShape(node: unknown): Record<string, unknown> | null {
  const def = (node as ZodNode | null)?._def;
  if (def?.typeName !== 'ZodObject') return null;
  const shape = typeof def.shape === 'function' ? (def.shape as () => unknown)() : def.shape;
  return shape !== null && typeof shape === 'object' ? (shape as Record<string, unknown>) : null;
}

function objectKeys(node: unknown): string[] {
  return Object.keys(objectShape(node) ?? {});
}

function elementAt(node: unknown, index: number): unknown {
  const def = (node as ZodNode | null)?._def;
  if (def?.typeName === 'ZodArray') return def.type;
  if (def?.typeName === 'ZodTuple' && Array.isArray(def.items)) return def.items[index];
  return undefined;
}

function recordValue(node: unknown): unknown {
  const def = (node as ZodNode | null)?._def;
  return def?.typeName === 'ZodRecord' ? def.valueType : undefined;
}

/** The values an enum or literal in OUR schema accepts, if the node is one. */
function enumOptions(node: unknown): string[] | null {
  const def = (node as ZodNode | null)?._def;
  if (def?.typeName === 'ZodEnum' && Array.isArray(def.values)) return def.values.map(String);
  if (def?.typeName === 'ZodLiteral') return [String(def.value)];
  return null;
}

function article(typeName: string): string {
  if (typeName === 'null' || typeName === 'undefined') return typeName;
  return `${/^[aeiou]/u.test(typeName) ? 'an' : 'a'} ${typeName}`;
}
