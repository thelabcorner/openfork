import { describe, expect, test } from "bun:test"
import { Deferred, Effect } from "effect"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { Supervision } from "@opencode-ai/schema/supervision"
import {
  digestCanonicalArgs, runLabPreEffectGate,
  type LabActionSnapshot, type LabGateInput,
} from "../../src/supervision/lab-pre-effect-gate"

const session = SessionID.make("ses_csm_t10_fake_worker")
const pair: Supervision.Pair = {
  key: { workerSessionID: session, supervisionID: Supervision.ID.make("csm_t10_fake"), epoch: 2 },
  scope: { workerSessionID: session, projectID: ProjectID.make("prj_t10_fake"),
    workspaceID: null, directory: "/isolated/fake-leaf" },
  auditorSessionID: SessionID.make("ses_csm_t10_fake_auditor"),
  enabled: true, revision: 3, objectiveRevision: 4,
  policy: { tier: "enforced", allowCrossRoute: false,
    model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test-model") }) },
  createdAt: 10, updatedAt: 20,
}
const args = { path: "fixture.txt", content: "harmless example", truncate: false }
const action: Supervision.ActionKey = {
  ...pair.key, objectiveRevision: pair.objectiveRevision,
  workerRootMessageID: SessionMessage.ID.make("msg_t10_root"),
  executionGeneration: 7, attemptID: "test-physical-attempt",
  sequence: 12, callID: "test-call", leaf: "fake-file-write",
  argsDigest: digestCanonicalArgs(args)!,
  proposalNonce: "host-minted-nonce-1",
}
const grant: Supervision.Decision = {
  kind: "approve_action", id: Supervision.DecisionID.make("csd_t10_fake_grant"),
  anchor: { workerSessionID: action.workerSessionID, supervisionID: action.supervisionID,
    epoch: action.epoch, objectiveRevision: action.objectiveRevision,
    workerRootMessageID: action.workerRootMessageID, executionGeneration: action.executionGeneration,
    attemptID: action.attemptID, sequence: action.sequence },
  action,
  confidence: "high", reason: "Harmless fake-leaf control",
  evidenceRefs: ["csm_ev_12"], expiresAt: 5_000,
}
const veto: Supervision.Decision = {
  ...grant, id: Supervision.DecisionID.make("csd_t10_fake_veto"),
  kind: "veto", reason: "Action contradicts current goal",
}

function fixture() {
  let state: LabActionSnapshot = {
    pair, action, ownerID: "runtime-owner:fake", generation: 7,
    canonicalArgs: args, userState: "running", permission: "allowed",
    supportedLeaf: true, now: 1_000,
  }
  let invocations = 0
  let reservation = false
  let reservationCalls = 0
  let hostClock = 1_000
  const run = (overrides: Partial<LabGateInput> = {}) => runLabPreEffectGate({
    proposal: action,
    readCurrent: () => Effect.sync(() => state),
    readHostClock: () => Effect.sync(() => hostClock),
    review: () => Effect.succeed(grant),
    reserve: () => Effect.sync(() => {
      reservationCalls++
      if (reservation) return false
      reservation = true
      return true
    }),
    invokeFakeLeaf: () => Effect.sync(() => { invocations++ }),
    ...overrides,
  })
  return {
    run,
    change: (next: Partial<LabActionSnapshot>) => { state = { ...state, ...next } },
    clock: (next: number) => { hostClock = next },
    effects: () => invocations,
    claims: () => reservationCalls,
    reserved: () => reservation,
  }
}

describe("T10 pre-effect fake-leaf gate — LAB ONLY (no production dispatcher)", () => {
  test("canonical input digest ignores object key insertion order and rejects unsupported/unbounded shapes", () => {
    expect(digestCanonicalArgs({ a: 1, b: 2 })).toBe(digestCanonicalArgs({ b: 2, a: 1 }))
    expect(digestCanonicalArgs({ a: 1, b: 3 })).not.toBe(digestCanonicalArgs({ a: 1, b: 2 }))
    expect(digestCanonicalArgs({ value: Number.POSITIVE_INFINITY })).toBeNull()
    expect(digestCanonicalArgs({ deeply: undefined })).toBeNull()
    expect(digestCanonicalArgs({ "__proto__": "something" })).not.toBeNull()
  })

  test("review holds the actual fake leaf before side effect; veto keeps zero effects", async () => {
    const f = fixture()
    const entered = await Effect.runPromise(Deferred.make<void>())
    const decision = await Effect.runPromise(Deferred.make<Supervision.Decision>())
    const pending = Effect.runPromise(f.run({
      review: () => Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined)
        return yield* Deferred.await(decision)
      }),
    }))
    await Effect.runPromise(Deferred.await(entered))
    expect(f.effects()).toBe(0)
    expect(f.claims()).toBe(0)
    await Effect.runPromise(Deferred.succeed(decision, veto))
    expect(await pending).toEqual({ kind: "vetoed" })
    expect(f.effects()).toBe(0)
  })

  test("exact allowed fake proposal executes once; replay cannot duplicate", async () => {
    const f = fixture()
    const results = await Effect.runPromise(Effect.all([f.run(), f.run()], { concurrency: "unbounded" }))
    expect(results.filter(x => x.kind === "executed")).toHaveLength(1)
    expect(results.filter(x => x.kind === "already_reserved")).toHaveLength(1)
    expect(f.effects()).toBe(1)
    expect(f.claims()).toBe(2)
  })

  test("mutation of canonical normalized args after verdict prevents invoking fake leaf", async () => {
    const f = fixture()
    const verdict = await Effect.runPromise(f.run({ review: () => Effect.sync(() => {
      f.change({ canonicalArgs: { ...args, content: "changed payload" } })
      return grant
    }) }))
    expect(verdict).toMatchObject({ kind: "blocked" })
    expect(f.effects()).toBe(0)
    expect(f.claims()).toBe(0)
  })

  test("owner generation transfer after verdict prevents using stale ticket", async () => {
    const f = fixture()
    const verdict = await Effect.runPromise(f.run({ review: () => Effect.sync(() => {
      f.change({ generation: 8, ownerID: "runtime-owner:new" })
      return grant
    }) }))
    expect(verdict).toMatchObject({ kind: "blocked" })
    expect(f.effects()).toBe(0)
  })

  test("human Stop and permission revocation after verdict win", async () => {
    for (const mutation of [
      { userState: "stopped" as const },
      { userState: "paused" as const },
      { permission: "denied" as const },
      { permission: "unknown" as const },
    ]) {
      const f = fixture()
      const verdict = await Effect.runPromise(f.run({ review: () => Effect.sync(() => {
        f.change(mutation)
        return grant
      }) }))
      expect(verdict).toMatchObject({ kind: "blocked" })
      expect(f.effects()).toBe(0)
    }
  })

  test("changed digest, target nonce, leaf or caller decision identity cannot approve", async () => {
    for (const mutation of [
      { argsDigest: "f".repeat(64) },
      { proposalNonce: "wrong-nonce" },
      { leaf: "different-leaf" },
      { callID: "different-call" },
    ]) {
      const f = fixture()
      const result = await Effect.runPromise(f.run({
        review: () => Effect.succeed({ ...grant, action: { ...action, ...mutation } }),
      }))
      expect(result).toMatchObject({ kind: "blocked" })
      expect(f.effects()).toBe(0)
    }
  })

  test("expired verdict, disabled pair, unsupported leaf and missing enforcement are non-authorizing", async () => {
    for (const mutation of [
      { now: 6_000 },
      { pair: { ...pair, enabled: false } },
      { pair: { ...pair, policy: { ...pair.policy, tier: "guidance" as const } } },
      { supportedLeaf: false },
    ]) {
      const f = fixture()
      f.change(mutation)
      const result = await Effect.runPromise(f.run())
      expect(result).toMatchObject({ kind: "blocked" })
      expect(f.effects()).toBe(0)
    }
  })

  test("review failure, rejected reservation or unknown leaf acknowledgment never retry an effect", async () => {
    const a = fixture()
    expect(await Effect.runPromise(a.run({ review: () => Effect.fail(new Error("auditor unavailable")) })))
      .toMatchObject({ kind: "blocked" })
    expect(a.effects()).toBe(0)
    const b = fixture()
    expect(await Effect.runPromise(b.run({ reserve: () => Effect.fail(new Error("reservation ambiguous")) })))
      .toEqual({ kind: "unknown" })
    expect(b.effects()).toBe(0)
    const c = fixture()
    let attempts = 0
    expect(await Effect.runPromise(c.run({
      invokeFakeLeaf: () => Effect.sync(() => { attempts++; throw new Error("lost ack") }),
    }))).toEqual({ kind: "unknown" })
    expect(attempts).toBe(1)
    expect(c.reserved()).toBe(true)
    expect(c.effects()).toBe(0)
  })

  test("model-proposed target ID and observe verdict are not approved ActionKey grants", async () => {
    const f = fixture()
    const bogus = { kind: "approve_action", targetID: "opaque", confidence: "high" }
    expect(await Effect.runPromise(f.run({ review: () => Effect.succeed(bogus as never) })))
      .toMatchObject({ kind: "blocked" })
    expect(f.effects()).toBe(0)
    const g = fixture()
    expect(await Effect.runPromise(g.run({ review: () => Effect.succeed({
      ...grant, kind: "observe",
    } as never) }))).toMatchObject({ kind: "blocked" })
    expect(g.effects()).toBe(0)
  })
  test("unknown, prototype-polluting and oversized JSON args never get a digest", () => {
    expect(digestCanonicalArgs(JSON.parse('{"__proto__":{"admin":true}}'))).toBeNull()
    expect(digestCanonicalArgs({ constructor: "hijack" })).toBeNull()
    expect(digestCanonicalArgs({ created: new Date(0) })).toBeNull()
    expect(digestCanonicalArgs({ payload: "x".repeat(9_000) })).toBeNull()
    expect(digestCanonicalArgs([1, undefined])).toBeNull()
    const cyclic: { child?: unknown } = {}
    cyclic.child = cyclic
    expect(digestCanonicalArgs(cyclic)).toBeNull()
    expect(digestCanonicalArgs({ nested: { a: [true, null, 2.0] } })).toMatch(/^[0-9a-f]{64}$/)
  })

  test("Stop, replaced argument or expiry AFTER a one-shot claim still invokes no leaf", async () => {
    for (const mutation of [
      { userState: "stopped" as const },
      { canonicalArgs: { ...args, content: "changed after claim" } },
      { now: 5_001 },
    ]) {
      const f = fixture()
      let claims = 0
      const result = await Effect.runPromise(f.run({
        reserve: () => Effect.sync(() => {
          claims++
          f.change(mutation)
          return true
        }),
      }))
      expect(result).toMatchObject({ kind: "blocked" })
      expect(claims).toBe(1)
      expect(f.effects()).toBe(0)
    }
  })

  test("new objective, different worker, different physical attempt and foreign leaf are denied", async () => {
    for (const mutation of [
      { objectiveRevision: action.objectiveRevision + 1 },
      { workerSessionID: SessionID.make("ses_other_worker") },
      { executionGeneration: action.executionGeneration + 1 },
      { workerRootMessageID: SessionMessage.ID.make("msg_other_root") },
      { attemptID: "other-attempt" },
    ]) {
      const f = fixture()
      const verdict = await Effect.runPromise(f.run({
        review: () => Effect.succeed({ ...grant, action: { ...action, ...mutation } }),
      }))
      expect(verdict).toMatchObject({ kind: "blocked" })
      expect(f.effects()).toBe(0)
    }
  })

  test("missing auditor, scope drift and nonmonotonic host clock cannot approve", async () => {
    const cases: Array<Partial<LabActionSnapshot>> = [
      { pair: { ...pair, auditorSessionID: null } },
      { pair: { ...pair, scope: { ...pair.scope, workerSessionID: SessionID.make("ses_foreign") } } },
      { pair: { ...pair, scope: { ...pair.scope, directory: "/foreign/workspace" } } },
      { now: 999 },
    ]
    for (const change of cases) {
      const f = fixture()
      const result = await Effect.runPromise(f.run({
        review: () => Effect.sync(() => { f.change(change); return grant }),
      }))
      expect(result).toMatchObject({ kind: "blocked" })
      expect(f.effects()).toBe(0)
    }
  })

  test("frozen witness cannot outlive independently advanced host clock", async () => {
    const a = fixture()
    // Same readCurrent snapshot on all three reads, while separate host time moves.
    const result = await Effect.runPromise(a.run({
      review: () => Effect.sync(() => { a.clock(10_000); return grant }),
    }))
    expect(result).toMatchObject({ kind: "blocked" })
    expect(a.effects()).toBe(0)
    expect(a.claims()).toBe(0)

    const b = fixture()
    b.clock(10_000)
    expect(await Effect.runPromise(b.run())).toMatchObject({ kind: "blocked" })
    expect(b.effects()).toBe(0)
  })

})
