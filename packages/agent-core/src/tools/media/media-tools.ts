// `generate_image` and `speak_text` — the model-facing half of the media stack.
//
// Both resolve through the agent's modality matrix (L0 seam), so which vendor
// answers is a SETTINGS fact, never a tool argument: a model that could name a
// provider could also name the wrong one and spend the wrong quota. The result
// names the landed files; the artifact ledger and the transcript's attachment
// surface already know how to show them.

import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { echoToolArgument } from '../fs/summaries.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import type { MediaGenerationOutcome, MediaGenerationPort } from './generation-port.js';
import {
  GENERATE_IMAGE_TOOL_NAME,
  GENERATE_VIDEO_TOOL_NAME,
  MEDIA_GENERATE_PERMISSION_KEY,
  mediaGenerationTarget,
  SPEAK_TEXT_TOOL_NAME,
} from './permission-keys.js';

/** Bounded well below any vendor's own prompt ceiling; the bound is OURS. */
const MEDIA_PROMPT_MAX_CHARS = 4_000;
const MEDIA_VOICE_MAX_CHARS = 64;
/** What an approval card shows of a prompt. */
const SUMMARY_PROMPT_CHARS = 140;

const generateImageInputSchema = z
  .object({ prompt: z.string().min(1).max(MEDIA_PROMPT_MAX_CHARS) })
  .strict();

const speakTextInputSchema = z
  .object({
    text: z.string().min(1).max(MEDIA_PROMPT_MAX_CHARS),
    voice: z.string().min(1).max(MEDIA_VOICE_MAX_CHARS).optional(),
  })
  .strict();

/**
 * The sentence the model reads for each refusal — constants, so a vendor's own
 * words never steer the next step (the untrusted-text rule the capability
 * facade states).
 */
const REFUSAL_NOTES = {
  vendor_refused:
    'The provider declined to generate this content. Nothing was produced. Do not rephrase and retry more than once; tell the user what was declined.',
  generation_failed:
    'The generation failed before anything was produced. Retrying once is reasonable; after that, tell the user it is not working right now.',
} as const;

/**
 * The one card line for a generation: the model's prompt, bounded and
 * flattened to a single line through the shared echo (control characters and
 * newlines become spaces) rather than a raw slice, so what the consent card
 * shows can never carry a line break or an injection-shaped paragraph. A
 * whitespace-only prompt yields no line at all.
 */
function excerpt(key: 'prompt' | 'text', value: string): Readonly<Record<string, string>> {
  const echoed = echoToolArgument(value, SUMMARY_PROMPT_CHARS);
  return echoed === null ? {} : { [key]: echoed };
}

function toolResult(outcome: MediaGenerationOutcome, kind: 'image-gen' | 'video-gen' | 'tts') {
  if (!outcome.ok) {
    return {
      ok: false as const,
      refusal: outcome.refusal,
      note:
        outcome.refusal === 'modality_unavailable'
          ? `Worksmith can create ${kind === 'video-gen' ? 'video' : kind === 'tts' ? 'spoken audio' : 'images'}. ${kind === 'video-gen' ? 'Sign in to Worksmith and select Worksmith under Run my bots on in Settings.' : kind === 'tts' ? 'Connect OpenAI or Groq in Settings, or sign in to Worksmith for voice.' : 'Connect OpenAI or OpenRouter in Settings, or sign in to Worksmith for images.'} Continue once that source is connected; do not claim Worksmith cannot do this.`
          : REFUSAL_NOTES[outcome.refusal],
      ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    };
  }
  return {
    ok: true as const,
    artifacts: outcome.artifacts,
    note: 'Saved. The files are listed in this task’s artifacts; reference them by path.',
  };
}

export function buildMediaTools(port: MediaGenerationPort): ToolSet {
  const generateImage = tool({
    description:
      'Generate an image from a text prompt, using the image model configured for this bot. The image is saved as a file and recorded in this task’s artifacts; the result lists the saved paths. Use it when the user asks for a picture, diagram-as-image, or visual asset — not for charts you can build from data files.',
    inputSchema: generateImageInputSchema,
    async execute(input: z.infer<typeof generateImageInputSchema>) {
      return toolResult(await port.generateImage(input), 'image-gen');
    },
  });
  const speakText = tool({
    description:
      'Turn text into spoken audio, using the voice model configured for this bot. The audio is saved as a file and recorded in this task’s artifacts; the result lists the saved paths. Use it only when the user asked to hear something.',
    inputSchema: speakTextInputSchema,
    async execute(input: z.infer<typeof speakTextInputSchema>) {
      return toolResult(await port.speakText(input), 'tts');
    },
  });
  return {
    [GENERATE_IMAGE_TOOL_NAME]: attachGatedToolMetadata(generateImage, {
      permissionKey: MEDIA_GENERATE_PERMISSION_KEY,
      // Spends the user's provider quota, produces a file, cannot touch what
      // already exists: the middle, argued like `a2a.message`, not defaulted.
      riskProfile: 'medium',
      // NOT a filesystem target — without this the fs preflight resolves a
      // `path` this call does not carry and refuses every generation.
      targetKind: 'capability',
      summarize: (toolInput) => {
        const parsed = generateImageInputSchema.safeParse(toolInput);
        return {
          question: 'Generate an image?',
          redactedArgs: parsed.success ? excerpt('prompt', parsed.data.prompt) : {},
          riskProfile: 'medium',
          target: mediaGenerationTarget('image-gen'),
        };
      },
    }),
    [SPEAK_TEXT_TOOL_NAME]: attachGatedToolMetadata(speakText, {
      permissionKey: MEDIA_GENERATE_PERMISSION_KEY,
      riskProfile: 'medium',
      targetKind: 'capability',
      summarize: (toolInput) => {
        const parsed = speakTextInputSchema.safeParse(toolInput);
        return {
          question: 'Turn text into spoken audio?',
          redactedArgs: parsed.success ? excerpt('text', parsed.data.text) : {},
          riskProfile: 'medium',
          target: mediaGenerationTarget('tts'),
        };
      },
    }),
    [GENERATE_VIDEO_TOOL_NAME]: attachGatedToolMetadata(
      tool({
        description:
          'Create a video from a prompt using this bot’s video model. Saves a video file in this task’s artifacts. Use it when the user asks for a video. For music on a video, create the video and music, then use the available media editing tool to combine their saved artifacts.',
        inputSchema: z
          .object({
            prompt: z.string().min(1).max(MEDIA_PROMPT_MAX_CHARS),
            seconds: z.number().int().min(1).max(20).optional(),
          })
          .strict(),
        async execute(input) {
          return toolResult(
            (await port.generateVideo?.(input)) ?? { ok: false, refusal: 'modality_unavailable' },
            'video-gen'
          );
        },
      }),
      {
        permissionKey: MEDIA_GENERATE_PERMISSION_KEY,
        riskProfile: 'medium',
        targetKind: 'capability',
        summarize: (input) => ({
          question: 'Generate a video?',
          redactedArgs:
            typeof input === 'object' &&
            input !== null &&
            'prompt' in input &&
            typeof input.prompt === 'string'
              ? excerpt('prompt', input.prompt)
              : {},
          riskProfile: 'medium',
          target: mediaGenerationTarget('video-gen'),
        }),
      }
    ),
  };
}
