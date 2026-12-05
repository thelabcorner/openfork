/**
 * T10 DISPOSABLE, CROSS-LAYER INTEGRATION LAB — NOT PRODUCT ENFORCEMENT.
 *
 * Exercises one actual WriteTool filesystem leaf behind an existing LAB-only
 * pre-effect gate and Core's real disposable SQLite reserveAction() CAS.
 * All Session IDs, auditor, permission and execution tokens are test fixtures,
 * NOT authority to gate production sessions or external entry points.
 *
 * Explicitly NOT connected to executeTracked, Code gateway, MCP, or provider
 * native execution. Core normal enable(enforced) continues to refuse.
 */
import { afterEach, describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { eq } from "drizzle-orm"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { RuntimeOwnerTable } from "@opencode-ai/core/runtime-owner.sql"
import { SessionExecutionOwnerTable } from "@opencode-ai/core/session/execution-owner.sql"
import { SupervisionPairTable, SupervisionActionClaimTable } from "@opencode-ai/core/supervision/sql"
import * as Repository from "@opencode-ai/core/supervision/repository"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { LSP } from "@/lsp/lsp"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Format } from "../../src/format"
import { Truncate } from "../../src/tool/truncate"
import { Agent } from "../../src/agent/agent"
import { WriteTool } from "../../src/tool/write"
import { MessageID } from "../../src/session/schema"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import {
  digestCanonicalArgs, runLabPreEffectGate,
  type LabActionSnapshot, type LabGateInput,
} from "../../src/supervision/lab-pre-effect-gate"
import fs from "node:fs/promises"
import path from "node:path"

afterEach(async () => { await disposeAllInstances() })
const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Database.node, Repository.node, LSP.node, FSUtil.node,
      EventV2Bridge.node, Format.node, CrossSpawnSpawner.node,
      Truncate.node, Agent.node,
    ]),
  ),
)
const worker = SessionID.make("ses_csm_t10_durable_native_write_worker")
const auditor = SessionID.make("ses_csm_t10_durable_native_write_auditor")
const projectID = ProjectID.make("csm-t10-disposable-project")
const workspaceID = WorkspaceID.make("wrk_csm_t10_disposable")
const ownerID = "runtime-owner:csm-t10-physical-leaf-lab"
const generation = 1
const execution = { ownerID, generation }
const policy: Supervision.Policy = {
  tier: "guidance", allowCrossRoute: false,
  model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("fixture") }),
}
const exists = (filepath: string) => Effect.promise(() => fs.stat(filepath).then(() => true, () => false))

const setup = Effect.fn("T10DurableNativeWriteLab.setup")(function* () {
  const instance = yield* TestInstance
  const { db } = yield* Database.Service
  const repo = yield* Repository.Service
  const write = yield* WriteTool
  const leaf = yield* write.init()
  const scope: Supervision.Scope = {
    workerSessionID: worker, projectID, workspaceID, directory: instance.directory,
  }
  yield* db.insert(ProjectTable).values({
    id: projectID, worktree: AbsolutePath.make(instance.directory), sandboxes: [],
  }).run()
  yield* db.insert(WorkspaceTable).values({
    id: workspaceID, type: "local", name: "disposable-t10", project_id: projectID, time_used: 1,
  }).run()
  const base = {
    project_id: projectID, directory: instance.directory,
    version: "test", title: "T10 disposable lab", slug: "t10-disposable",
  }
  yield* db.insert(SessionTable).values([
    { ...base, id: worker, workspace_id: workspaceID, agent: "build" },
    { ...base, id: auditor, workspace_id: workspaceID, parent_id: worker,
      metadata: {
        specialAgent: "supervision_auditor", specialAgentOwnerKind: "session",
        specialAgentOwnerID: worker,
      } },
  ]).run()
  yield* db.insert(RuntimeOwnerTable).values({
    id: ownerID, pid: 111, started_at: 1, heartbeat_at: 1, control_epoch: 0,
  }).run()
  yield* db.insert(SessionExecutionOwnerTable).values({
    session_id: worker, generation, owner_id: ownerID,
    acquired_at: 1, interrupt_generation: null, recovery_owner_id: null,
  }).run()

  const enabled = yield* repo.enable({
    scope, policy, expectedRevision: 0,
    consent: { experimentalOptIn: true, dataSharing: false },
  })
  yield* repo.bindAuditor({
    scope, key: enabled.key, expectedRevision: enabled.revision,
    auditorSessionID: auditor,
  })
  // LAB ONLY: production enable(enforced) still refuses. The synthetic DB
  // pair is limited to this disposable test layer. No hosted inference.
  yield* db.update(SupervisionPairTable)
    .set({ policy: { ...policy, tier: "enforced" } })
    .where(eq(SupervisionPairTable.worker_session_id, worker)).run()
  const pair = yield* repo.current(scope)
  if (!pair) return yield* Effect.die("missing disposable pair")

  const filepath = path.join(instance.directory, "actual-native-write.txt")
  const args = { filePath: filepath, content: "single-real-disposable-write\n" }
  const argsDigest = digestCanonicalArgs(args)
  if (!argsDigest) return yield* Effect.die("canonical args unexpected")
  const action: Supervision.ActionKey = {
    ...pair.key, objectiveRevision: pair.objectiveRevision,
    workerRootMessageID: SessionMessage.ID.make("msg_csm_t10_disposable_root"),
    executionGeneration: generation, attemptID: "physical-attempt-disposable",
    sequence: 1, callID: "call-csm-t10-disposable", leaf: "write",
    argsDigest, proposalNonce: "host-minted-disposable-nonce",
  }
  const anchor: Supervision.Frontier = {
    workerSessionID: worker, supervisionID: pair.key.supervisionID,
    epoch: pair.key.epoch, objectiveRevision: action.objectiveRevision,
    workerRootMessageID: action.workerRootMessageID,
    executionGeneration: action.executionGeneration,
    attemptID: action.attemptID, sequence: action.sequence,
  }
  const decision: Supervision.Decision = {
    id: Supervision.DecisionID.create(), kind: "approve_action",
    confidence: "high", reason: "Review approved disposable fixture only",
    evidenceRefs: ["csm_ev_1"], anchor, action, expiresAt: Date.now() + 60_000,
  }
  yield* repo.recordDecision(scope, decision)
  const veto: Supervision.Decision = {
    ...decision, id: Supervision.DecisionID.create(), kind: "veto",
    reason: "No change to disposable fixture",
  }

  let invoked = 0
  let asked = 0
  let finalWriteGuard: ((input: { filePath: string; relativePath: string; content: string; bom: boolean }) => Effect.Effect<void, unknown>) | undefined
  let afterAsk: (() => Effect.Effect<unknown, unknown>) | undefined
  // Deterministic fault injection AFTER durable admission, BEFORE the leaf.
  let afterAdmitted: (() => Effect.Effect<unknown, unknown>) | undefined
  const ctx = {
    sessionID: worker, messageID: MessageID.make("msg_disposable_tool"),
    callID: action.callID, agent: "build",
    abort: new AbortController().signal, messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.gen(function* () { asked++; if (afterAsk) yield* afterAsk().pipe(Effect.orDie) }),
    authorizeBeforeWriteMutation: (details: { filePath: string; relativePath: string; content: string; bom: boolean }) =>
      finalWriteGuard ? finalWriteGuard(details) : Effect.void,
  }
  const readCurrent = () => Effect.gen(function* () {
    const durablePair = yield* repo.current(scope)
    const owner = yield* db.select().from(SessionExecutionOwnerTable)
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).get()
    const currentTime = Date.now()
    return {
      pair: durablePair ?? { ...pair, enabled: false },
      action, ownerID: owner?.owner_id ?? "", generation: owner?.generation ?? -1,
      canonicalArgs: args,
      userState: owner?.interrupt_generation !== null || owner?.recovery_owner_id !== null
        ? "stopped" as const : "running" as const,
      permission: "allowed" as const, supportedLeaf: true, now: currentTime,
    } satisfies LabActionSnapshot
  })
  const run = (overrides: Partial<LabGateInput> = {}) => runLabPreEffectGate({
    proposal: action, readCurrent,
    readHostClock: () => Effect.sync(() => Date.now()),
    review: () => Effect.succeed(decision),
    reserve: () => repo.reserveAction({
      scope, key: pair.key, id: decision.id, action, execution,
    }).pipe(
      Effect.as(true),
      Effect.catch((e) => e.code === "conflict" ? Effect.succeed(false) : Effect.fail(e)),
    ),
    invokeFakeLeaf: () => Effect.gen(function* () {
      // LAB-ONLY composed host adapter: actual durable reservation/settlement
      // around a real native WriteTool leaf. Product has NO such caller yet.
      yield* repo.transition({
        scope, id: decision.id, key: pair.key, action, execution,
        expected: "issued", next: "admitted",
        detail: "lab claimed native write dispatch, not external effect",
      })
      if (afterAdmitted) yield* afterAdmitted()
      // LAB late owner check after the admitted receipt but before any real
      // WriteTool effect. This is NOT atomic with the final filesystem syscall;
      // product execution must provide a trusted host-owned effect fence.
      const nowPair = yield* repo.current(scope)
      const nowOwner = yield* db.select().from(SessionExecutionOwnerTable)
        .where(eq(SessionExecutionOwnerTable.session_id, worker)).get()
      const stale = !nowPair || !nowPair.enabled || nowPair.policy.tier !== "enforced" ||
        nowPair.key.epoch !== pair.key.epoch ||
        nowPair.key.supervisionID !== pair.key.supervisionID ||
        nowPair.objectiveRevision !== pair.objectiveRevision ||
        nowOwner?.owner_id !== execution.ownerID ||
        nowOwner?.generation !== execution.generation ||
        nowOwner?.interrupt_generation !== null ||
        nowOwner?.recovery_owner_id !== null || Date.now() >= decision.expiresAt
      if (stale) {
        // We have not entered the leaf. Preserve the real one-shot claim and
        // settle the admitted intent as UNKNOWN rather than reporting applied
        // or attempting an unsafe replay after a Stop/generation transfer.
        yield* repo.transition({
          scope, id: decision.id, key: pair.key, action, execution,
          expected: "admitted", next: "unknown",
          detail: "lab pre-leaf owner changed; no local write attempted",
        })
        return yield* Effect.fail(new Error("lab_pre_leaf_owner_changed"))
      }
      invoked++
      const wrote = yield* Effect.exit(leaf.execute(args, ctx))
      if (!Exit.isSuccess(wrote)) {
        // A failed/denied final native guard after admission cannot produce an
        // applied effect receipt, and cannot re-enable the claimed action.
        yield* repo.transition({
          scope, id: decision.id, key: pair.key, action, execution,
          expected: "admitted", next: "unknown",
          detail: "native write outcome unknown or final write guard denied",
        })
        return yield* Effect.fail(new Error("native_write_not_applied"))
      }
      yield* repo.transition({
        scope, id: decision.id, key: pair.key, action, execution,
        expected: "admitted", next: "applied",
        detail: "lab observed actual disposable native write success",
      })
    }),
    ...overrides,
  })
  return {
    db, repo, scope, pair, decision, veto, action, filepath, args,
    afterAdmit: (fn: () => Effect.Effect<unknown, unknown>) => { afterAdmitted = fn },
    setFinalWriteGuard: (guard: NonNullable<typeof finalWriteGuard>) => { finalWriteGuard = guard },
    afterPermissionAsk: (fn: () => Effect.Effect<unknown, unknown>) => { afterAsk = fn },
    run, calls: () => invoked, asks: () => asked,
  }
})

describe("T10 disposable true SQLite claim -> actual native WriteTool (LAB ONLY)", () => {
  it.instance("two callers share one physical claim and only one real filesystem effect", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const results = yield* Effect.all([f.run(), f.run()], { concurrency: "unbounded" })
      expect(results.map(x => x.kind).sort()).toEqual(["already_reserved", "executed"])
      expect(f.calls()).toBe(1)
      expect(f.asks()).toBe(1)
      expect(yield* exists(f.filepath)).toBe(true)
      expect(yield* Effect.promise(() => fs.readFile(f.filepath, "utf8")))
        .toBe(f.args.content)
      const claims = yield* f.db.select().from(SupervisionActionClaimTable).all()
      expect(claims).toHaveLength(1)
      expect(claims[0]?.decision_id).toBe(f.decision.id)
      expect((yield* f.repo.receipt(f.scope, f.decision.id))?.disposition)
        .toBe("applied")
      expect((yield* f.repo.status(f.scope))?.capabilities.enforce).toBe(false)
    }))

  it.instance("held auditor veto never reserves SQLite claim or invokes native write", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const entered = yield* Deferred.make<void>()
      const review = yield* Deferred.make<Supervision.Decision>()
      const fiber = yield* f.run({
        review: () => Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          return yield* Deferred.await(review)
        }),
      }).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      expect(yield* exists(f.filepath)).toBe(false)
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(0)
      yield* Deferred.succeed(review, f.veto)
      expect(yield* Fiber.join(fiber)).toEqual({ kind: "vetoed" })
      expect(f.calls()).toBe(0)
      expect(yield* exists(f.filepath)).toBe(false)
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(0)
    }))

  it.instance("operator Stop after committed claim blocks physical write without replaying unknown", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const result = yield* f.run({
        reserve: () => f.repo.reserveAction({
          scope: f.scope, key: f.pair.key, id: f.decision.id,
          action: f.action, execution,
        }).pipe(Effect.tap(() => f.db.update(SessionExecutionOwnerTable)
          .set({ interrupt_generation: 1, interrupt_reason: "operator" })
          .where(eq(SessionExecutionOwnerTable.session_id, worker))
          .run()), Effect.as(true)),
      })
      expect(result.kind).toBe("blocked")
      expect(f.calls()).toBe(0)
      expect(yield* exists(f.filepath)).toBe(false)
      expect((yield* f.repo.status(f.scope))?.blocked)
        .toBe("action_leaf_outcome_unconfirmed")
      expect((yield* f.repo.receipt(f.scope, f.decision.id))?.disposition)
        .toBe("issued")
    }))

  it.instance("generation takeover after committed claim blocks physical write and preserves unknown", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const result = yield* f.run({
        reserve: () => f.repo.reserveAction({
          scope: f.scope, key: f.pair.key, id: f.decision.id,
          action: f.action, execution,
        }).pipe(Effect.tap(() => f.db.update(SessionExecutionOwnerTable)
          .set({ generation: 2 })
          .where(eq(SessionExecutionOwnerTable.session_id, worker))
          .run()), Effect.as(true)),
      })
      expect(result.kind).toBe("blocked")
      expect(f.calls()).toBe(0)
      expect(yield* exists(f.filepath)).toBe(false)
      expect((yield* f.repo.status(f.scope))?.latestDisposition).toBe("unknown")
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(1)
    }))

  it.instance("operator Stop AFTER admitted receipt but BEFORE native leaf still causes ZERO real file effects", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.afterAdmit(() => f.db.update(SessionExecutionOwnerTable)
        .set({ interrupt_generation: 1, interrupt_reason: "operator" })
        .where(eq(SessionExecutionOwnerTable.session_id, worker)).run())
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(f.calls()).toBe(0)
      expect(yield* exists(f.filepath)).toBe(false)
      expect((yield* f.repo.receipt(f.scope, f.decision.id))?.disposition).toBe("unknown")
    }))

  it.instance("owner transfer AFTER admitted receipt but BEFORE native leaf cannot use stale token", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.afterAdmit(() => f.db.update(SessionExecutionOwnerTable)
        .set({ generation: 2 })
        .where(eq(SessionExecutionOwnerTable.session_id, worker)).run())
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(f.calls()).toBe(0)
      expect(yield* exists(f.filepath)).toBe(false)
      expect((yield* f.repo.receipt(f.scope, f.decision.id))?.disposition).toBe("unknown")
    }))

  it.instance("a host-owned last-moment WriteTool veto runs after permission but before bytes", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      let guards = 0
      f.setFinalWriteGuard((input) => Effect.gen(function* () {
        guards++
        expect(f.asks()).toBe(1)
        expect(input.filePath).toBe(f.filepath)
        expect(input.content).toBe(f.args.content)
        expect(input.bom).toBe(false)
        return yield* Effect.fail(new Error("host_pre_effect_veto"))
      }))
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(guards).toBe(1)
      expect(f.calls()).toBe(1)
      expect(yield* exists(f.filepath)).toBe(false)
      expect((yield* f.repo.receipt(f.scope, f.decision.id))?.disposition).toBe("unknown")
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(1)
    }))

  it.instance("user Stop between human permission and WriteTool atomicWrite is seen by final host guard", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.afterPermissionAsk(() => f.db.update(SessionExecutionOwnerTable)
        .set({ interrupt_generation: 1, interrupt_reason: "operator" })
        .where(eq(SessionExecutionOwnerTable.session_id, worker)).run())
      let guards = 0
      f.setFinalWriteGuard(() => Effect.gen(function* () {
        guards++
        const owner = yield* f.db.select().from(SessionExecutionOwnerTable)
          .where(eq(SessionExecutionOwnerTable.session_id, worker)).get()
        if (!owner || owner.interrupt_generation !== null) {
          return yield* Effect.fail(new Error("stop_wins_before_native_write"))
        }
      }))
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(f.asks()).toBe(1)
      expect(guards).toBe(1)
      expect(yield* exists(f.filepath)).toBe(false)
      expect((yield* f.repo.receipt(f.scope, f.decision.id))?.disposition).toBe("unknown")
    }))
})
