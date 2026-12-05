import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Fiber } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { AccountTable } from "@opencode-ai/core/account/sql"
import { AccountRepo } from "../../src/account/repo"
import { AccessToken, AccountID, OrgID, RefreshToken } from "../../src/account/schema"
import { Option } from "effect"

// Real file-backed WAL isolation. The package's default test DB is :memory:,
// which aliases readDb to db and cannot detect accidental writer-lane reads.
test("account catalog and active lookups do not wait behind session writer's connection permit", async () => {
  const folder = await mkdtemp(join(tmpdir(), "openfork-account-reader-lane-"))
  const filename = join(folder, "account.sqlite")
  try {
    const graph = AppNodeBuilder.build(LayerNode.group([AccountRepo.node, Database.node]), [
      [Database.node, Database.layerFromPath(filename)],
    ])
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { db, readDb } = yield* Database.Service
          const accounts = yield* AccountRepo.Service
          expect(readDb).not.toBe(db)
          const id = AccountID.make("reader-isolation-account")
          yield* accounts.persistAccount({
            id,
            email: "committed@example.com",
            url: "https://control.example.com",
            accessToken: AccessToken.make("access"),
            refreshToken: RefreshToken.make("refresh"),
            expiry: Date.now() + 3600_000,
            orgID: Option.some(OrgID.make("org-1")),
          })

          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          // Commit remains pending while all three independent read methods
          // must return the last committed snapshot from the query-only lane.
          const writer = yield* db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.update(AccountTable)
                .set({ email: "uncommitted@example.com" })
                .where(eq(AccountTable.id, id))
                .run()
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }),
          ).pipe(Effect.forkScoped)
          yield* Deferred.await(entered)
          const reads = yield* Effect.all(
            [accounts.active(), accounts.getRow(id), accounts.list()],
            { concurrency: 3 },
          ).pipe(Effect.forkScoped)
          const outcome = yield* Effect.race(
            Fiber.join(reads).pipe(Effect.map((value) => ({ kind: "ready" as const, value }))),
            Effect.sleep("1500 millis").pipe(Effect.as({ kind: "blocked" as const })),
          )
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(writer)
          expect(outcome.kind).toBe("ready")
          if (outcome.kind !== "ready") return
          const [active, row, list] = outcome.value
          expect(Option.getOrThrow(active).email).toBe("committed@example.com")
          expect(Option.getOrThrow(row).email).toBe("committed@example.com")
          expect(list.map((account) => account.email)).toEqual(["committed@example.com"])
          expect(Option.getOrThrow(yield* accounts.getRow(id)).email).toBe("uncommitted@example.com")
        }),
      ).pipe(Effect.provide(graph)),
    )
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 25_000)