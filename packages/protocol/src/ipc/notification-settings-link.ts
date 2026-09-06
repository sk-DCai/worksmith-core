/**
 * The one renderer→main invoke that may open the OS pane where notifications
 * are turned on for this app (audit WS-33).
 *
 * A NARROW BRIDGE RATHER THAN A CHANNEL. It is not in `channelMap` for the
 * reason the transcript link opener is not either: its request is nothing at
 * all, and adding a fifth `shell.*` entry there tips the composed map past the
 * compiler's declaration-serialization limit (TS7056, already worked around
 * twice in `channel-map.ts`).
 *
 * IT TAKES NO PAYLOAD, AND THAT IS THE POINT. The destination is a constant in
 * main. This is the only place the app hands the OS a non-`https` URL, and a
 * parameter here would be a renderer-controlled `open` on the user's machine.
 */
export const NOTIFICATION_SETTINGS_CHANNEL = 'worksmith-shell:open-notification-settings';

/**
 * macOS's Notifications pane. `x-apple.systempreferences:` is the documented
 * scheme for deep-linking System Settings; the bundle is not named, so the pane
 * opens on the list and the app is one row in it — which is also why this is
 * offered as "Open System Settings" rather than as a promise about what will
 * already be selected when it opens.
 */
export const MACOS_NOTIFICATION_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.notifications';
