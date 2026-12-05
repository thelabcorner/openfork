import type { CompatibleApi } from "./server-compat"
import { promptRevisionSourceFingerprint } from "./revision-draft"

type Revisor = CompatibleApi["promptRevisor"]
type ReviseInput = Parameters<Revisor["revise"]>[0]
type RevisionResult = Awaited<ReturnType<Revisor["revise"]>>

export type PromptRevisionOutcome =
  | { type: "result"; result: RevisionResult }
  | { type: "recovered"; artifactID: string }
  | { type: "error"; error: unknown }
  | { type: "cancelled" }

export type PromptRevisionOperation = {
  readonly key: string
  readonly directory: string
  readonly promptFingerprint: string
  readonly operationID: string
  readonly outcome: Promise<PromptRevisionOutcome>
  subscribe(listener: (outcome: PromptRevisionOutcome) => void): () => void
  cancel(): Promise<boolean>
}

export type PromptRevisionOperationInput = Omit<ReviseInput, "target" | "signal" | "operationID" | "location"> & {
  key: string
  directory: string
  promptFingerprint: string
  operationID: string
}

function waitForStatus(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener("abort", finish, { once: true })
  })
}

/**
 * A connection owns preparation and submission; a composer owns an observer.
 * A lost POST response is not a negative admission receipt. Reconcile the
 * exact operation, never repeat the POST or attach to a different generation.
 */
export function createPromptRevisionOperations(
  api: Revisor,
  fingerprint = promptRevisionSourceFingerprint,
  wait = waitForStatus,
) {
  const operations = new Map<string, PromptRevisionOperation>()
  function start(input: PromptRevisionOperationInput): PromptRevisionOperation | undefined {
    if (operations.has(input.key)) return undefined
    const { key, directory, promptFingerprint, operationID, ...payload } = input
    const transport = new AbortController()
    const listeners = new Set<(outcome: PromptRevisionOutcome) => void>()
    let dispatched = false
    let settled: PromptRevisionOutcome | undefined
    let cancellation: Promise<boolean> | undefined
    let resolveOutcome!: (value: PromptRevisionOutcome) => void
    const outcome = new Promise<PromptRevisionOutcome>((resolve) => { resolveOutcome = resolve })
    function settle(value: PromptRevisionOutcome) {
      if (settled) return
      settled = value
      if (operations.get(key) === operation) operations.delete(key)
      resolveOutcome(value)
      const subscribers = [...listeners]
      listeners.clear()
      for (const listener of subscribers) listener(value)
    }
    async function reconcile(error: unknown, sourceFingerprint: string): Promise<PromptRevisionOutcome> {
      let unknown = 0
      let observed = false
      // Core enforces a 60-minute execution budget. A dead server must not
      // retain an observer and its draft forever after that budget expires.
      const deadline = Date.now() + 65 * 60_000
      while (!transport.signal.aborted && Date.now() < deadline) {
        try {
          const signal = AbortSignal.any([transport.signal, AbortSignal.timeout(10_000)])
          const status = await api.runStatus({ kind: "prompt", key, operationID, signal })
          if (transport.signal.aborted) break
          if (status?.sourceFingerprint === sourceFingerprint) {
            if (status.state === "failed" && status.operationID === operationID)
              return { type: "error", error: new Error(status.message) }
            if (status.operationID === operationID) {
              if (status.state === "cancelled") return { type: "cancelled" }
              if (status.state === "completed" && status.artifactID)
                return { type: "recovered", artifactID: status.artifactID }
              if (status.state === "running") {
                observed = true
                unknown = 0
                await wait(1000, transport.signal)
                continue
              }
            }
          }
        } catch {
          // A failed observation is not a terminal receipt.
          if (observed) {
            await wait(1000, transport.signal)
            continue
          }
        }
        // Unknown admission or expired/restarted registry: do not start
        // another provider call. Return the original failure after bounded
        // observation; the ordinary durable mailbox still supports recovery.
        if (++unknown >= 3) return { type: "error", error }
        await wait(1000, transport.signal)
      }
      return transport.signal.aborted ? { type: "cancelled" } : { type: "error", error }
    }
    const operation: PromptRevisionOperation = {
      key, directory, promptFingerprint, operationID, outcome,
      subscribe(listener) {
        if (settled) {
          listener(settled)
          return () => {}
        }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      cancel() {
        if (cancellation) return cancellation
        if (settled) return Promise.resolve(false)
        if (!dispatched) {
          settle({ type: "cancelled" })
          transport.abort()
          return Promise.resolve(true)
        }
        const pending = (async () => {
          try {
            const confirmed = await api.cancel({ kind: "prompt", key, operationID })
            if (confirmed) {
              settle({ type: "cancelled" })
              transport.abort()
            }
            return confirmed
          } catch {
            return false
          }
        })()
        cancellation = pending
        void pending.then(() => { if (cancellation === pending) cancellation = undefined })
        return pending
      },
    }
    // Register synchronously, even before WebCrypto or transport admission.
    operations.set(key, operation)
    void Promise.resolve().then(async () => {
      let sourceFingerprint: string | undefined
      let result: PromptRevisionOutcome
      try {
        sourceFingerprint = await fingerprint({ directory, promptFingerprint })
        if (settled) return
        dispatched = true
        result = { type: "result", result: await api.revise({
          ...payload,
          target: { kind: "prompt", key, sourceFingerprint },
          location: { directory },
          operationID,
          signal: transport.signal,
        }) }
      } catch (error) {
        if (settled) return
        result = dispatched && sourceFingerprint !== undefined
          ? await reconcile(error, sourceFingerprint)
          : { type: "error", error }
      }
      // An acknowledged Stop wins over a concurrently arriving HTTP result;
      // an unconfirmed Stop never discards the result or aborts the transport.
      if (cancellation) await cancellation
      settle(result)
    }).catch((error) => settle({ type: "error", error }))
    return operation
  }
  return { start, find: (key: string) => operations.get(key) }
}

/** Detaching removes the subscriber immediately, even for an hours-long run. */
export function waitForPromptRevision(
  operation: PromptRevisionOperation,
  signal: AbortSignal,
): Promise<PromptRevisionOutcome | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    let unsubscribe = () => {}
    const detach = () => {
      signal.removeEventListener("abort", detach)
      unsubscribe()
      resolve(undefined)
    }
    signal.addEventListener("abort", detach, { once: true })
    unsubscribe = operation.subscribe((value) => {
      signal.removeEventListener("abort", detach)
      unsubscribe()
      resolve(value)
    })
  })
}