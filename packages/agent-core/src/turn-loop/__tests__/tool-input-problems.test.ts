import { JSONParseError, TypeValidationError } from '@ai-sdk/provider';
import { createSafeToolError, readSafeToolError } from '@worksmith/protocol';
import { InvalidToolInputError, type ModelMessage, NoSuchToolError, type ToolSet, tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { type ZodType, z } from 'zod';

import { describeRefusal, withToolInputProblems } from '../tool-input-problems.js';

const SECRET = 'sk-live-0123456789abcdef';
const PRIVATE_PATH = '/Users/x/secret.csv';

const sheetSchema = z
  .object({
    title: z.string().min(1).max(40),
    format: z.enum(['xlsx', 'csv']),
    sheets: z
      .array(
        z.object({
          name: z.string(),
          rows: z.array(z.array(z.union([z.string(), z.number()]))),
          cellStyles: z.record(z.object({ bold: z.boolean() })).optional(),
        })
      )
      .min(1),
    owner: z.string().email().optional(),
  })
  .strict();

function toolsWith(name: string, inputSchema: ZodType): ToolSet {
  return { [name]: tool({ description: name, inputSchema, execute: async () => ({ ok: true }) }) };
}

/** The error `ai` raises when OUR schema refuses the model's input. */
function refusedBy(schema: ZodType, value: unknown) {
  const parsed = schema.safeParse(value);
  if (parsed.success) throw new Error('fixture input must be invalid');
  return new InvalidToolInputError({
    toolName: 'write_sheet',
    toolInput: JSON.stringify(value),
    cause: new TypeValidationError({ value, cause: parsed.error }),
  });
}

function describeFor(schema: ZodType, value: unknown) {
  return describeRefusal('write_sheet', refusedBy(schema, value), {
    tools: toolsWith('write_sheet', schema),
    activeTools: ['write_sheet'],
  });
}

const validSheet = {
  title: 'Leads',
  format: 'xlsx',
  sheets: [{ name: 'Q3', rows: [['Acme Ltd', 1200]] }],
};

describe('describeRefusal', () => {
  it('names the field, the rule and what the schema expects', () => {
    const refusal = describeFor(sheetSchema, {
      ...validSheet,
      format: 'pdf',
      sheets: [{ name: 'Q3', rows: [['Acme Ltd', null]] }],
    });

    expect(refusal.ok).toBe(false);
    expect(readSafeToolError(refusal.error)).toMatchObject({ code: 'invalid_input' });
    expect(refusal.problems).toEqual([
      {
        field: 'format',
        rule: 'not_allowed_value',
        message: 'must be one of the allowed values.',
        allowed: ['xlsx', 'csv'],
      },
      {
        field: 'sheets[0].rows[0][1]',
        rule: 'no_matching_form',
        message: 'does not match any accepted form.',
      },
    ]);
  });

  it('reports missing, mistyped, sized and formatted fields', () => {
    const refusal = describeFor(sheetSchema, {
      title: '',
      sheets: [],
      owner: 'not-an-address',
      format: 7,
    });

    expect(refusal.problems).toEqual(
      expect.arrayContaining([
        { field: 'title', rule: 'too_short', message: 'must be at least 1 character long.' },
        {
          field: 'format',
          rule: 'not_allowed_value',
          message: expect.any(String),
          allowed: ['xlsx', 'csv'],
        },
        { field: 'sheets', rule: 'too_short', message: 'must have at least 1 item.' },
        { field: 'owner', rule: 'bad_format', message: 'must be a valid email.' },
      ])
    );
    const missing = describeFor(z.object({ runAt: z.string() }), {});
    expect(missing.problems).toEqual([
      { field: 'runAt', rule: 'required', message: 'is required.' },
    ]);
    const mistyped = describeFor(z.object({ count: z.number() }), { count: 'three' });
    expect(mistyped.problems).toEqual([
      { field: 'count', rule: 'wrong_type', message: 'must be a number, not a string.' },
    ]);
  });

  it('lists the declared fields for an unknown one and never echoes the model key', () => {
    const refusal = describeFor(sheetSchema, { ...validSheet, [SECRET]: 1 });

    expect(refusal.problems).toEqual([
      {
        rule: 'unknown_field',
        message: 'has a field this tool does not accept.',
        allowed: ['title', 'format', 'sheets', 'owner'],
      },
    ]);
    expect(JSON.stringify(refusal)).not.toContain(SECRET);
  });

  it('masks record keys the model chose', () => {
    const refusal = describeFor(sheetSchema, {
      ...validSheet,
      sheets: [{ name: 'Q3', rows: [], cellStyles: { [PRIVATE_PATH]: null } }],
    });

    expect(refusal.problems).toEqual([
      {
        field: 'sheets[0].cellStyles.*',
        rule: 'wrong_type',
        message: 'must be an object, not null.',
      },
    ]);
    expect(JSON.stringify(refusal)).not.toContain(PRIVATE_PATH);
  });

  it('keeps an authored refine message and drops one that interpolates the input', () => {
    const authored = z
      .object({ script: z.string().optional(), path: z.string().optional() })
      .refine((value) => (value.script === undefined) !== (value.path === undefined), {
        message: 'Give exactly one of `script` or `path`.',
      });
    expect(describeFor(authored, { script: 'print(1)', path: 'a.py' }).problems).toEqual([
      { rule: 'rule', message: 'Give exactly one of `script` or `path`.' },
    ]);

    const leaky = z.object({ note: z.string() }).superRefine((value, context) => {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `bad note ${value.note}` });
    });
    const refusal = describeFor(leaky, { note: SECRET });
    expect(refusal.problems).toEqual([
      { rule: 'rule', message: 'breaks a rule this tool enforces.' },
    ]);
    expect(JSON.stringify(refusal)).not.toContain(SECRET);

    const silent = z.object({ total: z.number() }).refine((value) => value.total > 0);
    expect(describeFor(silent, { total: -5 }).problems).toEqual([
      { rule: 'rule', message: 'breaks a rule this tool enforces.' },
    ]);
  });

  it('never echoes an input string, even when the value is the problem', () => {
    const refusal = describeFor(sheetSchema, {
      ...validSheet,
      format: SECRET,
      owner: PRIVATE_PATH,
    });
    const text = JSON.stringify(refusal);

    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(PRIVATE_PATH);
    expect(text).not.toContain('Type validation failed');
  });

  it('caps the problem list', () => {
    const wide = z.object(
      Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field${index}`, z.string()]))
    );
    expect(describeFor(wide, {}).problems).toHaveLength(8);
  });

  it('refuses a malformed JSON call without the text', () => {
    const error = new InvalidToolInputError({
      toolName: 'write_sheet',
      toolInput: `{"title": "${SECRET}"`,
      cause: new JSONParseError({ text: `{"title": "${SECRET}"`, cause: new SyntaxError('end') }),
    });
    const refusal = describeRefusal('write_sheet', error, {
      tools: toolsWith('write_sheet', sheetSchema),
      activeTools: ['write_sheet'],
    });

    expect(readSafeToolError(refusal.error)).toMatchObject({ code: 'invalid_input' });
    expect(refusal).not.toHaveProperty('problems');
    expect(JSON.stringify(refusal)).not.toContain(SECRET);
  });

  it('lists the active tools for an unknown name without echoing it', () => {
    const refusal = describeRefusal(
      SECRET,
      new NoSuchToolError({ toolName: SECRET, availableTools: ['write_sheet'] }),
      { tools: toolsWith('write_sheet', sheetSchema), activeTools: ['write_sheet'] }
    );

    expect(readSafeToolError(refusal.error)).toMatchObject({ code: 'not_found' });
    expect(refusal.availableTools).toEqual(['write_sheet']);
    expect(JSON.stringify(refusal)).not.toContain(SECRET);
  });
});

describe('withToolInputProblems', () => {
  const error = refusedBy(sheetSchema, { ...validSheet, format: 'pdf' });
  const responseMessages: ModelMessage[] = [
    {
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'write_sheet', input: {} }],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-1',
          toolName: 'write_sheet',
          output: { type: 'error-text', value: String(error.message) },
        },
        {
          type: 'tool-result',
          toolCallId: 'call-2',
          toolName: 'write_sheet',
          output: { type: 'json', value: { ok: true } },
        },
      ],
    },
  ];
  const tools = { tools: toolsWith('write_sheet', sheetSchema), activeTools: ['write_sheet'] };

  it('replaces only the refused call result', () => {
    const [assistant, toolMessage] = withToolInputProblems(
      responseMessages,
      {
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'write_sheet',
            invalid: true,
            error,
          },
          { type: 'tool-error', toolCallId: 'call-1', toolName: 'write_sheet', error: 'text' },
        ],
      },
      tools
    );

    expect(assistant).toBe(responseMessages[0]);
    expect(toolMessage).toMatchObject({
      role: 'tool',
      content: [
        {
          toolCallId: 'call-1',
          output: {
            type: 'json',
            value: { ok: false, problems: [{ field: 'format', rule: 'not_allowed_value' }] },
          },
        },
        { toolCallId: 'call-2', output: { type: 'json', value: { ok: true } } },
      ],
    });
  });

  it('leaves a step without refused calls alone', () => {
    const result = withToolInputProblems(
      responseMessages,
      {
        content: [
          {
            type: 'tool-error',
            toolCallId: 'call-1',
            toolName: 'write_sheet',
            // TOOL-ERRORS-1: an abort, because a plain thrown error is now replaced (below).
            error: Object.assign(new Error('boom'), { name: 'AbortError' }),
          },
        ],
      },
      tools
    );
    expect(result).toEqual(responseMessages);
  });

  it('turns a tool that threw into the tool_failed refusal, never its own text', () => {
    const [, toolMessage] = withToolInputProblems(
      responseMessages,
      {
        content: [
          {
            type: 'tool-error',
            toolCallId: 'call-1',
            toolName: 'write_sheet',
            error: new Error(`boom ${SECRET}`),
          },
        ],
      },
      tools
    );
    expect(toolMessage).toMatchObject({
      content: [
        {
          toolCallId: 'call-1',
          output: {
            type: 'json',
            value: {
              ok: false,
              error: { ...createSafeToolError('tool_failed') },
              nextStep: expect.stringContaining('Try it once more'),
            },
          },
        },
        { toolCallId: 'call-2', output: { type: 'json', value: { ok: true } } },
      ],
    });
    expect(JSON.stringify(toolMessage)).not.toContain(SECRET);
  });
});
