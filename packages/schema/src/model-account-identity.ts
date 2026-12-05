/**
 * The transport identity used by providers which expose one model per account.
 *
 * This module intentionally has no renderer or server dependencies. Both sides
 * of the application use it so account suffix parsing cannot drift.
 */

export type AccountModelProvider = {
  id: string
  accountPrefix: string
  aliasMarkers?: readonly string[]
}

export type AccountModelParts = {
  baseModelID: string
  accountID?: string
}

export const ACCOUNT_MODEL_PROVIDERS: readonly AccountModelProvider[] = [
  { id: "workbuddy", accountPrefix: "wb-", aliasMarkers: ["#ctx-"] },
  { id: "opencode", accountPrefix: "zen-", aliasMarkers: [] },
  { id: "opencode-go", accountPrefix: "zen-", aliasMarkers: [] },
]

/**
 * Split only a known account suffix. Model ids may contain `@` for unrelated
 * purposes, so an arbitrary last-at-sign is not an account boundary.
 */
export function splitAccountModelID(
  modelID: string,
  providers: readonly AccountModelProvider[] = ACCOUNT_MODEL_PROVIDERS,
): AccountModelParts {
  for (const provider of providers) {
    const marker = `@${provider.accountPrefix}`
    const separator = modelID.lastIndexOf(marker)
    if (separator <= 0) continue

    const accountID = modelID.slice(separator + 1)
    // `foo@wb-` is a malformed suffix, not a qualified model id.
    if (accountID.length <= provider.accountPrefix.length || accountID.includes("@")) continue
    return { baseModelID: modelID.slice(0, separator), accountID }
  }
  return { baseModelID: modelID }
}

export function joinAccountModelID(baseModelID: string, accountID?: string): string {
  return accountID ? `${baseModelID}@${accountID}` : baseModelID
}

export function isAccountQualified(
  modelID: string,
  providers: readonly AccountModelProvider[] = ACCOUNT_MODEL_PROVIDERS,
): boolean {
  return splitAccountModelID(modelID, providers).accountID !== undefined
}

export function baseModelID(
  modelID: string,
  providers: readonly AccountModelProvider[] = ACCOUNT_MODEL_PROVIDERS,
): string {
  return splitAccountModelID(modelID, providers).baseModelID
}

export type ModelIdentityParts = {
  /** Truly bare catalog id: no `@account` suffix and no `#ctx-<n>` alias. */
  baseModelID: string
  accountID?: string
  /** Context-window token count when a valid `#ctx-<n>` alias was present. */
  contextWindowTokens?: number
  aliasMarker?: string
}

/**
 * Strip every transport decoration from a model id: the `@<prefix>...` account
 * suffix and any provider-declared context alias (`#ctx-<n>` for WorkBuddy).
 *
 * `splitAccountModelID` deliberately keeps the context alias in `baseModelID`
 * because the runtime catalog mints alias entries as distinct identities. That
 * is correct for routing, but wrong for pricing/identity matching: the same
 * model at a different context window has the same per-token rate, and a
 * decorated usage id must resolve to its priced bare sibling. This helper is
 * that canonical "bare identity" view and finally wires the previously-dead
 * `aliasMarkers` field. It is browser-safe and shared by app and server.
 */
export function stripModelDecorations(
  modelID: string,
  providers: readonly AccountModelProvider[] = ACCOUNT_MODEL_PROVIDERS,
): ModelIdentityParts {
  const split = splitAccountModelID(modelID, providers)
  let base = split.baseModelID
  let contextWindowTokens: number | undefined
  let aliasMarker: string | undefined

  const accountProvider = split.accountID
    ? providers.find((provider) => split.accountID!.startsWith(provider.accountPrefix))
    : undefined
  // When no account suffix matched, try every provider's declared markers.
  // Each marker is provider-specific (`#ctx-`), so a universal strip cannot
  // collide with an unrelated provider's model id.
  const candidates = accountProvider ? [accountProvider] : providers
  for (const provider of candidates) {
    for (const marker of provider.aliasMarkers ?? []) {
      const at = base.lastIndexOf(marker)
      if (at <= 0) continue
      const digits = base.slice(at + marker.length)
      // Match decodeWorkBuddyContextModel's validation: only a positive safe
      // integer is a real context alias, never arbitrary trailing text.
      if (!/^\d+$/.test(digits)) continue
      const tokens = Number(digits)
      if (!Number.isSafeInteger(tokens) || tokens <= 0) continue
      contextWindowTokens = tokens
      aliasMarker = marker
      base = base.slice(0, at)
      break
    }
    if (aliasMarker) break
  }

  return {
    baseModelID: base,
    ...(split.accountID ? { accountID: split.accountID } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(aliasMarker ? { aliasMarker } : {}),
  }
}

/** Bare catalog id used as the canonical key for pricing and identity matching. */
export function barePricingModelID(
  modelID: string,
  providers: readonly AccountModelProvider[] = ACCOUNT_MODEL_PROVIDERS,
): string {
  return stripModelDecorations(modelID, providers).baseModelID
}
