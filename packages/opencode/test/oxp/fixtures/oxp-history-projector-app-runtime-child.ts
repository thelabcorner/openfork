/**
 * Disposable AppRuntime graph oracle for the missing OXP history projector.
 *
 * This process sets every storage root and OPENCODE_DB before importing the real
 * production AppRuntime. It probes service composition only; it does not write
 * production data. The expected RED result is that AppRuntime itself does not
 * expose EventV2, EventV2Bridge, or OxpHistoryProjector, so no OXP history
 * pointer can be projected from the direct runtime graph.
 */
import fs from "node:fs/promises"
import path from "node:path"
import type { Effect as EffectType } from "effect"

const root = process.env["OPENFORK_PROJECTOR_CHILD_ROOT"]
if (!root) throw new Error("OPENFORK_PROJECTOR_CHILD_ROOT is required")

const config = path.join(root, "config")
const state = path.join(root, "state")
const data = path.join(root, "data")
const cache = path.join(root, "cache")
const home = path.join(root, "home")
const databasePath = path.join(root, "app-runtime.sqlite")
await Promise.all([config, state, data, cache, home].map((directory) => fs.mkdir(directory, { recursive: true })))

process.env["XDG_CONFIG_HOME"] = config
process.env["XDG_STATE_HOME"] = state
process.env["XDG_DATA_HOME"] = data
process.env["XDG_CACHE_HOME"] = cache
process.env["OPENCODE_TEST_HOME"] = home
process.env["OPENCODE_DB"] = databasePath
process.env["OPENCODE_DISABLE_CHANNEL_DB"] = "1"

const { Effect } = await import("effect")
const { AppRuntime } = await import("@/effect/app-runtime")
const { Database } = await import("@opencode-ai/core/database/database")
const { EventV2 } = await import("@opencode-ai/core/event")
const { EventV2Bridge } = await import("@/event-v2-bridge")
const { OxpHistoryProjector } = await import("@opencode-ai/core/oxp-activity/projector")

const probe = async <R>(label: string, service: { use: <A>(fn: () => EffectType.Effect<A>) => EffectType.Effect<A, never, R> }) => {
  // Preserve the legacy standalone probe. This runner does not provide AppRuntime,
  // so a missing-context result is not evidence of AppRuntime exposure.
  const exit = await Effect.runPromise(Effect.exit(service.use(() => Effect.void) as EffectType.Effect<void>))
  return [label, exit._tag] as const
}

const database = await AppRuntime.runPromise(Database.Service)
const results = Object.fromEntries(
  await Promise.all([
    probe("eventV2", EventV2.Service),
    probe("eventV2Bridge", EventV2Bridge.Service),
    probe("historyProjector", OxpHistoryProjector.Service),
  ]),
)
console.log(JSON.stringify({ database: database.filename, results }))
process.exit(0)
