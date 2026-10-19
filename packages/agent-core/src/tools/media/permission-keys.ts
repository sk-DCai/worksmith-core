// The permission key media generation is judged under, and the target shape
// that names one modality.
//
// WHY ITS OWN KEY — the `capability.execute` argument, one axis over. A media
// generation reaches a vendor under the user's own credentials and SPENDS their
// quota, but it names neither a path, a program, a connected app, nor a page:
// there is nothing for a folder grant, an app policy row, or a fetch origin to
// be about. Judging it under any borrowed key would let a rule written about
// that other surface silently govern image generation — or the reverse.
//
// DEFAULT: ASK. Unlike `a2a.message` (allow by default, because a message to a
// workspace peer leaves nothing), a generation leaves the workspace and spends
// money the moment it runs, so it takes the evaluator's fail-closed fallthrough
// like `shell.run` and `capability.execute` do. The full-access tier broadens
// it with the same keys it broadens other paid tools. Pictures have a separate,
// rememberable key and exact modality target; all credit and dispatch safeguards
// still apply after the permission gate.

/** Media generation keys; music approvals are separate from image and speech. */
export type MediaPermissionKey = 'media.image' | 'media.generate' | 'media.music' | 'media.edit';

/** Picture consent is remembered per bot without widening video, speech or music. */
export const IMAGE_GENERATE_PERMISSION_KEY: MediaPermissionKey = 'media.image';

/** Video and speech generation continue to ask per call. */
export const MEDIA_GENERATE_PERMISSION_KEY: MediaPermissionKey = 'media.generate';

/** The tool ids the model calls and every registration site keys on. */
export const MUSIC_GENERATE_PERMISSION_KEY: MediaPermissionKey = 'media.music';
export const GENERATE_MUSIC_TOOL_NAME = 'generate_music';

export const GENERATE_IMAGE_TOOL_NAME = 'generate_image';
export const GENERATE_VIDEO_TOOL_NAME = 'generate_video';
export const SPEAK_TEXT_TOOL_NAME = 'speak_text';

/**
 * The permission target for one generation: `media:<modality>`.
 *
 * Structural, for the reason `agent:` and `capability:` are: a folder-grant
 * pattern is an absolute path, so no such pattern can ever match a target that
 * does not start with `/`, however the compiler is later changed.
 */
const MEDIA_TARGET_PREFIX = 'media:';

export function mediaGenerationTarget(
  modality: 'image-gen' | 'video-gen' | 'tts' | 'music-gen'
): string {
  return `${MEDIA_TARGET_PREFIX}${modality}`;
}
