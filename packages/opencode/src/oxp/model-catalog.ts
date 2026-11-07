import { Context, Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Node } from "@opencode-ai/core/effect/app-node"
import type { OxpRuntimeV1 } from "./runtime-v1"

export type Target = OxpRuntimeV1.Target

export type Model = {
  readonly providerID: string
  readonly providerName: string
  readonly modelID: string
  readonly name: string
  readonly family?: string
  readonly status: string
  readonly variants: readonly string[]
}

export type Snapshot = {
  readonly models: readonly Model[]
  /** Informational fallback only; cached catalog metadata never proves execution eligibility. */
  readonly degraded?: {
    readonly source: "models.dev-cache"
    readonly reason: "provider-runtime-unavailable"
    readonly failedStage?: "runtime-entry" | "provider-enumeration"
  }
}

/**
 * Safe diagnostic for a failed native catalog with no usable cache fallback.
 * Raw provider/transport exceptions must not cross the OXP external boundary:
 * they may include URLs, account identity, headers or credential data.
 */
export class Unavailable extends Error {
  override readonly name = "OxpModelCatalogUnavailable"
  constructor(
    readonly failedStage: "runtime-entry" | "provider-enumeration",
    readonly cacheState: "empty" | "read-failed",
  ) {
    super("Native model catalog unavailable; cached model metadata " + (cacheState === "empty" ? "is empty" : "could not be read"))
  }
}

export interface Interface {
  readonly list: (target: Target) => Effect.Effect<Snapshot, Error>
}

export class Service extends Context.Service<Service, Interface>()(
  "@opencode/OxpModelCatalog",
) {}

/** Tier-2 workspace model-catalog port. Production binds the lazy V1 adapter. */
export const node = LayerNode.unbound(Service, Node.tags.values.global)

export * as OxpModelCatalog from "./model-catalog"