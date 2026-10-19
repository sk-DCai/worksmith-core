import { describe, expect, it } from 'vitest';
import { connectedOperationSummary } from '../operation-summary.js';

describe('Drive approval operation summaries', () => {
  it('states the folder name and destination without copying contents or credentials', () => {
    expect(
      connectedOperationSummary('composio/GOOGLEDRIVE_CREATE_FILE', {
        name: 'Invoices',
        mime_type: 'application/vnd.google-apps.folder',
        parents: ['Finance'],
        access_token: 'private-secret',
        content: 'private document text',
      })
    ).toBe('Create folder “Invoices” in Google Drive folder “Finance”.');
  });
  it('redacts secrets before truncation, bounds text and flattens control characters', () => {
    const summary = connectedOperationSummary('composio/GOOGLEDRIVE_CREATE_FILE', {
      name: `password=secret-credential\n${'a'.repeat(300)}`,
      parent_folder: 'root\u0000folder',
    });
    expect(summary).not.toContain('secret-credential');
    expect([...(summary ?? '')].some((char) => char.charCodeAt(0) < 32)).toBe(false);
    expect(summary?.length).toBeLessThan(270);
  });
  it('does not claim an unspecified destination is the root and ignores unreviewed operations', () => {
    expect(
      connectedOperationSummary('composio/GOOGLEDRIVE_CREATE_FILE', { name: 'report' })
    ).toContain('destination not specified');
    expect(connectedOperationSummary('other/CREATE_FILE', { name: 'report' })).toBeNull();
  });
});
