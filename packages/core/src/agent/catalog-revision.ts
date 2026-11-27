/**
 * Process-global revision fence for the Tier-2 agent catalog.
 *
 * The catalog is a location-scoped LayerMap whose configuration is captured
 * when the catalog layer is built. Configuration mutations therefore cannot
 * rely on the LayerMap's idle TTL to make a picker truthful. The producer that
 * owns the mutation (the V1 config service, after a changed write) bumps this
 * revision; the catalog map includes the revision in its cache key, so the next
 * demand rebuilds from fresh configuration.
 *
 * This is deliberately only a scalar fence: it owns no configuration, catalog,
 * or persistence, and it never crosses a location boundary. A bump invalidates
 * every location's cached catalog on next demand, which is correct for a
 * process-global config write and bounded to one rebuild per location.
 */
export * as AgentCatalogRevision from "./catalog-revision"

let revision = 0

export function current(): number {
  return revision
}

export function bump(): void {
  revision += 1
}
