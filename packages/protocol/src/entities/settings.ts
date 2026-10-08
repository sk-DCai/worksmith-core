import { z } from 'zod';

/**
 * Settings state for the General page takeover (ARCHITECTURE.md §10, §14;
 * design-reference §08). Every field is a control on the General page; the
 * in-memory settings store honors updates within a session.
 *
 * Values below default to the exact captured state of the reference app.
 */

/** Three user-facing permission tiers (ARCHITECTURE.md §10). */
export const permissionTierSchema = z.enum(['default', 'auto-review', 'full-access']);
export type PermissionTier = z.infer<typeof permissionTierSchema>;

// The file destination, speed and send shortcut lost their Settings rows, and
// with them the only readers of their value types (D-UI-11). The schemas and
// stored keys stay; a restored row gets its type back with `z.infer`.
export const fileOpenDestinationSchema = z.enum(['cursor', 'default-app', 'finder', 'terminal']);

export const terminalLocationSchema = z.enum(['bottom', 'right']);
export type TerminalLocation = z.infer<typeof terminalLocationSchema>;

export const speedSchema = z.enum(['standard', 'fast']);

export const sendShortcutSchema = z.enum(['enter', 'mod-enter']);

export const followUpBehaviorSchema = z.enum(['queue', 'steer']);
export type FollowUpBehavior = z.infer<typeof followUpBehaviorSchema>;

export const turnCompletionNotificationSchema = z.enum(['always', 'only-when-unfocused', 'never']);
export type TurnCompletionNotification = z.infer<typeof turnCompletionNotificationSchema>;

/** Permissions section (design-reference §08 §3 Section A). */
export const permissionsSettingsSchema = z.object({
  /**
   * Always-on baseline; the toggle renders as disabled/locked-ON pale blue and
   * cannot be turned off (design-reference §08: Default permissions).
   */
  defaultPermissions: z.literal(true).default(true),
  autoReview: z.boolean().default(true),
  fullAccess: z.boolean().default(true),
});
export type PermissionsSettings = z.infer<typeof permissionsSettingsSchema>;

/** General section (design-reference §08 §3 Section B). */
export const generalSectionSettingsSchema = z.object({
  /**
   * DS-06: the default is the app that owns the file, not a terminal. The
   * captured reference app opened files in a shell; Worksmith is for people who
   * do not have one, and the terminal it would open runs nothing anyway.
   * `'terminal'` remains a choice — it is only no longer the choice nobody made.
   */
  defaultFileOpenDestination: fileOpenDestinationSchema.default('default-app'),
  language: z.string().default('Auto detect'),
  showInMenuBar: z.boolean().default(true),
  bottomPanel: z.boolean().default(true),
  defaultTerminalLocation: terminalLocationSchema.default('bottom'),
  preventSleepWhileRunning: z.boolean().default(false),
  speed: speedSchema.default('standard'),
});
export type GeneralSectionSettings = z.infer<typeof generalSectionSettingsSchema>;

/** Composer section (design-reference §08 §3 Section C). */
export const composerSettingsSchema = z.object({
  showContextWindowUsage: z.boolean().default(false),
  sendShortcut: sendShortcutSchema.default('enter'),
  followUpBehavior: followUpBehaviorSchema.default('queue'),
});
export type ComposerSettings = z.infer<typeof composerSettingsSchema>;

/** Popout Window section (design-reference §08 §3 Section D). */
export const popoutWindowSettingsSchema = z.object({
  /** Global hotkey string, or null when unset ("Off"). */
  hotkey: z.string().nullable().default(null),
  defaultToProjectlessTask: z.boolean().default(false),
});
export type PopoutWindowSettings = z.infer<typeof popoutWindowSettingsSchema>;

/** Notifications section (design-reference §08 §3 Section E). */
export const notificationsSettingsSchema = z.object({
  turnCompletion: turnCompletionNotificationSchema.default('only-when-unfocused'),
  enablePermissionNotifications: z.boolean().default(true),
  enableQuestionNotifications: z.boolean().default(true),
  /**
   * Deliberate `notify_user` pings, bannered under the agent's own name. ON by
   * default — the tool exists so a watcher can speak up while the user is away
   * — but a discoverable display switch all the same: turning every OTHER
   * banner off while agent pings kept arriving would otherwise need a
   * hand-written `deny notify.user **` rule, which is a permission decision,
   * not a notification preference.
   */
  enableAgentPingNotifications: z.boolean().default(true),
});
export type NotificationsSettings = z.infer<typeof notificationsSettingsSchema>;

/** Main-process delivery capability; a failed native show is surfaced truthfully. */
export const notificationDeliveryStatusSchema = z.enum([
  'supported',
  'unsupported',
  'permission-denied',
]);
export type NotificationDeliveryStatus = z.infer<typeof notificationDeliveryStatusSchema>;

/** Non-sensitive destination retained when a native notification is clicked. */
export const notificationClickTargetSchema = z
  .object({
    runId: z.string().min(1).max(256),
    agentId: z.string().min(1).max(256),
    taskId: z.string().min(1).max(256),
  })
  .strict();
export type NotificationClickTarget = z.infer<typeof notificationClickTargetSchema>;

/** UI theme, separate from the captured General page but needed by the shell. */
export const themeSchema = z.enum(['light', 'dark']);
export type Theme = z.infer<typeof themeSchema>;

/** Full settings state honored by the in-memory store within a session. */
export const settingsSchema = z.object({
  permissionTier: permissionTierSchema.default('default'),
  theme: themeSchema.default('light'),
  /**
   * The one gate every developer-only surface reads (DS-06): the terminal strip
   * and its ⌥⌘J, the Settings rows about terminals, subagents, compaction and
   * context windows, the Advanced nav section, the chords for panes only a
   * developer opens, and the offline-fixture catalog in Apps.
   *
   * It sits at the top level beside `theme` rather than inside `general`
   * because it is not a General-page value — it is a claim about the whole app's
   * audience, and the shell and the desk read it without going near Settings.
   * OFF is the honest default: everything behind it is either a developer's
   * concept or, in the terminal's case, a control that does nothing at all.
   */
  showDeveloperTools: z.boolean().default(false),
  permissions: permissionsSettingsSchema.default({}),
  general: generalSectionSettingsSchema.default({}),
  composer: composerSettingsSchema.default({}),
  popoutWindow: popoutWindowSettingsSchema.default({}),
  notifications: notificationsSettingsSchema.default({}),
});
export type Settings = z.infer<typeof settingsSchema>;

/** Canonical default settings — the captured state of the reference app. */
export const defaultSettings: Settings = settingsSchema.parse({});
