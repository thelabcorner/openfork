import type { RuntimeCredentials, RuntimeEndpoint, RuntimeHealthReport } from "./types.ts"

/**
 * Bootstrap-free health routes, most-preferred first.
 *
 * `packages/desktop/AGENTS.md` requires startup/pairing/liveness probes to use
 * bootstrap-free `/global/*` (Tier 0/1) surfaces and to never probe an
 * instance-scoped route. `/global/health` is therefore tried before `/api/health`,
 * and neither route can materialize a workspace `Instance`.
 */
export const RUNTIME_HEALTH_ROUTES = ["/global/health", "/api/health"] as const

const PROBE_TIMEOUT_MS = 3_000

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`
}

export type RuntimeProbeOptions = {
  signal?: AbortSignal
  timeoutMs?: number
  fetchImpl?: typeof fetch
  now?: () => number
  routes?: readonly string[]
}

/**
 * Probe the runtime's loopback listener.
 *
 * Resolves to a report that carries latency and a boolean and deliberately
 * carries no URL: callers in Electron main may log or forward the result, and a
 * loopback URL in a report is exactly the value spec §4 forbids reaching a
 * renderer.
 */
export async function probeRuntimeHealth(
  endpoint: RuntimeEndpoint,
  credentials: RuntimeCredentials,
  options: RuntimeProbeOptions = {},
): Promise<RuntimeHealthReport> {
  const now = options.now ?? Date.now
  const doFetch = options.fetchImpl ?? fetch
  const routes = options.routes ?? RUNTIME_HEALTH_ROUTES
  const startedAt = now()
  const finish = (report: Omit<RuntimeHealthReport, "latencyMs" | "checkedAt">): RuntimeHealthReport => {
    const at = now()
    return { ...report, latencyMs: Math.max(0, at - startedAt), checkedAt: new Date(at).toISOString() }
  }

  let origin: URL | undefined
  try {
    origin = new URL(endpoint.origin)
  } catch {
    return finish({ healthy: false, route: null, status: null, error: "invalid endpoint origin" })
  }

  const headers = new Headers({ accept: "application/json" })
  headers.set("authorization", basicAuth(credentials.username ?? "opencode", credentials.password))

  let lastError: string | undefined
  for (const route of routes) {
    if (options.signal?.aborted) {
      return finish({ healthy: false, route: null, status: null, error: "aborted" })
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    try {
      const response = await doFetch(new URL(route, origin), { method: "GET", headers, signal })
      if (!response.ok) {
        // Drain so a keep-alive socket is not held open by a failed health check.
        await response.body?.cancel().catch(() => undefined)
        lastError = `status ${response.status}`
        continue
      }
      // `/global/health` answers `{ healthy: true }`. Inspect the payload before
      // draining the original body: cancelling first makes clone().json() fail
      // and would erase an explicit `{ healthy: false }` into the status-only
      // compatibility path below.
      const healthy = await readHealthyFlag(response)
      await response.body?.cancel().catch(() => undefined)
      // Fail closed when the field is present and false; tolerate its absence on
      // routes that only signal via status, which OpenFork Desktop already uses.
      if (healthy === false) {
        lastError = "unhealthy payload"
        continue
      }
      return finish({ healthy: true, route, status: response.status })
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  return finish({ healthy: false, route: null, status: null, error: lastError ?? "probe failed" })
}

async function readHealthyFlag(response: Response): Promise<boolean | undefined> {
  try {
    const body = (await response.clone().json()) as { healthy?: unknown }
    return typeof body?.healthy === "boolean" ? body.healthy : undefined
  } catch {
    return undefined
  }
}

export type WaitForHealthOptions = {
  signal?: AbortSignal
  timeoutMs?: number
  intervalMs?: number
  probe?: () => Promise<boolean>
  fetchImpl?: typeof fetch
}

/**
 * Poll until the listener answers, or the process exits first.
 *
 * `Promise.race` does not cancel its loser, so the retry loop is explicitly
 * aborted on the way out; otherwise a dead runtime leaves a permanent poll
 * timer behind. This mirrors `packages/desktop/src/main/server-health.ts`.
 */
export async function waitForRuntimeHealth(
  probe: (signal?: AbortSignal) => Promise<boolean>,
  exited: Promise<number>,
  options: { signal?: AbortSignal; intervalMs?: number } = {},
): Promise<void> {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  options.signal?.addEventListener("abort", onAbort, { once: true })
  // The exit branch resolves a tagged result instead of rejecting. If readiness
  // wins the race, the process may still exit later; a rejecting losing promise
  // would then become an unhandled rejection and poison unrelated lifecycle work.
  const gone = exited.then((code) => ({ kind: "exited" as const, code }))
  const ready = async () => {
    while (!controller.signal.aborted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.intervalMs ?? 100)
        timer.unref?.()
      })
      if (controller.signal.aborted) return { kind: "aborted" as const }
      let healthy = false
      try {
        healthy = await probe(controller.signal)
      } catch {
        // A probe that throws is one unhealthy attempt, not a reason to abandon
        // supervision. Letting it reject here would reintroduce a rejecting race
        // loser — the exact unhandled-rejection shape the tagged exit avoids.
        healthy = false
      }
      if (healthy) return { kind: "healthy" as const }
    }
    return { kind: "aborted" as const }
  }
  try {
    const winner = await Promise.race([ready(), gone])
    if (winner.kind === "exited") {
      throw new Error(`Runtime exited before health check passed with code ${winner.code}`)
    }
  } finally {
    controller.abort()
    options.signal?.removeEventListener("abort", onAbort)
  }
}
