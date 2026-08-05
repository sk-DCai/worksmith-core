import type { ModelCatalogEntry } from './model-catalog.js';
import type { ProviderRegistry } from './provider.js';

/**
 * True when a discovered local identity cannot be routed safely yet because its
 * model id is also owned by a curated non-local catalog row. Runtime capability
 * metadata is still keyed by model id, so every surface must refuse this pair
 * until that internal boundary becomes provider-aware.
 */
export function localModelIdCollidesWithCloudCatalog(
  providerId: string,
  modelId: string,
  catalog: readonly Pick<ModelCatalogEntry, 'providerId' | 'modelId'>[],
  registry: ProviderRegistry
): boolean {
  const localProviderIds = new Set(
    registry.filter((provider) => provider.localOnly).map((provider) => provider.id)
  );
  if (!localProviderIds.has(providerId)) return false;
  return catalog.some(
    (entry) => !localProviderIds.has(entry.providerId) && entry.modelId === modelId
  );
}
