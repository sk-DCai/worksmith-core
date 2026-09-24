/** Fixed app-authored copy; never reflect registry exception messages to the user. */
export const DELEGATION_UPGRADE_RESTART_MESSAGE =
  'This task agent was started before folder and approval scope was frozen. Restart the task agent.';

export class DelegationUpgradeRefusal extends Error {
  public readonly kind = 'tool_registry_failed' as const;
  public constructor() {
    super(DELEGATION_UPGRADE_RESTART_MESSAGE);
    this.name = 'DelegationUpgradeRefusal';
  }
}
