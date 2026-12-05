import { Effect } from "effect"

/**
 * Manual title regeneration has its own model identity. Reconstruct it from
 * persisted conversation/session state before asking Provider for any default.
 *
 * The fallback is a thunk deliberately: Provider.defaultModel() may enumerate
 * unrelated providers and initialize their credential-backed remote catalogs.
 * A failure from one of those catalogs must not block a retitle whose model
 * was already known.
 */
export function titleBaseModel<T, E, R>(input: {
  opening?: T
  session?: T
  explicit?: T
  fallback: () => Effect.Effect<T | undefined, E, R>
}): Effect.Effect<T | undefined, E, R> {
  const known = input.opening ?? input.session ?? input.explicit
  return known === undefined ? input.fallback() : Effect.succeed(known)
}
