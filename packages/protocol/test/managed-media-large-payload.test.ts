import { expect, it } from 'vitest';
import { managedMediaAttemptRequestSchema, managedMediaResultSchema } from '../src/index.js';

const payload = 'AQID'.repeat(2_000_000);
const diagnostic = {
  attemptId: 'media-large',
  state: 'completed',
  usage: null,
  route: {
    requestedProvider: 'gateway',
    actualProvider: null,
    actualModel: null,
    credentialType: null,
  },
  gatewayGenerationId: null,
  gatewayCost: null,
};
it('validates a real-sized generated video without overflowing the regex stack', () => {
  const result = {
    version: 1,
    modality: 'video-gen',
    files: [{ base64: payload, mediaType: 'video/mp4' }],
    diagnostic,
  };
  expect(managedMediaResultSchema.safeParse(result).success).toBe(true);
});
it('validates large voice input without overflowing and rejects malformed base64', () => {
  const attempt = {
    version: 1,
    runId: 'voice-run',
    attemptId: 'voice-attempt',
    stepIndex: 0,
    maxOutputTokens: 1,
    modelId: 'openai/whisper-1',
    audioBase64: payload,
    media: {
      modality: 'stt',
      request: { fileName: 'note.wav', mediaType: 'audio/wav', byteLength: 6_000_000 },
    },
  };
  expect(managedMediaAttemptRequestSchema.safeParse(attempt).success).toBe(true);
  for (const invalid of ['A', 'AAA', 'A===', 'AA=A', 'AQID!', 'AQID===='])
    expect(
      managedMediaAttemptRequestSchema.safeParse({ ...attempt, audioBase64: invalid }).success
    ).toBe(false);
});

it.each([
  36 * 1024 * 1024,
  48 * 1024 * 1024,
])('validates a %i-character base64 response at the transport limits', (length) => {
  const base64 = 'AQID'.repeat(length / 4);
  expect(
    managedMediaResultSchema.safeParse({
      version: 1,
      modality: 'video-gen',
      files: [{ base64, mediaType: 'video/mp4' }],
      diagnostic,
    }).success
  ).toBe(true);
});
it('accepts the maximum input base64 length and rejects an oversized response', () => {
  const audioBase64 = 'AQID'.repeat((35 * 1024 * 1024) / 4);
  expect(
    managedMediaAttemptRequestSchema.safeParse({
      version: 1,
      runId: 'run',
      attemptId: 'attempt',
      stepIndex: 0,
      maxOutputTokens: 1,
      modelId: 'openai/whisper-1',
      audioBase64,
      media: {
        modality: 'stt',
        request: { fileName: 'note.wav', mediaType: 'audio/wav', byteLength: 25 * 1024 * 1024 },
      },
    }).success
  ).toBe(true);
  expect(
    managedMediaResultSchema.safeParse({
      version: 1,
      modality: 'video-gen',
      files: [{ base64: 'AQID'.repeat((48 * 1024 * 1024) / 4 + 1), mediaType: 'video/mp4' }],
      diagnostic,
    }).success
  ).toBe(false);
});
