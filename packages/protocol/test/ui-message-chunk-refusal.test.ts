import { describe, expect, it } from 'vitest';
import { describeUiMessageChunkRefusal, RUNTIME_LIMITS } from '../src/index.js';

describe('describeUiMessageChunkRefusal', () => {
  it('returns nothing for a chunk the schema accepts', () => {
    expect(
      describeUiMessageChunkRefusal({
        type: 'tool-input-delta',
        toolCallId: 'c1',
        inputTextDelta: '{}',
      })
    ).toBeUndefined();
  });

  it('names the byte rule a long tool-input delta breaks', () => {
    const inputTextDelta = 'x'.repeat(RUNTIME_LIMITS.textBytes + 1);
    expect(
      describeUiMessageChunkRefusal({ type: 'tool-input-delta', toolCallId: 'c1', inputTextDelta })
    ).toBe('tool-input-delta.inputTextDelta: String must contain at most 65536 character(s)');
  });

  it('names the array rule of a tool input without walking into its keys', () => {
    const rows = Array.from({ length: RUNTIME_LIMITS.jsonArrayItems + 1 }, (_, index) => [index]);
    expect(
      describeUiMessageChunkRefusal({
        type: 'tool-input-available',
        toolCallId: 'c1',
        toolName: 'fs.write_sheet',
        input: { secretColumnName: rows },
      })
    ).toBe('tool-input-available.input: JSON array exceeds 256 items');
  });

  it('says so when no rule accepts the chunk type', () => {
    expect(describeUiMessageChunkRefusal({ type: 'not-a-chunk' })).toBe(
      'not-a-chunk: no chunk rule accepts this type'
    );
  });
});
