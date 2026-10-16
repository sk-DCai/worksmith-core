import type { UIMessageChunk } from 'ai';
import { sanitizePublicModelValue } from './model-step-sanitizer.js';
import { withPublicPathName } from './public-tool-input.js';

/** Locked to the protocol's canonical, non-reflective UI error strings. */
export const SAFE_UI_CHUNK_ERROR_TEXT = {
  model: 'The model stream did not complete.',
  toolInput: 'The tool input could not be prepared.',
  toolOutput: 'The tool did not complete.',
  abort: 'The run was stopped.',
} as const;

export function sanitizePublicChunk(chunk: UIMessageChunk): UIMessageChunk {
  const safeChunk = sanitizePublicModelValue(withPublicPathName(chunk)) as UIMessageChunk;
  switch (safeChunk.type) {
    case 'error':
      return { ...safeChunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.model };
    case 'tool-input-error':
      return { ...safeChunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolInput };
    case 'tool-output-error':
      return { ...safeChunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolOutput };
    case 'abort':
      return { ...safeChunk, reason: SAFE_UI_CHUNK_ERROR_TEXT.abort };
    default:
      return safeChunk;
  }
}

export function sanitizeCollectorChunkError(chunk: UIMessageChunk): UIMessageChunk {
  switch (chunk.type) {
    case 'error':
      return { ...chunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.model };
    case 'tool-input-error':
      return { ...chunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolInput };
    case 'tool-output-error':
      return { ...chunk, errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolOutput };
    case 'abort':
      return { ...chunk, reason: SAFE_UI_CHUNK_ERROR_TEXT.abort };
    default:
      return chunk;
  }
}
