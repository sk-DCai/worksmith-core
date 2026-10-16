import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { registerToolSchemaSemanticIdentity } from '../../turn-loop/tool-definition-fingerprint.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';

const id = z.string().min(1).max(256);
const seconds = z.number().finite().min(0).max(600);
const offsetSeconds = z.number().finite().min(0).max(3600);
const addAudioSchema = z
  .object({
    videoArtifactId: id,
    audioArtifactId: id,
    mode: z.enum(['replace', 'mix']).default('replace'),
    loop: z.boolean().default(true),
    audioStartSeconds: offsetSeconds.default(0),
    volume: z.number().finite().min(0).max(2).default(1),
    fadeInSeconds: seconds.default(0.5),
    fadeOutSeconds: seconds.default(0.5),
  })
  .strict();
const trimMediaSchema = z
  .object({ artifactId: id, startSeconds: offsetSeconds, durationSeconds: seconds.min(0.1) })
  .strict();
const joinMediaSchema = z.object({ artifactIds: z.array(id).min(2).max(20) }).strict();
const imagesToVideoSchema = z
  .object({
    imageArtifactIds: z.array(id).min(1).max(20),
    audioArtifactId: id,
    secondsPerImage: seconds.min(0.1).optional(),
    fadeInSeconds: seconds.default(0.5),
    fadeOutSeconds: seconds.default(0.5),
  })
  .strict();
export const mediaEditRequestSchema = z.discriminatedUnion('operation', [
  addAudioSchema.extend({ operation: z.literal('add_audio_to_video') }),
  trimMediaSchema.extend({ operation: z.literal('trim_media') }),
  joinMediaSchema.extend({ operation: z.literal('join_media') }),
  imagesToVideoSchema.extend({ operation: z.literal('images_to_video') }),
]);
export type MediaEditRequest = z.infer<typeof mediaEditRequestSchema>;
interface MediaEditExecution {
  readonly toolCallId: string;
  readonly abortSignal?: AbortSignal | undefined;
}
interface OwnedMedia {
  readonly artifactId: string;
  readonly name: string;
  readonly mimeType: string;
}
type MediaEditResult =
  | {
      readonly ok: true;
      readonly artifactId: string;
      readonly messageId: string;
      readonly mimeType: 'video/mp4' | 'audio/mpeg';
      readonly path: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'unavailable'
        | 'invalid_media'
        | 'limit_exceeded'
        | 'cancelled'
        | 'edit_failed';
      readonly detail: string;
    };
export interface MediaEditingPort {
  list(): Promise<readonly OwnedMedia[]>;
  edit(input: MediaEditRequest, execution: MediaEditExecution): Promise<MediaEditResult>;
}

export function buildMediaEditingTools(port: MediaEditingPort): ToolSet {
  const tools: ToolSet = {};
  const definitions = [
    [
      'add_audio_to_video',
      addAudioSchema,
      'Put an owned audio attachment onto an owned video. Replace its soundtrack or mix with existing sound, loop or pad short audio, trim to video length, control volume and fades. Local and free.',
    ],
    [
      'trim_media',
      trimMediaSchema,
      'Trim an owned audio or video attachment to startSeconds and durationSeconds. Saves a new MP3 or MP4 attachment. Local and free.',
    ],
    [
      'join_media',
      joinMediaSchema,
      'Join owned clips in order. All must be audio, or all video. Video is fitted to 1280×720 with sound preserved (silent clips get silence). Saves a new attachment. Local and free.',
    ],
    [
      'images_to_video',
      imagesToVideoSchema,
      'Make a 1280×720 slideshow video from owned image attachments plus audio. By default the images fill the audio duration; secondsPerImage overrides this. Local and free.',
    ],
  ] as const;
  for (const [name, inputSchema, description] of definitions) {
    tools[name] = attachGatedToolMetadata(
      tool<unknown, MediaEditResult, {}>({
        description: `${description} Inputs are artifact IDs from list_media or prior tool results. Outputs never overwrite the inputs. Maximum output: 10 minutes and 25 MiB.`,
        inputSchema: registerToolSchemaSemanticIdentity(inputSchema, `media-edit.${name}.input@v1`),
        execute: async (input, options) =>
          port.edit(
            mediaEditRequestSchema.parse({ ...inputSchema.parse(input), operation: name }),
            {
              toolCallId: options.toolCallId,
              abortSignal: options.abortSignal,
            }
          ),
      }),
      {
        permissionKey: 'media.edit',
        riskProfile: 'low',
        targetKind: 'capability',
        summarize: () => ({
          question: 'Edit this media?',
          redactedArgs: {},
          riskProfile: 'low',
          target: 'media:local',
        }),
      }
    );
  }
  tools.list_media = attachGatedToolMetadata(
    tool({
      description:
        'List recorded audio, video and image artifacts within this bot’s transcript and current folder grants. File integrity is verified when editing. Use these artifact IDs for local editing. A failed read is an error, never an empty successful result.',
      inputSchema: z.object({}).strict(),
      execute: async () => ({ media: await port.list() }),
    }),
    {
      permissionKey: 'media.edit',
      riskProfile: 'low',
      targetKind: 'capability',
      summarize: () => ({
        question: 'Read this bot’s media?',
        redactedArgs: {},
        riskProfile: 'low',
        target: 'media:local',
      }),
    }
  );
  return tools;
}
