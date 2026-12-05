import type { NormalizedProviderListResponse } from "@opencode-ai/session-ui/context"

const emptyProviderCatalog: NormalizedProviderListResponse = { all: new Map(), connected: [], default: {} }

type DirectoryCatalog = {
  ready: boolean
  providers: NormalizedProviderListResponse
}

type ProviderCatalogInput =
  | {
      explicit: true
      directory?: string
      catalog?: DirectoryCatalog
    }
  | {
      explicit: false
      directory?: string
      catalog?: DirectoryCatalog
      global: NormalizedProviderListResponse
    }

export function selectProviderCatalog(
  input: ProviderCatalogInput,
  previous?: NormalizedProviderListResponse,
) {
  if (input.directory) {
    if (input.catalog?.ready) return input.catalog.providers
    // Stale-while-revalidate across a project switch. The directory key
    // changes before the new directory's scoped query resolves, and returning
    // the empty loading catalog makes the picker flash empty. Only an
    // explicitly located ready catalog is ever retained, so this never
    // substitutes directory-less/global provider data for a workspace.
    if (previous) return previous
  }
  if (input.explicit) return emptyProviderCatalog
  return input.global
}

// The last authoritative catalog per server connection. A project switch
// remounts the directory-scoped UI tree (including its ModelsProvider), so
// retaining this inside one hook instance would still flash empty after the
// remount. Server-connection identity scopes the cache without introducing a
// directory-less/global provider query.
const retainedProviderCatalogs = new WeakMap<object, NormalizedProviderListResponse>()

/**
 * Selects directory-scoped catalogs for one consumer. The last authoritative
 * explicitly-located catalog is shared per server connection and keeps
 * rendering while the selected directory is unresolved. The underlying query
 * remains directory-scoped.
 */
export function createProviderCatalogSelector(scope: () => object) {
  return {
    select(input: ProviderCatalogInput) {
      const connection = scope()
      const selected = selectProviderCatalog(input, retainedProviderCatalogs.get(connection))
      if (input.directory && input.catalog?.ready) {
        retainedProviderCatalogs.set(connection, input.catalog.providers)
      }
      return selected
    },
  }
}

export function resolveDefaultModel(
  current: NormalizedProviderListResponse["defaultModel"],
  legacy: string | undefined,
) {
  if (current !== undefined) return current ?? undefined
  if (!legacy) return undefined
  const [providerID, modelID] = legacy.split("/")
  return { providerID, modelID }
}
