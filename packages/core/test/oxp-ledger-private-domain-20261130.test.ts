import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context, Effect, Layer, ManagedRuntime, Option } from "effect"
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"

async function fixture(state: "active" | "prepared" = "active", fullNative = false) {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-private-domain-"))
  const main = join(dir, "native.db")
  const ledger = OxpLedger.filename(main)
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL")
  // The coexistence fixture lets Core migration install its real Session
  // tables; pre-creating one makes that migration fail for unrelated reasons.
  if (!fullNative) native.exec("CREATE TABLE session(id TEXT PRIMARY KEY)")
  native.close()
  const canonical = await realpath(main)
  const expected = { canonicalMainFilename: canonical, manifestDigest: "ae".repeat(32), generation: 29 }
  const target = new Sqlite(ledger, { create: true })
  target.exec("PRAGMA journal_mode=WAL")
  for (const item of OxpLedgerSchema.reviewedSnapshot().statements) target.exec(item.sql)
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) target.exec(item.sql)
  target.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  target.exec(OxpLedgerGeneration.MIGRATION_DDL)
  target.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,29,?,?,?,1000,?)",
  ) // inserted below using explicit state to avoid SQL interpolation of paths
  .run(OxpLedgerGeneration.sourceDigest(canonical), expected.manifestDigest, state, state === "active" ? 2000 : null)
  target.close()
  return { dir, main, ledger, expected, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }) }
}

async function withFixture(state: "active" | "prepared", run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, fullNative = false) {
  const f = await fixture(state, fullNative)
  try { await run(f) } finally { await f.cleanup() }
}

function nativeGraph(main: string) {
  return AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpActivityInspection.node, OxpHistoryProjector.node]),
    [[Database.node, Database.layerFromPath(main)]],
  )
}

function ownHistory(
  domain: Pick<OxpLedgerDomain.Interface, "activity" | "events">,
  name: string,
  mode: "atomic-ledger" | "legacy-native" = "atomic-ledger",
) {
  return Effect.gen(function* () {
    const input = {
      correlation: { scheme: "mcp-session-id" as const, digest: "p6-"+name, scope: "unknown" as const },
      hostRunID: "p6-domain-test",
      plane: "augmentation" as const,
      tool: "read",
      detail: { args: { proof: name } },
    }
    const started = mode === "legacy-native"
      ? yield* domain.activity.begin(input)
      : yield* domain.activity.beginWithHistory(input, (committing) => OxpHistoryRecorder.admitDeferred(domain.events, {
          ...committing,
          hostRunID: "p6-domain-test",
          plane: "augmentation",
          tool: "read",
          request: { proof: name },
          turnKind: "attributed",
        }))
    if (mode === "legacy-native") {
      yield* OxpHistoryRecorder.admit(domain.events, {
        ...started,
        hostRunID: "p6-domain-test",
        plane: "augmentation",
        tool: "read",
        request: { proof: name },
        turnKind: "attributed",
      })
    }
    yield* OxpHistoryRecorder.settle(domain.events, {
      ...started, status: "success", outcome: { proof: name },
    })
    expect(yield* domain.activity.settle({ invocationID: started.invocationID, status: "success" })).toBe(true)
    return started
  })
}

describe("P6 private OXP ledger history domain (not installed or routed to HTTP)", () => {
  test("owns a coherent ledger writer/EventV2/projector/reader while the native Session WAL is write-locked", async () =>
    withFixture("active", async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0")
      native.exec("BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          expect(domain.status).toBe("source-candidate-not-installed")
          expect(domain.database.filename).toBe(yield* Effect.promise(() => realpath(f.ledger)))
          const started = yield* ownHistory(domain, "ledger-only")
          expect((yield* domain.inspection.invocationDetail(started.invocationID))?.request)
            .toEqual({ args: { proof: "ledger-only" } })
          expect((yield* domain.database.db.get<{ count: number }>(
            "SELECT count(*) AS count FROM event WHERE aggregate_id = '" + started.activityID + "'",
          ))?.count).toBe(2)
          // Critical: a consumer is never given a generic native Database or
          // EventV2 tag merely because it received the domain API.
          expect(Option.isNone(yield* Effect.serviceOption(Database.Service))).toBe(true)
          expect(Option.isNone(yield* Effect.serviceOption(EventV2.Service))).toBe(true)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      } finally {
        native.exec("ROLLBACK")
        native.close()
      }
      const source = new Sqlite(f.main, { readonly: true })
      const target = new Sqlite(f.ledger, { readonly: true })
      expect(source.query<{ count: number }, []>("SELECT count(*) AS count FROM session").get()?.count).toBe(0)
      expect(target.query<{ count: number }, []>("SELECT count(*) AS count FROM event").get()?.count).toBe(2)
      expect(target.query<{ state: string }, []>("SELECT state FROM oxp_ledger_generation").get()?.state).toBe("active")
      target.close()
      source.close()
    }), 40_000)

  test("coexisting native and OXP scoped graphs do not share EventV2, Database or OXP activity instances", async () =>
    withFixture("active", async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const scope = yield* Effect.scope
        const native = yield* Layer.buildWithScope(nativeGraph(f.main), scope)
        const dedicated = yield* Layer.buildWithScope(OxpLedgerDomain.candidateLayer(f.expected), scope)
        const nativeDatabase = Context.get(native, Database.Service)
        const nativeEvents = Context.get(native, EventV2.Service)
        const nativeActivity = Context.get(native, OxpActivity.Service)
        const ledger = Context.get(dedicated, OxpLedgerDomain.Service)
        // The native Core layer may display a Windows 8.3 short pathname.
        // Compare actual file identity instead of textual long/short aliases.
        const nativeStat = yield* Effect.promise(() => stat(nativeDatabase.filename))
        const mainStat = yield* Effect.promise(() => stat(f.main))
        expect({ dev: nativeStat.dev, ino: nativeStat.ino }).toEqual({ dev: mainStat.dev, ino: mainStat.ino })
        expect(ledger.database.filename).toBe(yield* Effect.promise(() => realpath(f.ledger)))
        expect(nativeDatabase).not.toBe(ledger.database)
        expect(nativeEvents).not.toBe(ledger.events)
        expect(nativeActivity).not.toBe(ledger.activity)
        const nativeHistory = yield* ownHistory({ events: nativeEvents, activity: nativeActivity }, "native", "legacy-native")
        const ledgerHistory = yield* ownHistory(ledger, "ledger")
        expect(nativeHistory.activityID).not.toBe(ledgerHistory.activityID)
        const nativeCount = yield* nativeDatabase.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event")
        const ledgerCount = yield* ledger.database.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event")
        expect(nativeCount?.count).toBe(2)
        expect(ledgerCount?.count).toBe(2)
        expect((yield* ledger.inspection.invocationDetail(ledgerHistory.invocationID))?.request)
          .toEqual({ args: { proof: "ledger" } })
        expect((yield* Context.get(native, OxpActivityInspection.Service).invocationDetail(ledgerHistory.invocationID)))
          .toBeUndefined()
      })))
    }, true), 40_000)

  test("PREPARED generation cannot construct a domain or expose an OXP history consumer", async () =>
    withFixture("prepared", async (f) => {
      await expect(Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        return yield* OxpLedgerDomain.Service
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))).rejects.toThrow("ledger not active")
      const target = new Sqlite(f.ledger, { readonly: true })
      expect(target.query<{ state: string }, []>("SELECT state FROM oxp_ledger_generation").get()?.state).toBe("prepared")
      target.close()
    }))

  test("process-shared outer memo map does NOT alias the private OXP EventV2 owner with native Session runtime", async () =>
    withFixture("active", async (f) => {
      const nativeRuntime = ManagedRuntime.make(nativeGraph(f.main), { memoMap })
      const ledgerRuntime = ManagedRuntime.make(OxpLedgerDomain.candidateLayer(f.expected), { memoMap })
      try {
        const nativeServices = await nativeRuntime.runPromise(Effect.gen(function* () {
          const database = yield* Database.Service
          const events = yield* EventV2.Service
          const activity = yield* OxpActivity.Service
          return { database, events, activity }
        }))
        const ledgerServices = await ledgerRuntime.runPromise(OxpLedgerDomain.Service)
        expect(nativeServices.events).not.toBe(ledgerServices.events)
        expect(nativeServices.database).not.toBe(ledgerServices.database)
        expect(nativeServices.activity).not.toBe(ledgerServices.activity)
        const admitted = await ledgerRuntime.runPromise(ownHistory(ledgerServices, "memo-map-private"))
        const found = await ledgerRuntime.runPromise(
          ledgerServices.inspection.invocationDetail(admitted.invocationID),
        )
        expect(found?.request).toEqual({ args: { proof: "memo-map-private" } })
        const main = new Sqlite(f.main, { readonly: true })
        try {
          expect(main.query<{ count: number }, []>("SELECT count(*) AS count FROM oxp_invocation").get()?.count)
            .toBe(0)
        } finally {
          main.close()
        }
      } finally {
        await ledgerRuntime.dispose()
        await nativeRuntime.dispose()
      }
    }, true), 40_000)

  test("one shared domain layer identity is reused by two host consumers and retains its lease until both release it", async () =>
    withFixture("active", async (f) => {
      // The eventual HTTP/active-runtime host must provide the SAME outer
      // layer identity to every consumer, not independently construct owners.
      const layer = OxpLedgerDomain.candidateLayer(f.expected)
      const first = ManagedRuntime.make(layer, { memoMap })
      const second = ManagedRuntime.make(layer, { memoMap })
      try {
        const a = await first.runPromise(OxpLedgerDomain.Service)
        const b = await second.runPromise(OxpLedgerDomain.Service)
        expect(a).toBe(b)
        expect(a.events).toBe(b.events)
        const admitted = await first.runPromise(ownHistory(a, "shared-owner"))
        expect((await second.runPromise(b.inspection.invocationDetail(admitted.invocationID)))?.request)
          .toEqual({ args: { proof: "shared-owner" } })
        await first.dispose()
        // A second host consumer continues to hold the one writer lease.
        const contender = await Effect.runPromise(Effect.exit(Effect.scoped(Effect.gen(function* () {
          yield* OxpLedgerDomain.Service
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected))))))
        expect(contender._tag).toBe("Failure")
        const secondAdmitted = await second.runPromise(ownHistory(b, "surviving-owner"))
        expect((await second.runPromise(b.inspection.invocationDetail(secondAdmitted.invocationID)))?.request)
          .toEqual({ args: { proof: "surviving-owner" } })
      } finally {
        await second.dispose()
        await first.dispose()
      }
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        expect((yield* OxpLedgerDomain.Service).status).toBe("source-candidate-not-installed")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 40_000)

  test("two active domain owners cannot acquire one ledger, but release allows a subsequent reopen", async () =>
    withFixture("active", async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const scope = yield* Effect.scope
        const first = yield* Layer.buildWithScope(OxpLedgerDomain.candidateLayer(f.expected), scope)
        expect(Context.get(first, OxpLedgerDomain.Service).status).toBe("source-candidate-not-installed")
        const contender = yield* Effect.exit(
          Effect.scoped(Effect.gen(function* () {
            yield* OxpLedgerDomain.Service
          }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))),
        )
        expect(contender._tag).toBe("Failure")
      })))
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const reopened = yield* OxpLedgerDomain.Service
        expect(reopened.status).toBe("source-candidate-not-installed")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 40_000)
})
