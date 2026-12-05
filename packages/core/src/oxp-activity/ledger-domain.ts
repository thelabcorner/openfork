/**
 * P6 isolated OXP history DOMAIN candidate, not an installed host route.
 *
 * The native app and HTTP server share process-global Database/EventV2 nodes
 * for Session history. Replacing only Database.node below OxpActivity in that
 * shared graph can silently split OXP admission from HTTP inspection, or
 * bind EventV2 to the native Session writer via the global memo map.
 *
 * This explicit, private, scoped domain owns ONE already ACTIVE and externally
 * pinned OXP ledger database, EventV2 producer, writer-aware history projector,
 * activity API and inspection reader. All five share one private layer build
 * with a dedicated writer/reader and independent EventV2 bus.
 *
 * The public service intentionally does NOT expose Database.Service or
 * EventV2.Service under their generic tags to the host execution graph. Only
 * the caller explicitly holding OxpLedgerDomain.Service can reach them.
 *
 * NEVER install this by an environment variable or bind only one OXP surface.
 * Old-binary exclusion, signed manifest verification, complete HTTP/ACP/OXP
 * host readers/writers, event bridges, archive/delete and recovery must be
 * independently proven before activating a production routing switch.
 */
export * as OxpLedgerDomain from "./ledger-domain"

import { Context, Effect, Layer } from "effect"
import { AppNodeBuilder } from "../effect/app-node-builder"
import { LayerNode } from "../effect/layer-node"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { OxpActivity } from "./activity"
import { OxpActivityInspection } from "./inspection"
import { OxpHistoryProjector } from "./projector"
import { OxpLedgerDatabase } from "./ledger-database"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedger } from "./ledger"

export interface Interface {
  readonly expected: Readonly<OxpLedgerGeneration.Expected>
  readonly database: Database.Interface
  readonly events: EventV2.Interface
  readonly activity: OxpActivity.Interface
  readonly inspection: OxpActivityInspection.Interface
  readonly status: "source-candidate-not-installed"
}

/** A physical filename or copied service shape is NOT evidence that a
 * private ledger owner is still alive. This in-process identity guard does
 * not replace actual HTTP capability, Session or root authorization. */
const liveDomains = new WeakSet<object>()
export function requireLiveOwner(value: Interface): void {
  if (!value || !liveDomains.has(value)) {
    throw new Error("OXP private ledger domain is not a live authenticated in-process owner")
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/core/OxpLedgerDomain") {}

export function candidateLayer(expected: OxpLedgerGeneration.Expected) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      // This group is constructed and acquired *privately*. In particular, do
      // not share the process-global EventV2/OxpActivity memo-map node with
      // native Session's production graph.
      const domain = AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          EventV2.node,
          OxpActivity.node,
          OxpActivityInspection.node,
          OxpHistoryProjector.node,
        ]),
        [[Database.node, OxpLedgerDatabase.existingLayer(expected)]],
      )
      // Layer.buildWithScope inherits the caller's CurrentMemoMap fiber ref.
      // In the real process this is the shared native AppRuntime/HTTP memoMap:
      // an identical global EventV2 layer then returns the *native* event
      // producer even though our Database.node was replaced. The resulting
      // split writer/reader can be disastrous and the P6 shared-memo regression
      // independently reproduced it. An explicit fresh private memo map is
      // essential; do NOT replace this with buildWithScope or share the parent
      // runtime memoMap.
      const isolatedMemo = Layer.makeMemoMapUnsafe()
      const context = yield* Layer.buildWithMemoMap(domain, isolatedMemo, scope)
      const database = Context.get(context, Database.Service)
      const events = Context.get(context, EventV2.Service)
      const activity = Context.get(context, OxpActivity.Service)
      const inspection = Context.get(context, OxpActivityInspection.Service)
      // existingLayer already rejects missing/incorrect PREPARED/retired
      // generations, schema drift and native Session table intrusion. Keep
      // the physical identity check independent of the Effect tag mapping.
      const canonicalLedger = OxpLedger.filename(expected.canonicalMainFilename)
      if (database.filename !== canonicalLedger) {
        return yield* Effect.die(new Error("OXP ledger domain's physical database does not match the pinned generation"))
      }
      const owned = Service.of(Object.freeze({
        expected: Object.freeze({ ...expected }),
        database,
        events,
        activity,
        inspection,
        status: "source-candidate-not-installed" as const,
      }))
      liveDomains.add(owned)
      // A captured service must stop being a valid dependency after its
      // scope releases the ledger Flock and closes its query-only reader.
      yield* Effect.addFinalizer(() => Effect.sync(() => { liveDomains.delete(owned) }))
      return owned
    }),
  )
}
