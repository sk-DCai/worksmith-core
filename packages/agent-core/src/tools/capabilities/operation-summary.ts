import { redactSensitive } from '../../memory/redact-sensitive.js';
import { echoToolArgument } from '../fs/summaries.js';

/** Echo only reviewed operation fields. Never serialize an app's arbitrary argument object. */
export function connectedOperationSummary(capability: string, input: unknown): string | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const args = input as Record<string, unknown>;
  const text = (...keys: string[]) => {
    const value = keys
      .map((key) => args[key])
      .find((value) => typeof value === 'string' && value.trim());
    return typeof value === 'string' ? echoToolArgument(redactSensitive(value), 96) : null;
  };
  if (capability === 'composio/GOOGLEDRIVE_CREATE_FILE') {
    const name = text('name', 'file_name', 'folder_name', 'title');
    const parent = text('parent_folder_name', 'parent_folder', 'folder_id', 'parent_id');
    const parents = Array.isArray(args.parents) ? args.parents : [];
    const destination =
      parent ??
      (typeof parents[0] === 'string' ? echoToolArgument(redactSensitive(parents[0]), 96) : null);
    const folder =
      args.mime_type === 'application/vnd.google-apps.folder' ||
      args.mimeType === 'application/vnd.google-apps.folder';
    return `Create ${folder ? 'folder' : 'file'}${name ? ` “${name}”` : ''} in ${destination ? `Google Drive folder “${destination}”` : 'Google Drive (destination not specified)'}.`;
  }
  return null;
}
