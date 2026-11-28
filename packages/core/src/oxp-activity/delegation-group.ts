import { createHash } from "node:crypto"

/**
 * Canonical navigation ownership for workers created by an external OXP session.
 *
 * OXP ingress supplies an already pseudonymized conversation reference; the
 * display title is never part of identity. Raw ChatGPT conversation identifiers
 * are never persisted in SessionGroup. This is a pure domain projection, not a
 * Session or permission principal, and cannot confer delegation authority.
 */
export interface Origin {
  readonly principalRef: string
  readonly rootRef: string
  readonly workerTitle?: string
  readonly parentSession?: {
    readonly ref: string
    readonly title?: string
  }
}

/** Old transport defaults are not user/model-authored navigation titles. */
export function isSyntheticDelegationTitle(value: string | undefined): boolean {
  return /^(?:oxp\s+delegated\s+(?:workers?|batch)|oxp\s+session)$/i.test(value?.trim() ?? "")
}

export function meaningfulDelegationTitle(value: string | undefined): string | undefined {
  const title = value?.trim()
  return title && !isSyntheticDelegationTitle(title) ? title : undefined
}

/**
 * Return no group when ingress has no conversation correlation. An unrelated
 * connector/root is not a logical parent of every worker launched within it.
 * Such workers stay independently visible and retain their native ownership.
 */
export function delegatedWorkerGroup(input: Origin) {
  if (!input.parentSession) return undefined
  const sourceTitle = meaningfulDelegationTitle(input.parentSession.title)
  const name = sourceTitle ?? meaningfulDelegationTitle(input.workerTitle)
  if (!name) return undefined
  const ownerRef = `oxp-session:${input.principalRef}:${input.parentSession.ref}`
  return {
    id: "grp_oxp_" + createHash("sha256").update(ownerRef).digest("hex"),
    ownerRef,
    name,
    // A missing or synthetic source title must not overwrite a known name.
    authoritativeTitle: sourceTitle !== undefined,
  }
}
