import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import type { MediaGenerationPort } from './generation-port.js';
import { MEDIA_GENERATE_PERMISSION_KEY } from './permission-keys.js';

export const TRANSCRIBE_AUDIO_TOOL_NAME = 'transcribe_audio';
const inputSchema = z.object({ path: z.string().min(1).max(4096) }).strict();

export function buildTranscriptionTool(port: MediaGenerationPort): ToolSet {
  return {
    [TRANSCRIBE_AUDIO_TOOL_NAME]: attachGatedToolMetadata(
      tool({
        description:
          'Transcribe an existing MP3, WAV, Ogg or M4A audio file to text using this bot’s configured transcription model. Give its saved path inside your folders, including audio you previously created. Sends the audio to the configured service and uses its credit. Return the verified transcript; never substitute the script used to create the audio.',
        inputSchema,
        async execute(input, context) {
          const outcome = await port.transcribeAudio?.(input, context);
          if (outcome?.ok && outcome.text !== undefined) return { ok: true, text: outcome.text };
          return {
            ok: false,
            retryable: false,
            detail:
              outcome && !outcome.ok
                ? (outcome.detail ?? 'The transcription could not finish.')
                : 'Transcription is unavailable for this bot.',
            note: 'No transcript was produced. Explain the reason to the user. Do not repeat the same request or present the original script as a transcript.',
          };
        },
      }),
      {
        permissionKey: MEDIA_GENERATE_PERMISSION_KEY,
        riskProfile: 'medium',
        targetKind: 'filesystem',
        summarize: () => ({
          question: 'Send this audio file for transcription?',
          riskProfile: 'medium',
          redactedArgs: {},
        }),
      }
    ),
  };
}
