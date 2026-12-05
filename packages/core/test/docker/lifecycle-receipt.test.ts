import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { DockerLifecycleReceipt as R } from "@opencode-ai/core/docker/lifecycle-receipt"
import { testEffect } from "../lib/effect"

const layer = (filename: string) => AppNodeBuilder.build(
  R.node, [[Database.node, Database.layerFromPath(filename)]],
)
const it = testEffect(layer(":memory:"))
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const container = "c".repeat(64)
const target = R.targetDigest("fixture-daemon", container)
const binding = (name = "approval", overrides: Partial<R.Binding> = {}): R.Binding => {
  const now = Date.now()
  return {
    approvalID: hash(name), principalDigest: hash("principal-native"), targetDigest: target,
    planFingerprint: hash("plan"), operation: "restart", approvedAt: now - 1000,
    expiresAt: now + 60_000, ...overrides,
  }
}
const fresh = (claim: R.Claim) => {
  if (!claim.fresh) throw new Error("expected fresh receipt")
  return claim
}
const settle = (claim: Extract<R.Claim, {fresh: true}>, state: R.Settlement): R.SettleInput => ({
  binding: claim.receipt, settlementKey: claim.settlementKey, state, evidenceDigest: hash("evidence-" + state),
})

describe("Docker lifecycle durable admission", () => {
  test("target identity is independent of scope and normalizes only the full container ID", () => {
    expect(R.targetDigest("fixture-daemon", container.toUpperCase())).toBe(target)
    expect(R.targetDigest("other-daemon", container)).not.toBe(target)
    expect(R.targetDigest("fixture-daemon", "a".repeat(64))).not.toBe(target)
    expect(() => R.targetDigest("fixture-daemon", "short-id")).toThrow()
  })

  it.live("claims one exact approval once, never returning the settlement key on replay", () =>
    Effect.gen(function* () {
      const service = yield* R.Service
      const request = binding()
      const results = yield* Effect.all(Array.from({ length: 8 }, () => service.claim(request)), { concurrency: "unbounded" })
      expect(results.filter(result => result.fresh)).toHaveLength(1)
      const first = fresh(results.find(result => result.fresh)!)
      expect(first.receipt.state).toBe("started")
      for (const result of results.filter(result => !result.fresh)) {
        expect(result.receipt).toEqual(first.receipt)
        expect(result).not.toHaveProperty("settlementKey")
      }
      expect(yield* service.get(request)).toEqual(first.receipt)
      expect(JSON.stringify(first.receipt)).not.toContain(first.settlementKey)
    }),
  )

  it.live("serializes conflicting operations across independent principals and approval IDs", () =>
    Effect.gen(function* () {
      const service = yield* R.Service
      const a = binding("native")
      const b = binding("ofxp", { principalDigest: hash("peer"), operation: "stop" })
      const results = yield* Effect.all([service.claim(a).pipe(Effect.result), service.claim(b).pipe(Effect.result)], { concurrency: "unbounded" })
      const successes = results.filter(result => result._tag === "Success")
      const errors = results.filter(result => result._tag === "Failure")
      expect(successes).toHaveLength(1)
      expect(errors).toHaveLength(1)
      if (errors[0]?._tag === "Failure") expect(errors[0].failure.code).toBe("target_busy")
      if (successes[0]?._tag !== "Success") throw new Error("missing winner")
      const winner = fresh(successes[0].success)
      expect(yield* service.settle(settle(winner, "verified"))).toMatchObject({ state: "verified" })
      const other = winner.receipt.approvalID === a.approvalID ? b : a
      expect((yield* service.claim(other)).fresh).toBe(true)
      expect((yield* service.claim(winner.receipt)).fresh).toBe(false)
    }),
  )

  it.live("rejects binding substitutions, expired/future approvals and invalid time bounds", () =>
    Effect.gen(function* () {
      const service = yield* R.Service
      const request = binding()
      yield* service.claim(request)
      for (const substitute of [
        { principalDigest: hash("other") }, { targetDigest: hash("other") },
        { planFingerprint: hash("other") }, { operation: "stop" as const },
        { expiresAt: request.expiresAt + 1 },
      ]) {
        const error = yield* service.claim({ ...request, ...substitute }).pipe(Effect.flip)
        expect(error.code).toBe("collision")
      }
      const now = Date.now()
      for (const request of [
        binding("expired", { approvedAt: now - 1000, expiresAt: now - 1 }),
        binding("future", { approvedAt: now + 10_000, expiresAt: now + 20_000 }),
      ]) {
        expect((yield* service.claim(request).pipe(Effect.flip)).code).toBe("expired")
      }
      const invalid = binding("long", { approvedAt: now, expiresAt: now + R.MAX_APPROVAL_MS + 1 })
      expect((yield* service.claim(invalid).pipe(Effect.flip)).code).toBe("invalid")
    }),
  )

  it.live("settles only with the original claimant capability and matching evidence", () =>
    Effect.gen(function* () {
      const service = yield* R.Service
      const claim = fresh(yield* service.claim(binding()))
      const input = settle(claim, "verified")
      expect((yield* service.settle({ ...input, settlementKey: hash("wrong") }).pipe(Effect.flip)).code).toBe("collision")
      expect((yield* service.settle({ ...input, binding: { ...input.binding, operation: "stop" } }).pipe(Effect.flip)).code).toBe("collision")
      const settled = yield* service.settle(input)
      expect(settled.state).toBe("verified")
      expect(settled.evidenceDigest).toBe(input.evidenceDigest)
      expect(yield* service.settle(input)).toEqual(settled)
      expect((yield* service.settle({ ...input, evidenceDigest: hash("different") }).pipe(Effect.flip)).code).toBe("transition")
      expect((yield* service.settle({ ...input, state: "ambiguous" }).pipe(Effect.flip)).code).toBe("transition")
      expect((yield* service.claim(claim.receipt)).fresh).toBe(false)
    }),
  )

  it.live("known not-dispatched releases the target but does not restore the consumed approval", () =>
    Effect.gen(function* () {
      const service = yield* R.Service
      const claim = fresh(yield* service.claim(binding()))
      yield* service.settle(settle(claim, "not_dispatched"))
      expect((yield* service.claim(claim.receipt)).fresh).toBe(false)
      expect((yield* service.claim(binding("fresh"))).fresh).toBe(true)
    }),
  )

  test("migration upgrades a disposable predecessor and the physical unique index arbitrates independent writers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "docker-lifecycle-upgrade-"))
    const filename = join(dir, "fixture.db")
    const run = <A, E>(body: Effect.Effect<A, E, R.Service>) =>
      Effect.runPromise(Effect.scoped(body.pipe(Effect.provide(layer(filename)))))
    try {
      await run(Effect.gen(function* () { yield* R.Service }))
      // Reconstruct the pre-feature schema in this fresh test-only database.
      // Do not modify any existing migration source or production database.
      const predecessor = new NativeSQLite(filename)
      try {
        predecessor.exec("BEGIN IMMEDIATE; DROP TABLE docker_lifecycle_receipt; DELETE FROM migration WHERE id = '20261201023131_docker_lifecycle_receipt'; COMMIT")
      } finally {
        predecessor.close()
      }
      const a = binding("independent-a")
      const b = binding("independent-b", { principalDigest: hash("other-principal") })
      const winners = await Promise.all([a, b].map(request => run(
        Effect.gen(function* () {
          const service = yield* R.Service
          return yield* service.claim(request).pipe(Effect.result)
        }),
      )))
      expect(winners.filter(x => x._tag === "Success")).toHaveLength(1)
      expect(winners.filter(x => x._tag === "Failure")).toHaveLength(1)
      for (const result of winners) {
        if (result._tag === "Failure") expect(result.failure.code).toBe("target_busy")
        else expect(result.success.fresh).toBe(true)
      }
      const check = new NativeSQLite(filename, { readonly: true })
      try {
        expect(check.query("SELECT COUNT(*) AS count FROM docker_lifecycle_receipt").get()).toEqual({ count: 1 })
        expect(check.query("SELECT COUNT(*) AS count FROM migration WHERE id = '20261201023131_docker_lifecycle_receipt'").get()).toEqual({ count: 1 })
      } finally {
        check.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  }, 30_000)

  test("storage failure cannot produce a fresh claim or report a successful settlement", async () => {
    const disposable = AppNodeBuilder.build(LayerNode.group([Database.node, R.node]), [
      [Database.node, Database.layerFromPath(":memory:")],
    ])
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const service = yield* R.Service
      const claimed = fresh(yield* service.claim(binding()))
      // Inject storage loss in the disposable in-memory database only.
      yield* db.run("DROP TABLE docker_lifecycle_receipt")
      expect((yield* service.claim(binding("later")).pipe(Effect.flip)).code).toBe("unavailable")
      expect((yield* service.get(claimed.receipt).pipe(Effect.flip)).code).toBe("unavailable")
      expect((yield* service.settle(settle(claimed, "verified")).pipe(Effect.flip)).code).toBe("unavailable")
    }).pipe(Effect.provide(disposable))))
  })

  test("file-backed receipts survive runtime teardown; started/ambiguous targets never reopen automatically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "docker-lifecycle-receipts-"))
    const filename = join(dir, "fixture.db")
    const started = binding("started")
    const ambiguous = binding("ambiguous", { targetDigest: R.targetDigest("fixture-daemon", "a".repeat(64)) })
    const done = binding("done", { targetDigest: R.targetDigest("fixture-daemon", "b".repeat(64)) })
    const run = <A, E>(body: Effect.Effect<A, E, R.Service>) =>
      Effect.runPromise(Effect.scoped(body.pipe(Effect.provide(layer(filename)))))
    try {
      await run(Effect.gen(function* () {
        const service = yield* R.Service
        yield* service.claim(started)
        const uncertain = fresh(yield* service.claim(ambiguous))
        yield* service.settle(settle(uncertain, "ambiguous"))
        expect((yield* service.settle(settle(uncertain, "verified")).pipe(Effect.flip)).code).toBe("transition")
        const verified = fresh(yield* service.claim(done))
        yield* service.settle(settle(verified, "verified"))
      }))
      await run(Effect.gen(function* () {
        const service = yield* R.Service
        for (const [request, state] of [[started, "started"], [ambiguous, "ambiguous"], [done, "verified"]] as const) {
          expect((yield* service.get(request))?.state).toBe(state)
          expect((yield* service.claim(request)).fresh).toBe(false)
        }
        expect((yield* service.claim(binding("new-started")).pipe(Effect.flip)).code).toBe("target_busy")
        expect((yield* service.claim(binding("new-ambiguous", { targetDigest: ambiguous.targetDigest })).pipe(Effect.flip)).code).toBe("target_busy")
        expect((yield* service.claim(binding("new-done", { targetDigest: done.targetDigest }))).fresh).toBe(true)
      }))
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  }, 20_000)
})