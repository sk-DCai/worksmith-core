import type { Agent } from './agent.js';
import type { AgentActivityModel, AgentModelActivity } from './agent-activity-model.js';
import type { AgentModelPin } from './agent-model-pin.js';
import type { InferenceSource } from './inference-source.js';
import type { WorkspaceDefaultPins } from './workspace-settings.js';

export interface AgentModelConfiguration {
  readonly sources: readonly Pick<InferenceSource, 'id' | 'providerId'>[];
  readonly pins: readonly AgentModelPin[];
  readonly workspaceDefaults: WorkspaceDefaultPins | null;
  readonly activityModels?: readonly AgentActivityModel[];
}

/** Configuration resolution never substitutes a disconnected or removed account. */
export function resolveAgentModel(
  agent: Pick<
    Agent,
    'id' | 'defaultProviderId' | 'defaultModelId' | 'defaultEffort' | 'modelFollowsDefault'
  >,
  configuration: AgentModelConfiguration,
  activity: AgentModelActivity | 'all-work'
) {
  const override = configuration.activityModels?.find(
    (row) => row.agentId === agent.id && row.activity === activity
  )?.selection;
  if (override) return override;
  const own = configuration.pins.find(
    (pin) => pin.agentId === agent.id && pin.capability === 'reasoning'
  );
  const pin = agent.modelFollowsDefault ? configuration.workspaceDefaults?.reasoning : own;
  if (pin) {
    const providerId =
      pin.sourceId === 'worksmith-managed'
        ? 'worksmith-managed'
        : (configuration.sources.find((source) => source.id === pin.sourceId)?.providerId ?? null);
    return {
      providerId,
      modelId: pin.modelId,
      effort: pin.effort,
      sourceId: pin.sourceId === 'worksmith-managed' ? null : pin.sourceId,
    };
  }
  return {
    providerId: agent.defaultProviderId,
    modelId: agent.defaultModelId,
    effort: agent.defaultEffort,
    sourceId: null,
  };
}
