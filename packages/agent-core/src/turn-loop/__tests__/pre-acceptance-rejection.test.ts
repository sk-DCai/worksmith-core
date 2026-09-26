import { CONNECTION_DROP_PART_TYPE } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';

import {
  classifyPreAcceptanceRejection,
  isModelContentChunk,
  PRE_ACCEPTANCE_REJECTION_REASON,
} from '../pre-acceptance-rejection.js';

/** The shape the AI SDK throws when a provider answers a streaming call with an error. */
function apiCallError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), {
    name: 'AI_APICallError',
    url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/x/converse-stream',
    statusCode,
    isRetryable: false,
  });
}

describe('classifyPreAcceptanceRejection', () => {
  it('classifies the Bedrock tool-name ValidationException as an invalid request', () => {
    const rejection = classifyPreAcceptanceRejection(
      apiCallError(400, 'ValidationException: toolName must satisfy [a-zA-Z0-9_-]{1,64}')
    );

    expect(rejection).toEqual({ kind: 'invalid_request', statusCode: 400 });
  });

  it.each([401, 403])('classifies %d as a credential refusal', (statusCode) => {
    expect(classifyPreAcceptanceRejection(apiCallError(statusCode, 'denied'))).toEqual({
      kind: 'credential',
      statusCode,
    });
  });

  it('classifies 429 as a rate-limit bounce', () => {
    expect(classifyPreAcceptanceRejection(apiCallError(429, 'slow down'))).toEqual({
      kind: 'rate_limited',
      statusCode: 429,
    });
  });

  it('finds the provider error through a wrapping cause chain', () => {
    const wrapped = new Error('model dispatch failed', { cause: apiCallError(400, 'invalid') });

    expect(classifyPreAcceptanceRejection(wrapped)?.statusCode).toBe(400);
  });

  it('leaves a 5xx unknown: the provider may already have begun work', () => {
    expect(classifyPreAcceptanceRejection(apiCallError(500, 'internal'))).toBeUndefined();
    expect(classifyPreAcceptanceRejection(apiCallError(503, 'unavailable'))).toBeUndefined();
  });

  it('leaves a transport failure with no HTTP answer unknown', () => {
    expect(classifyPreAcceptanceRejection(new Error('socket hang up'))).toBeUndefined();
    expect(classifyPreAcceptanceRejection({ statusCode: 400 })).toBeUndefined();
    expect(classifyPreAcceptanceRejection(null)).toBeUndefined();
    expect(classifyPreAcceptanceRejection('400')).toBeUndefined();
  });

  it('stops walking a self-referential cause chain', () => {
    const looping: { cause?: unknown } = {};
    looping.cause = looping;

    expect(classifyPreAcceptanceRejection(looping)).toBeUndefined();
  });

  it('carries no provider prose into the durable reason vocabulary', () => {
    for (const reason of Object.values(PRE_ACCEPTANCE_REJECTION_REASON)) {
      expect(reason).not.toContain('ValidationException');
      expect(reason).not.toContain('http');
    }
  });
});

describe('isModelContentChunk', () => {
  it('treats stream scaffolding as no content at all', () => {
    const scaffolding = [
      { type: 'start' },
      { type: 'start-step' },
      { type: 'finish-step' },
      { type: 'finish' },
      { type: 'error', errorText: 'x' },
      { type: 'abort', reason: 'x' },
      // L1-7c: the app's own connection-drop line, written before the re-sent
      // request is answered, is not model output.
      { type: CONNECTION_DROP_PART_TYPE, data: {} },
    ];

    for (const chunk of scaffolding) expect(isModelContentChunk(chunk)).toBe(false);
  });

  it('treats anything the model generated as content', () => {
    const content = [
      { type: 'text-delta', id: 't', delta: 'hi' },
      { type: 'reasoning-delta', id: 'r', delta: 'hm' },
      { type: 'tool-input-start', toolCallId: 'c', toolName: 'fs.read' },
      { type: 'tool-output-available', toolCallId: 'c', output: {} },
    ];

    for (const chunk of content) expect(isModelContentChunk(chunk)).toBe(true);
  });
});
