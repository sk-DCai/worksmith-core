// `skill.read` — the permission key and fixed target for reading a skill the
// agent already has. It reaches nothing outside the app and changes nothing, so
// the compiler's defaults layer allows it; a user rule can still deny it.

/** Read-only access to a verified skill attached to the executing agent. */
export type SkillPermissionKey = 'skill.read' | 'skill.stage';

export const SKILL_READ_PERMISSION_KEY: SkillPermissionKey = 'skill.read';
export const SKILL_READ_TOOL_NAME = 'skill.read';
export const SKILL_STAGE_PERMISSION_KEY: SkillPermissionKey = 'skill.stage';
export const SKILL_STAGE_TOOL_NAME = 'skill.stage';

/**
 * Every call reports this one target. Structural like `user:question`: a folder
 * grant pattern starts with `/` and can never match it, and a target minted from
 * the model-written name would be a consent string the model authors.
 */
export const SKILL_READ_TARGET = 'skill:attached';
export const SKILL_STAGE_TARGET = SKILL_READ_TARGET;
