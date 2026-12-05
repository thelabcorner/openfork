import type { Session, SessionGroupMember, SessionStatus } from "@opencode-ai/sdk/v2/client"
import type { Info as SessionTelemetryInfo } from "@opencode-ai/schema/session-telemetry"
import type { SessionGroupEntry } from "@/context/session-groups"
import { previewSparseSummary, type PreviewSummary } from "./session-preview-summary"

/**
 * A group preview describes the SessionGroup itself, never the currently
 * selected representative session. Scope is therefore an explicit identity,
 * not an inference from `currentSessionID` being absent.
 */
export type PreviewScope =
  | { kind: "group"; id: string }
  | { kind: "session"; id: string }
  | undefined

export function previewScopeOf(input: { groupID?: string; sessionID?: string }): PreviewScope {
  if (input.groupID) return { kind: "group", id: input.groupID }
  if (input.sessionID) return { kind: "session", id: input.sessionID }
  return undefined
}

export type GroupAllocation = {
  key: string
  label: string
  providerID: string
  modelID: string
  variant?: string
  count: number
}

export type GroupAggregate = {
  groupID: string
  /** Full authoritative membership, deduplicated by session ID. Archived
   * sessions remain members and are included here; navigation uses only the
   * non-archived subset. */
  memberCount: number
  navigableCount: number
  archivedCount: number
  summary: PreviewSummary
  /** Lifetime materialized `session` rows actually available to the client.
   * Coverage is reported explicitly instead of treating a missing row as 0. */
  coverage: { known: number; total: number; complete: boolean }
  cost?: number
  tokens?: {
    input: number
    output: number
    reasoning: number
    cacheRead: number
    cacheWrite: number
  }
  /** CURRENT model/provider allocation among covered sessions. This is not
   * historical per-model consumption: a session that changed model keeps its
   * lifetime cost attributed to the group, not to its newest model. */
  allocations: GroupAllocation[]
  hiddenAllocations: number
  /** Observed context peak from already-known telemetry, never a lifetime
   * usage figure and never a history scan. */
  peakContextPercent?: number
}

function contextPercent(value: SessionTelemetryInfo | undefined) {
  const context = value?.context
  const limit = context?.model.contextLimit
  if (!context || !limit || limit <= 0) return undefined
  const tokens = context.tokens
  const total = tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
  if (total <= 0) return undefined
  return Math.min(100, Math.round((total / limit) * 100))
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0)

/**
 * Derive one compact, bounded group projection from the authoritative roster
 * already owned by SessionGroups plus materialized session rows already in the
 * shared sync cache. It performs no requests, no transcript/part scans and no
 * per-member component subscriptions. Large rosters stay one linear pass over
 * plain data, reading only sparse status maps.
 */
export function buildGroupAggregate(input: {
  group: SessionGroupEntry
  peek: (id: string) => Session | undefined
  statuses: Readonly<Record<string, SessionStatus | undefined>>
  paused: Readonly<Record<string, boolean | undefined>>
  permissions: Readonly<Record<string, readonly unknown[] | undefined>>
  questions: Readonly<Record<string, readonly unknown[] | undefined>>
  telemetry?: (id: string) => SessionTelemetryInfo | undefined
  maxAllocations?: number
}): GroupAggregate {
  const { group, peek, telemetry } = input
  const seen = new Set<string>()
  const members: SessionGroupMember[] = []
  for (const member of group.sessions) {
    if (!member?.id || seen.has(member.id)) continue
    seen.add(member.id)
    members.push(member)
  }

  const weights = new Map<string, number>()
  let archivedCount = 0
  for (const member of members) {
    weights.set(member.id, 1)
    if (member.time?.archived != null) archivedCount += 1
  }
  const summary = previewSparseSummary({
    weights,
    statuses: input.statuses,
    paused: input.paused,
    permissions: input.permissions,
    questions: input.questions,
  })

  let known = 0
  let cost = 0
  let inputTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let cacheRead = 0
  let cacheWrite = 0
  let peakContextPercent: number | undefined
  const allocations = new Map<string, GroupAllocation>()

  for (const member of members) {
    const session = peek(member.id)
    if (!session) continue
    known += 1
    cost += count(session.cost)
    const tokens = session.tokens
    if (tokens) {
      inputTokens += count(tokens.input)
      outputTokens += count(tokens.output)
      reasoningTokens += count(tokens.reasoning)
      cacheRead += count(tokens.cache?.read)
      cacheWrite += count(tokens.cache?.write)
    }
    const model = session.model
    if (model) {
      const modelID = model.id.startsWith(`${model.providerID}/`)
        ? model.id.slice(model.providerID.length + 1)
        : model.id
      const key = [model.providerID, modelID, model.variant ?? ""].join(":")
      const existing = allocations.get(key)
      if (existing) existing.count += 1
      else
        allocations.set(key, {
          key,
          label: model.id,
          providerID: model.providerID,
          modelID,
          ...(model.variant ? { variant: model.variant } : {}),
          count: 1,
        })
    }
    if (telemetry) {
      const percent = contextPercent(telemetry(member.id))
      if (percent !== undefined && (peakContextPercent === undefined || percent > peakContextPercent))
        peakContextPercent = percent
    }
  }

  const limit = Math.max(1, input.maxAllocations ?? 3)
  const ranked = [...allocations.values()].sort((left, right) => right.count - left.count || left.key.localeCompare(right.key))
  return {
    groupID: group.id,
    memberCount: members.length,
    navigableCount: members.length - archivedCount,
    archivedCount,
    summary,
    coverage: { known, total: members.length, complete: members.length > 0 && known === members.length },
    ...(known > 0
      ? {
          cost,
          tokens: {
            input: inputTokens,
            output: outputTokens,
            reasoning: reasoningTokens,
            cacheRead,
            cacheWrite,
          },
        }
      : {}),
    allocations: ranked.slice(0, limit),
    hiddenAllocations: Math.max(0, ranked.length - limit),
    ...(peakContextPercent !== undefined ? { peakContextPercent } : {}),
  }
}

export function sameGroupAggregate(a: GroupAggregate | undefined, b: GroupAggregate | undefined) {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.groupID !== b.groupID ||
    a.memberCount !== b.memberCount ||
    a.navigableCount !== b.navigableCount ||
    a.archivedCount !== b.archivedCount ||
    a.summary.running !== b.summary.running ||
    a.summary.waiting !== b.summary.waiting ||
    a.coverage.known !== b.coverage.known ||
    a.coverage.total !== b.coverage.total ||
    a.cost !== b.cost ||
    a.peakContextPercent !== b.peakContextPercent ||
    a.hiddenAllocations !== b.hiddenAllocations ||
    a.allocations.length !== b.allocations.length
  )
    return false
  for (let i = 0; i < a.allocations.length; i++) {
    const left = a.allocations[i]
    const right = b.allocations[i]
    if (left.key !== right.key || left.count !== right.count) return false
  }
  if (
    a.tokens?.input !== b.tokens?.input ||
    a.tokens?.output !== b.tokens?.output ||
    a.tokens?.reasoning !== b.tokens?.reasoning ||
    a.tokens?.cacheRead !== b.tokens?.cacheRead ||
    a.tokens?.cacheWrite !== b.tokens?.cacheWrite
  )
    return false
  return true
}
