import type { SessionSupervisionGetResponse } from "@opencode-ai/sdk/v2/client"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { createEffect, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { useServerSDK } from "./server-sdk"

export type SupervisionStatus = SessionSupervisionGetResponse
export type SupervisionAction = "enable" | "disable" | "repair"
export type SupervisionMutationResult = { outcome: "applied" | "already"; refreshed: boolean }

export function acceptSupervisionProjection(
  current: SupervisionStatus | null | undefined,
  incoming: SupervisionStatus,
) {
  if (!current) return true
  const currentRevision = current.pair?.revision ?? -1
  const incomingRevision = incoming.pair?.revision ?? -1
  if (incomingRevision !== currentRevision) return incomingRevision > currentRevision
  return (incoming.pair?.updatedAt ?? 0) >= (current.pair?.updatedAt ?? 0)
}

/**
 * Lightweight projection cache for the durable server-owned supervision status.
 *
 * The generated SDK is the transport authority. Reads are Tier-1 durable
 * projections only: no workspace bootstrap or per-delta polling.
 * Coalesced GETs are scoped to the server; settled-turn events and local
 * mutations request a fresh projection.
 */
export const { use: useSupervision, provider: SupervisionProvider } = createSimpleContext({
  name: "Supervision",
  init: () => {
    const serverSDK = useServerSDK()
    const [state, setState] = createStore({
      bySession: {} as Record<string, SupervisionStatus | null | undefined>,
    })
    const inflight = new Map<string, Promise<boolean>>()

    // Generated OpenAPI grouping places the supervision resource on the
    // Session2 accessor, not the root client (see sdk.gen.ts Session2).
    const api = () => serverSDK().client.session.supervision

    const cacheKey = (sessionID: string) => JSON.stringify([serverSDK().scope, serverSDK().url, sessionID])
    const refresh = (sessionID: string, afterMutation = false): Promise<boolean> => {
      const key = cacheKey(sessionID)
      const owner = serverSDK()
      const existing = inflight.get(key)
      if (existing) return afterMutation ? existing.then(() => serverSDK() === owner ? refresh(sessionID) : false) : existing
      const baselineAtStart = state.bySession[key]
      const revisionAtStart = baselineAtStart?.pair?.revision
      const updatedAtStart = baselineAtStart?.pair?.updatedAt
      const wasNullAtStart = baselineAtStart === null
      const request = api()
        .get({ sessionID }, { throwOnError: true })
        .then((response) => {
          const value = (response.data ?? null) as SupervisionStatus | null
          if (serverSDK() !== owner || (value && value.workerSessionID !== sessionID)) return false
          const current = state.bySession[key]
          const projectionAdvanced =
            current?.pair?.revision !== revisionAtStart ||
            current?.pair?.updatedAt !== updatedAtStart ||
            (current === null) !== wasNullAtStart
          if (value === null) {
            if (!projectionAdvanced) setState("bySession", key, null)
            return false
          } else if (!projectionAdvanced || !current || acceptSupervisionProjection(current, value)) {
            setState("bySession", key, value)
            return true
          }
          return false
        })
        .catch(() => {
          // Older sidecars do not expose this feature yet; keep the shelf inert.
          if (serverSDK() === owner && state.bySession[key] === undefined) setState("bySession", key, null)
          return false
        })
        .finally(() => inflight.delete(key))
      inflight.set(key, request)
      return request
    }

    // Unlike the passive cache, this deliberately performs a fresh,
    // error-propagating GET. A user action must never use an old revision,
    // treat a swallowed network error as success, or silently retry a POST.
    const inspect = async (sessionID: string): Promise<SupervisionStatus> => {
      const owner = serverSDK()
      const key = cacheKey(sessionID)
      const response = await owner.client.session.supervision.get({ sessionID }, { throwOnError: true })
      const value = response.data
      if (!value || value.workerSessionID !== sessionID || serverSDK() !== owner)
        throw new Error("Supervision status could not be verified against the selected server")
      const current = state.bySession[key]
      if (!current || acceptSupervisionProjection(current, value)) setState("bySession", key, value)
      return value
    }

    createEffect(() => {
      const unsubscribe = serverSDK().event.listen((envelope) => {
        const event = envelope.details as {
          type: string
          properties?: { sessionID?: string; status?: { type?: string } }
        }
        if (event.type === "session.supervision.changed" || event.type === "session.idle" ||
          (event.type === "session.status" && event.properties?.status?.type === "idle")) {
          const sessionID = event.properties?.sessionID
          if (sessionID && state.bySession[cacheKey(sessionID)] !== undefined) void refresh(sessionID, true)
        }
      })
      onCleanup(unsubscribe)
    })

    const mutate = async (
      sessionID: string,
      action: SupervisionAction,
      input?: { policy?: { providerID: string; modelID: string; accountID?: string }; consent?: { dataSharing: boolean }; allowCrossRoute?: boolean },
    ): Promise<SupervisionMutationResult> => {
      const owner = serverSDK()
      const current = await inspect(sessionID)
      if (serverSDK() !== owner) throw new Error("Supervision server changed during control operation")
      if ((action === "enable" && current.enabled) ||
        (action === "disable" && !current.enabled) ||
        (action === "repair" && current.enabled && !!current.pair?.auditorSessionID))
        return { outcome: "already", refreshed: true }
      if (action === "repair" && !current.enabled)
        throw new Error("Supervision must be enabled before repairing the reviewer")
      const model = input?.policy ?? { providerID: "opencode-go", modelID: "" }
      // A UI checkbox alone is not authorization: both matching backend
      // policy and the explicit sharing-consent bit are required.
      if (action === "enable" && input?.allowCrossRoute && input.consent?.dataSharing !== true)
        throw new Error("Cross-route review requires explicit data sharing consent")
      const expectedRevision = current.pair?.revision ?? 0
      const client = owner.client.session.supervision
      let applied
      try {
        if (action === "disable") {
          applied = (await client.disable({ sessionID, expectedRevision }, { throwOnError: true })).data
        } else if (action === "repair") {
          applied = (await client.repair({ sessionID, expectedRevision }, { throwOnError: true })).data
        } else {
          applied = (await client.enable({
            sessionID,
            policy: { tier: "guidance", model: { ...model }, allowCrossRoute: input?.allowCrossRoute === true },
            expectedRevision,
            consent: { experimentalOptIn: true, dataSharing: input?.consent?.dataSharing ?? false },
          }, { throwOnError: true })).data
        }
      } catch (error) {
        // The backend may have committed the pair but failed to return an
        // acknowledgement. Reconcile with one read; never replay the action.
        if (serverSDK() === owner) await inspect(sessionID).catch(() => undefined)
        throw error
      }
      if (!applied || applied.workerSessionID !== sessionID ||
        applied.enabled !== (action !== "disable") ||
        applied.revision < expectedRevision ||
        serverSDK() !== owner)
        throw new Error("Supervision control outcome is not confirmed by a matching server receipt")
      // The POST receipt is authoritative even if the following GET fails.
      // Project its durable facts, but NEVER invent a live reviewer/coverage
      // or carry a previous epoch's completion claim forward.
      const provisional: SupervisionStatus = {
        ...current,
        pair: applied,
        enabled: applied.enabled,
        phase: !applied.enabled ? "disabled" : applied.auditorSessionID ? "starting" : "degraded",
        blocked: applied.enabled && !applied.auditorSessionID ? "auditor_not_provisioned" : null,
        latestDisposition: null, coverage: null, cursor: null,
      }
      delete provisional.completion
      setState("bySession", cacheKey(sessionID), provisional)
      const observed = await inspect(sessionID).catch(() => undefined)
      return {
        outcome: "applied",
        refreshed: !!observed && observed.pair?.revision === applied.revision &&
          observed.pair?.epoch === applied.epoch && observed.enabled === applied.enabled,
      }
    }

    return {
      status(sessionID: string) {
        const key = cacheKey(sessionID)
        if (state.bySession[key] === undefined) void refresh(sessionID)
        return state.bySession[key]
      },
      refresh,
      inspect,
      mutate,
    }
  },
})
