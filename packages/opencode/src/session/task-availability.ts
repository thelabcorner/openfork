import { Effect } from "effect"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { Agent as AgentContract } from "@opencode-ai/schema/agent"
import { Permission } from "@/permission"
import type { Session } from "./session"
import type { SessionID } from "./schema"

/** The same lineage calculation is used by Task execution and discovery. */
export const sessionDepth = Effect.fn("TaskAvailability.sessionDepth")(function* (
  sessions: Pick<Session.Interface, "get">,
  parent: Session.Info,
) {
  let depth = 0
  let current = parent
  const visited = new Set<SessionID>([parent.id])
  while (current.parentID && depth < 64 && !visited.has(current.parentID)) {
    visited.add(current.parentID)
    depth++
    current = yield* sessions.get(current.parentID)
  }
  return depth
})

/** Coarse entry restrictions, not a substitute for exact target authorization. */
export function entryRestriction(
  ruleset: PermissionV1.Ruleset,
  turnTools?: Record<string, boolean>,
): string | undefined {
  if (turnTools?.task === false) return "Task is disabled for this turn."
  if (Permission.disabled(["task"], ruleset).has("task") ||
      Permission.evaluate("task", "*", ruleset).action === "deny") {
    return "Effective session permissions restrict Task delegation."
  }
}

export const restriction = Effect.fn("TaskAvailability.restriction")(function* (input: {
  ruleset: PermissionV1.Ruleset
  turnTools?: Record<string, boolean>
  session: Session.Info
  sessions: Pick<Session.Interface, "get">
  maxDepth: number
}) {
  const entry = entryRestriction(input.ruleset, input.turnTools)
  if (entry) return entry
  if (SessionMetadataOwnership.hasWorkerDelegationOrigin(input.session.metadata)) {
    const origin = SessionMetadataOwnership.workerDelegation(input.session.metadata)
    if (!origin?.nestedDelegation) return "This delegated worker is not authorized to spawn nested Tasks."
  }
  const depth = yield* sessionDepth(input.sessions, input.session)
  if (depth >= input.maxDepth) return `Task delegation depth limit reached (${input.maxDepth}).`
  return undefined
})

export function mentionInstruction(name: string, reason?: string, source = "user"): string {
  const blocked = reason ?? (AgentContract.isSpecialAgentID(name)
    ? "This is a host-owned special agent, not an ordinary Task target."
    : undefined)
  if (blocked) {
    return `The ${source} mentioned @${name}, but ${blocked} Do not try alternate invocation routes. Continue with eligible tools or explain the restriction.`
  }
  return `The ${source} requested delegation to @${name}. If Task is exposed and the target is authorized, generate a standalone prompt and use task with subagent_type="${name}". If the host reports a restriction, report it rather than rediscovering or rerouting the tool.`
}