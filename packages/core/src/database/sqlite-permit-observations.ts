/**
 * Process-local, zero-SQL observation of live SQLite connection permits.
 *
 * A native OXP history timeout often reports only the waiter. This registry
 * captures which in-process SQLite permit ACTUALLY owns the blocked handle,
 * its oldest in-flight statement and bounded worker stage. It does not read
 * any SQLite database, inspect process files, or create polling fibers.
 *
 * Trackers register ONLY while a permit is owned or queued, and unregister
 * when both owner and queue are empty; no closed Session/connection may remain
 * strongly retained. The registry is shared through Symbol.for so distinct
 * ESM entrypoints in one process observe the same native worker ownership.
 *
 * This is diagnostic evidence, not authority, proof of an OS-level WAL
 * writer/reader, a Session ID, or a replacement for the P5/P6 cutover.
 */
export * as SqlitePermitObservations from "./sqlite-permit-observations"

export type WriterState = "none" | "acked-immediate" | "acked-exclusive" | "terminal-unknown"

type Probe = () => Raw
export interface Raw {
  readonly lane: string
  readonly ownerGeneration?: number
  readonly ownerFiber?: number
  readonly heldMs?: number
  readonly permitWaitMs?: number
  readonly pendingWaiters: number
  readonly sqlClass?: string
  readonly sqlMs?: number
  readonly sqlFingerprint?: string
  readonly sqlOrigin?: string
  readonly sqlInFlight?: number
  readonly idleMs?: number
  /** ACKED process-local BEGIN writer, not global WAL ownership; unknown terminals stay unknown. */
  readonly writerState?: WriterState
  readonly writerHeldMs?: number
  readonly worker?: string
}
export interface Owner {
  readonly connection: number
  readonly lane: string
  readonly ownerGeneration?: number
  readonly ownerFiber?: number
  readonly heldMs: number
  readonly permitWaitMs: number
  readonly pendingWaiters: number
  readonly sqlClass: string
  readonly sqlMs: number
  readonly sqlFingerprint: string
  readonly sqlOrigin: string
  readonly sqlInFlight: number
  readonly idleMs: number
  readonly writerState: WriterState
  readonly writerHeldMs: number
  readonly workerStage: "executing" | "replying" | "idle" | "unknown"
  readonly workerPending: number
}
export interface Snapshot {
  readonly tracked: number
  readonly contended: number
  readonly omitted: number
  readonly capacity: number
  readonly owners: readonly Owner[]
}
interface Registered { readonly connection: number; readonly probe: Probe }
interface Store {
  readonly probes: Map<symbol, Registered>
  nextConnection: number
}
const key = Symbol.for("openfork.sqlite.permit.observations.v1")
const root = globalThis as typeof globalThis & { [key]?: Store }
const store = (root[key] ??= { probes: new Map(), nextConnection: 0 })

const LANES = new Set([
  "primary", "activity", "activity-admission", "scan", "scan-pool",
  "interactive", "maintenance", "control",
])
const CLASSES = new Set([
  "SELECT", "INSERT", "UPDATE", "DELETE", "REPLACE", "PRAGMA",
  "EXPLAIN", "ATTACH", "DETACH", "DDL", "TRANSACTION", "WITH", "OTHER",
])
// Expose only the trusted, application-defined subsystem prefix, NOT a
// method/span name. Effect tracing permits extra method components and test
// instrumentation could pass a dynamic name; publishing it to an MCP client
// would allow user-controlled strings to escape the diagnostic projection.
const ORIGIN = /^(?:Session[A-Za-z0-9]*|RuntimeOwner|Swarm[A-Za-z0-9]*|Database[A-Za-z0-9]*|EventV2|Event[A-Za-z0-9]*|Context[A-Za-z0-9]*|Usage[A-Za-z0-9]*|Project[A-Za-z0-9]*|Goal[A-Za-z0-9]*|OXP[A-Za-z0-9]*|Oxp[A-Za-z0-9]*|Search[A-Za-z0-9]*|Snapshot[A-Za-z0-9]*|Provider[A-Za-z0-9]*|OpenFork[A-Za-z0-9]*)\.[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)?$/
const ORIGIN_FAMILIES = [
  "RuntimeOwner", "EventV2", "Session", "Swarm", "Database",
  "Event", "Context", "Usage", "Project", "Goal",
  "OXP", "Oxp", "Search", "Snapshot", "Provider", "OpenFork",
] as const
function originFamily(value: unknown) {
  if (typeof value !== "string" || value.length > 128 || !ORIGIN.test(value)) return "unknown"
  // Even app-looking span prefixes may contain runtime-generated text; expose
  // only a CLOSED, fixed family enum, not any suffix from that span name.
  return ORIGIN_FAMILIES.find((family) => value.startsWith(family)) ?? "unknown"
}
function integer(value: unknown, max = 2_147_483_647) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(max, Math.round(value)))
    : 0
}
function finiteFiber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
function safeOwner(connection: number, raw: Raw): Owner {
  const worker = typeof raw.worker === "string" ? raw.worker.slice(0, 200) : ""
  const stage = /(?:^|\s)workerStage=(executing|replying|idle)(?:\s|$)/.exec(worker)?.[1]
  const workers = /(?:^|\s)workerPending=(\d{1,8})(?:\s|$)/.exec(worker)?.[1]
  return Object.freeze({
    connection,
    lane: LANES.has(raw.lane) ? raw.lane : "other",
    ...(finiteFiber(raw.ownerGeneration) !== undefined ? { ownerGeneration: raw.ownerGeneration } : {}),
    ...(finiteFiber(raw.ownerFiber) !== undefined ? { ownerFiber: raw.ownerFiber } : {}),
    heldMs: integer(raw.heldMs),
    permitWaitMs: integer(raw.permitWaitMs),
    pendingWaiters: integer(raw.pendingWaiters),
    sqlClass: CLASSES.has(raw.sqlClass ?? "") ? raw.sqlClass! : "OTHER",
    sqlMs: integer(raw.sqlMs),
    sqlFingerprint: typeof raw.sqlFingerprint === "string" && /^[0-9a-f]{8}$/.test(raw.sqlFingerprint)
      ? raw.sqlFingerprint : "none",
    sqlOrigin: originFamily(raw.sqlOrigin),
    sqlInFlight: integer(raw.sqlInFlight),
    idleMs: integer(raw.idleMs),
    writerState: (["none", "acked-immediate", "acked-exclusive", "terminal-unknown"] as const).includes(raw.writerState as WriterState)
      ? raw.writerState! : "none",
    writerHeldMs: integer(raw.writerHeldMs),
    workerStage: (stage ?? "unknown") as Owner["workerStage"],
    workerPending: workers ? integer(Number(workers)) : 0,
  })
}
/** Register a strictly internal, synchronous in-memory probe. The caller MUST
 * unregister on permit release/cancellation; do not export raw SQL or the
 * database path in this callback. */
export function register(probe: Probe): () => void {
  const token = Symbol()
  const connection = ++store.nextConnection
  store.probes.set(token, { connection, probe })
  return () => { store.probes.delete(token) }
}
/** Bounded, synchronous, read-only and safe while SQLite is deadlocked. */
export function snapshot(limit = 12): Snapshot {
  const capacity = Number.isSafeInteger(limit) ? Math.min(12, Math.max(1, limit)) : 12
  const all: Owner[] = []
  for (const entry of store.probes.values()) {
    try {
      const raw = entry.probe()
      if (!raw || (!raw.ownerGeneration && raw.pendingWaiters <= 0)) continue
      all.push(safeOwner(entry.connection, raw))
    } catch {
      // Diagnostics must NEVER replace the original SQLite error.
    }
  }
  // An ACKED local WAL writer must not disappear behind a page of WAITING
  // BEGIN contenders; none of those contenders proves writer ownership.
  // Scope is process-local, not a claim about other OS processes.
  const acknowledged = (x: Owner) => x.writerState.startsWith("acked-") ? 1 : 0
  all.sort((a, b) =>
    acknowledged(b) - acknowledged(a) ||
    (b.pendingWaiters > 0 ? 1 : 0) - (a.pendingWaiters > 0 ? 1 : 0) ||
    b.heldMs - a.heldMs ||
    b.pendingWaiters - a.pendingWaiters ||
    a.connection - b.connection,
  )
  return Object.freeze({
    tracked: all.length,
    contended: all.filter((x) => x.pendingWaiters > 0).length,
    omitted: Math.max(0, all.length - capacity),
    capacity,
    owners: Object.freeze(all.slice(0, capacity)),
  })
}
