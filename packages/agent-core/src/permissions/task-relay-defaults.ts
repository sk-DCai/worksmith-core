import type { TaskRelayPermissionKey } from '../tools/delegation/task-relay-port.js';

/** The relay tools' keys (L1-4): allowed by default, never broadened, never "always allowed". */
export const TASK_RELAY_PERMISSION_KEYS: readonly TaskRelayPermissionKey[] = [
  'task.status',
  'task.message',
  'task.stop',
];

/**
 * Talking to this conversation's OWN task agents allows, on `a2a.message`'s
 * reasoning one step stronger: the target is work this chat already started,
 * proven on the delegation ledger by the port (CL-257), so checking on it,
 * adding to its instructions or stopping it confers no authority the task did
 * not already have. A card in front of "how is it going?" would be consent
 * fatigue for nothing. Stated rather than left to the evaluator's `ask`
 * fallthrough (CL-182), so a user's `deny task.stop **` in a later layer still
 * wins. These rules ship in the same change as the ledger check, never before.
 */
export function taskRelayDefaultRules<Id>(ruleId: (layer: 'defaults', key: string) => Id) {
  return TASK_RELAY_PERMISSION_KEYS.map((key) => ({
    id: ruleId('defaults', key),
    permission: key,
    pattern: '**',
    action: 'allow' as const,
  }));
}
