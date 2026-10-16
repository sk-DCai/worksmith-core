import { z } from 'zod';

/** Invalidation, never a state patch: re-read apps.listConnections on receipt. */
export const APP_CONNECTIONS_CHANGED_EVENT_CHANNEL = 'apps:connectionsChanged';
export const appConnectionsChangedEventSchema = z.object({}).strict();
