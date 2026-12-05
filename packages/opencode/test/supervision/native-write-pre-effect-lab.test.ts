/**
 * T10 native-write integration LAB ONLY. This uses the actual V1 WriteTool
 * leaf against an automatically disposed TestInstance temp directory; it does
 * NOT wire supervision into production dispatch, persist approval, or claim
 * a real Session/permission owner. Synthetic contexts here are test fixtures.
 */
import { afterEach, describe, expect } from "bun:test"
import { Effect, Deferred, Fiber } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { Supervision } from "@opencode-ai/schema/supervision"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { LSP } from "@/lsp/lsp"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Format } from "../../src/format"
import { Truncate } from "../../src/tool/truncate"
import { Agent } from "../../src/agent/agent"
import { WriteTool } from "../../src/tool/write"
import { SessionID, MessageID } from "../../src/session/schema"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import {
  digestCanonicalArgs, runLabPreEffectGate,
  type LabGateInput, type LabActionSnapshot,
} from "../../src/supervision/lab-pre-effect-gate"
import path from "node:path"
import fs from "node:fs/promises"

afterEach(async () => { await disposeAllInstances() })
const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      LSP.node, FSUtil.node, EventV2Bridge.node, Format.node,
      CrossSpawnSpawner.node, Truncate.node, Agent.node,
    ]),
  ),
)
const sessionID = SessionID.make("ses_csm_t10_native_write_lab")
const messageID = MessageID.make("msg_csm_t10_native_write_lab")
const exists = (filepath: string) => Effect.promise(() => fs.stat(filepath).then(() => true, () => false))

const prepare = Effect.fn("T10NativeWriteLab.prepare")(function* (basename = "gate-probe.txt") {
  const instance = yield* TestInstance
  const filepath = path.join(instance.directory, basename)
  const args = { filePath: filepath, content: "authorized-fixture-payload\n" }
  const write = yield* WriteTool
  const def = yield* write.init()

  const pair: Supervision.Pair = {
    key: { workerSessionID: sessionID, supervisionID: Supervision.ID.make("csm_t10_native_write"), epoch: 1 },
    scope: { workerSessionID: sessionID, projectID: ProjectID.make("csm-t10-write-test"),
      workspaceID: null, directory: instance.directory },
    auditorSessionID: SessionID.make("ses_csm_t10_write_test_auditor"),
    enabled: true, revision: 1, objectiveRevision: 1,
    policy: { tier: "enforced", allowCrossRoute: false,
      model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("fixture") }) },
    createdAt: 1, updatedAt: 1,
  }
  const action: Supervision.ActionKey = {
    ...pair.key, objectiveRevision: 1, workerRootMessageID: SessionMessage.ID.make("msg_csm_t10_write_root"),
    executionGeneration: 1, attemptID: "fixture-attempt-1", sequence: 1,
    callID: "fixture-write-call-1", leaf: "native:write",
    argsDigest: digestCanonicalArgs(args)!, proposalNonce: "host-lab-nonce-1",
  }
  const anchor: Supervision.Frontier = {
    workerSessionID: action.workerSessionID, supervisionID: action.supervisionID,
    epoch: action.epoch, objectiveRevision: action.objectiveRevision,
    workerRootMessageID: action.workerRootMessageID,
    executionGeneration: action.executionGeneration,
    attemptID: action.attemptID, sequence: action.sequence,
  }
  const approved: Supervision.Decision = {
    id: Supervision.DecisionID.make("csd_t10_real_write_approved"), kind: "approve_action",
    anchor, action, expiresAt: 10_000,
    confidence: "high", reason: "Host-offered test fixture only", evidenceRefs: ["csm_ev_1"],
  }
  const veto: Supervision.Decision = {
    ...approved, id: Supervision.DecisionID.make("csd_t10_real_write_veto"),
    kind: "veto", reason: "Do not write fixture",
  }
  let current: LabActionSnapshot = {
    pair, action, ownerID: "host-t10-isolated-fixture", generation: 1,
    canonicalArgs: args, userState: "running", permission: "allowed",
    supportedLeaf: true, now: 1_000,
  }
  let clock = 1_000
  let reserved = false
  let reservations = 0
  let leafInvocations = 0
  let permissionAsks = 0
  let permissionGranted = true

  // This Tool.Context belongs strictly to the disposable test fixture, as in
  // test/tool/write.test.ts. Product callers must use their actual host context.
  const ctx = {
    sessionID, messageID, callID: action.callID, agent: "build",
    abort: new AbortController().signal, messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.sync(() => {
      permissionAsks++
      if (!permissionGranted) throw new Error("test fixture permission revoked")
    }),
  }
  const run = (options: Partial<LabGateInput> = {}) => runLabPreEffectGate({
    proposal: action,
    readCurrent: () => Effect.sync(() => current),
    readHostClock: () => Effect.sync(() => clock),
    review: () => Effect.succeed(approved),
    reserve: () => Effect.sync(() => {
      reservations++
      if (reserved) return false
      reserved = true
      return true
    }),
    // Actual native WriteTool invocation. The lab-only callback name is
    // invokeFakeLeaf because the source model is not yet a real dispatcher.
    invokeFakeLeaf: () => Effect.gen(function* () {
      leafInvocations++
      yield* def.execute(args, ctx)
    }),
    ...options,
  })

  return {
    filepath, args, approved, veto, action, pair,
    run,
    state: (delta: Partial<LabActionSnapshot>) => { current = { ...current, ...delta } },
    clock: (time: number) => { clock = time },
    permit: (allow: boolean) => { permissionGranted = allow },
    leafInvocations: () => leafInvocations,
    permissionAsks: () => permissionAsks,
    reservations: () => reservations,
  }
})

describe("T10 isolated real V1 native:write leaf (NO production dispatch integration)", () => {
  it.instance("pending review and veto leave a real temp file absent; never reach permission or leaf", () =>
    Effect.gen(function* () {
      const f = yield* prepare()
      const entered = yield* Deferred.make<void>()
      const reviewed = yield* Deferred.make<Supervision.Decision>()
      const fiber = yield* f.run({ review: () => Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined)
        return yield* Deferred.await(reviewed)
      }) }).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      expect(yield* exists(f.filepath)).toBe(false)
      expect(f.leafInvocations()).toBe(0)
      expect(f.permissionAsks()).toBe(0)
      yield* Deferred.succeed(reviewed, f.veto)
      expect(yield* Fiber.join(fiber)).toEqual({ kind: "vetoed" })
      expect(yield* exists(f.filepath)).toBe(false)
      expect(f.reservations()).toBe(0)
    }))

  it.instance("exact approved native write creates one real file; replay never enters leaf twice", () =>
    Effect.gen(function* () {
      const f = yield* prepare()
      const outcome = yield* Effect.all([f.run(), f.run()], { concurrency: "unbounded" })
      expect(outcome.map(x => x.kind).sort()).toEqual(["already_reserved", "executed"])
      expect(yield* exists(f.filepath)).toBe(true)
      expect(yield* Effect.promise(() => fs.readFile(f.filepath, "utf8"))).toBe(f.args.content)
      expect(f.leafInvocations()).toBe(1)
      expect(f.permissionAsks()).toBe(1)
      expect(f.reservations()).toBe(2)
    }))

  it.instance("changed canonical args, generation transfer, Stop, deny and clock expiry prevent actual leaf", () =>
    Effect.gen(function* () {
      const mutations: Array<(f: Yielded<ReturnType<typeof prepare>>) => void> = [
        (f) => f.state({ canonicalArgs: { ...f.args, content: "stale-args" } }),
        (f) => f.state({ generation: 2, ownerID: "other-owner" }),
        (f) => f.state({ userState: "stopped" }),
        (f) => f.state({ permission: "denied" }),
        (f) => f.clock(15_000),
      ]
      for (let i = 0; i < mutations.length; i++) {
        const f = yield* prepare("blocked-" + i + ".txt")
        const result = yield* f.run({
          review: () => Effect.sync(() => { mutations[i]!(f); return f.approved }),
        })
        expect(result.kind).toBe("blocked")
        expect(f.leafInvocations()).toBe(0)
        expect(yield* exists(f.filepath)).toBe(false)
      }
    }))

  it.instance("revoked native permission rejects at actual WriteTool.ask before atomicWrite", () =>
    Effect.gen(function* () {
      const f = yield* prepare("revocation.txt")
      f.permit(false)
      const result = yield* f.run()
      expect(result.kind).toBe("unknown") // native denial is not success
      expect(f.leafInvocations()).toBe(1) // invoked but native permission stopped the write
      expect(f.permissionAsks()).toBe(1)
      expect(yield* exists(f.filepath)).toBe(false)
    }))

  it.instance("operator Stop during one-shot reservation keeps native write uninvoked", () =>
    Effect.gen(function* () {
      const f = yield* prepare("stopped-after-claim.txt")
      const result = yield* f.run({ reserve: () => Effect.sync(() => {
        f.state({ userState: "stopped" })
        return true
      }) })
      expect(result.kind).toBe("blocked")
      expect(f.leafInvocations()).toBe(0)
      expect(yield* exists(f.filepath)).toBe(false)
    }))
})
type Yielded<A> = A extends import("effect").Effect.Effect<infer R, any, any> ? R : never
