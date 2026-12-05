import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Scope } from "effect"
import { SessionID } from "@/session/schema"
import { Supervision } from "@opencode-ai/schema/supervision"
import { makePairRuntime } from "../../src/supervision/runtime"

describe("CSM process-local pair lifetime", () => {
  test("closing the first consumer scope does not orphan the second holder's live reviewer", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const pair = {
        workerSessionID: SessionID.make("ses_csm_lifetime_worker"),
        supervisionID: Supervision.ID.make("csm_lifetime_pair"),
        epoch: 1,
      }
      const firstScope = yield* Scope.make()
      const secondScope = yield* Scope.make()
      const reviewed = yield* Deferred.make<void>()
      let reviews = 0
      const input = {
        pair,
        snapshot: () => ({ through: 1 }),
        review: () => Effect.gen(function* () {
          reviews++
          yield* Deferred.succeed(reviewed, undefined)
          return { kind: "reviewed", noop: true } as const
        }),
      }
      try {
        const first = yield* makePairRuntime(input).pipe(Effect.provideService(Scope.Scope, firstScope))
        const second = yield* makePairRuntime(input).pipe(Effect.provideService(Scope.Scope, secondScope))
        expect(first.relay()).toBe(second.relay())
        yield* Scope.close(firstScope, Exit.void)
        // The second caller still owns this pair. The first caller's scope
        // must not destroy its review fiber or leave a stale registry owner.
        second.notify({ sequence: 1, chars: 48, semantic: true, priority: true })
        yield* Deferred.await(reviewed).pipe(Effect.timeout("3 seconds"))
        // Review callback completion precedes the scheduler receipt update.
        expect(reviews).toBe(1)
        expect(second.status().closed).toBe(false)
      } finally {
        yield* Scope.close(secondScope, Exit.void)
        yield* Scope.close(firstScope, Exit.void)
      }
    }))
  })

  test("the final holder closing releases the owner without an explicit close", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const pair = {
        workerSessionID: SessionID.make("ses_csm_lifetime_fresh"),
        supervisionID: Supervision.ID.make("csm_lifetime_fresh"),
        epoch: 1,
      }
      const firstScope = yield* Scope.make()
      const secondScope = yield* Scope.make()
      try {
        const first = yield* makePairRuntime({
          pair, snapshot: () => undefined,
          review: () => Effect.succeed({ kind: "reviewed", noop: true } as const),
        }).pipe(Effect.provideService(Scope.Scope, firstScope))
        yield* Scope.close(firstScope, Exit.void)
        expect(first.status().closed).toBe(true)
        const next = yield* makePairRuntime({
          pair, snapshot: () => undefined,
          review: () => Effect.succeed({ kind: "reviewed", noop: true } as const),
        }).pipe(Effect.provideService(Scope.Scope, secondScope))
        expect(next.relay()).not.toBe(first.relay())
      } finally {
        yield* Scope.close(secondScope, Exit.void)
        yield* Scope.close(firstScope, Exit.void)
      }
    }))
  })
})
