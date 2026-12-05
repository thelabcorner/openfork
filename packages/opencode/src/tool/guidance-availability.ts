import { Effect } from "effect"
import { Permission } from "@/permission"
import type * as Tool from "./tool"

/**
 * Tool-choice guidance is not authorization. Only recommend an actual
 * model-facing capability, and never route toward a known denied tool.
 * The destination still performs its own admission and permission checks.
 */
export function canRecommendNative(ctx: Tool.Context, id: string) {
  return Effect.gen(function* () {
    if (!ctx.captureCapabilities || !ctx.permissionRuleset) return false
    if (Permission.evaluate(id, "*", ctx.permissionRuleset).action === "deny") return false
    if (id === "github" && Permission.evaluate("tool", "*", ctx.permissionRuleset).action === "deny") return false
    const inventory = yield* ctx.captureCapabilities()
    const entry = inventory.entries.find(
      (candidate) =>
        candidate.identity.ref === `native:${id}` &&
        (candidate.kind === "native" || candidate.kind === "lazy") &&
        !candidate.diagnostic,
    )
    if (!entry) return false
    if (entry.availability && !entry.availability.direct && !entry.availability.broker) return false
    if (entry.kind === "lazy" && Permission.evaluate("tool", "*", ctx.permissionRuleset).action === "deny") return false
    return true
  })
}