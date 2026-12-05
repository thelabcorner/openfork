/**
 * T10 bounded LAB-only integration: genuine host action-admission orchestration,
 * disposable Core SQLite action claim and the actual V1 WriteTool leaf.
 *
 * NOT production dispatch; ALL Session/permission/attempt data is test fixture.
 * Normal enable(enforced) rejects. No model, customer file or external I/O.
 *
 * The final write hook is not atomic with a subsequent host Stop: these tests
 * prove timing windows at chosen deterministic checkpoints, not universal
 * tool-surface parity or safe production enforcement.
 */
import { afterEach, describe, expect } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { eq } from "drizzle-orm"
import fs from "node:fs/promises"
import path from "node:path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { RuntimeOwnerTable } from "@opencode-ai/core/runtime-owner.sql"
import { SessionExecutionOwnerTable } from "@opencode-ai/core/session/execution-owner.sql"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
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
import { applyHostActionGate, type HostActionWitness } from "../../src/supervision/action-admission"
import { digestCanonicalArgs } from "../../src/supervision/action-canonical"

afterEach(async () => { await disposeAllInstances() })
const it = testEffect(LayerNode.compile(LayerNode.group([
  Database.node, Repository.node, SessionExecutionOwner.node,
  LSP.node, FSUtil.node, EventV2Bridge.node, Format.node,
  CrossSpawnSpawner.node, Truncate.node, Agent.node,
])))
const worker = SessionID.make("ses_t10_host_write_v1_lab")
const auditor = SessionID.make("ses_t10_host_write_auditor")
const project = ProjectID.make("prj_t10_host_write")
const workspace = WorkspaceID.make("wrk_t10_host_write")
const ownerID = "runtime-owner:t10-host-native-write"
const generation = 3
const ownerToken = { ownerID, generation }

const setup = Effect.fn("T10HostNativeWriteLab.setup")(function* () {
  const instance = yield* TestInstance
  const { db } = yield* Database.Service
  const repo = yield* Repository.Service
  const executionOwner = yield* SessionExecutionOwner.Service
  const tool = yield* WriteTool
  const leaf = yield* tool.init()
  const scope: Supervision.Scope = {
    workerSessionID: worker, projectID: project,
    workspaceID: workspace, directory: instance.directory,
  }
  yield* db.insert(ProjectTable).values({
    id: project, worktree: AbsolutePath.make(instance.directory), sandboxes: [],
  }).run()
  yield* db.insert(WorkspaceTable).values({
    id: workspace, project_id: project, type: "local",
    name: "t10-gated-native-write", time_used: 1,
  }).run()
  const base = {
    project_id: project, workspace_id: workspace, directory: instance.directory,
    version: "test", title: "T10 native write lab", slug: "t10-gated-native-write",
  }
  yield* db.insert(SessionTable).values([
    { ...base, id: worker, agent: "build" },
    { ...base, id: auditor, parent_id: worker,
      metadata: { specialAgent: "supervision_auditor",
        specialAgentOwnerKind: "session", specialAgentOwnerID: worker } },
  ]).run()
  yield* db.insert(RuntimeOwnerTable).values({
    id: ownerID, pid: 1, started_at: 1, heartbeat_at: 1, control_epoch: 0,
  }).run()
  yield* db.insert(SessionExecutionOwnerTable).values({
    session_id: worker, generation, owner_id: ownerID,
    acquired_at: 1, interrupt_generation: null, recovery_owner_id: null,
  }).run()
  const guidance: Supervision.Policy = {
    tier: "guidance", allowCrossRoute: false,
    model: Model.Ref.make({
      providerID: Provider.ID.make("test"), id: Model.ID.make("fixture"),
    }),
  }
  const pair0 = yield* repo.enable({
    scope, policy: guidance, expectedRevision: 0,
    consent: { experimentalOptIn: true, dataSharing: false },
  })
  yield* repo.bindAuditor({
    scope, key: pair0.key, expectedRevision: pair0.revision, auditorSessionID: auditor,
  })
  // ONLY this temporary database is coerced into enforced for the test.
  yield* db.update(SupervisionPairTable)
    .set({ policy: { ...guidance, tier: "enforced" } })
    .where(eq(SupervisionPairTable.worker_session_id, worker)).run()
  const pair = yield* repo.current(scope)
  if (!pair) return yield* Effect.die("disposable CSM pairing missing")

  const filename = path.join(instance.directory, "native-host-gated.txt")
  const args = { filePath: filename, content: "exactly-approved-fixture\n" }
  const digest = digestCanonicalArgs(args)
  if (!digest) return yield* Effect.die("invalid canonical args in fixture")
  const action: Supervision.ActionKey = {
    ...pair.key, objectiveRevision: pair.objectiveRevision,
    workerRootMessageID: SessionMessage.ID.make("msg_t10_native_host_root"),
    executionGeneration: generation, attemptID: "t10-native-host-attempt-1",
    sequence: 1, callID: "tool_call_native_write_1", leaf: "write",
    argsDigest: digest, proposalNonce: "t10-host-offered-opaque-nonce",
  }

  let humanPermission: HostActionWitness["humanPermission"] = "allowed"
  let userState: HostActionWitness["userState"] = "running"
  let route: HostActionWitness["route"] = "direct_host_write"
  let normalizedArgs = args
  let afterAsk: (() => Effect.Effect<unknown, unknown>) | undefined
  let leafCalls = 0
  let asked = 0
  let finalGuards = 0
  let corruptLeafArgs = false

  const readHost = (): Effect.Effect<HostActionWitness> => Effect.sync(() => ({
    action, execution: ownerToken, normalizedArgs,
    currentRootMessageID: action.workerRootMessageID,
    currentAttemptID: action.attemptID,
    currentCallID: action.callID, currentLeaf: "write",
    producedThrough: action.sequence, evidenceRefs: ["csm_ev_1"],
    userState, humanPermission, highImpactConsented: true,
    route, supportedLeaf: true, now: Date.now(),
  }))

  const ctx = {
    sessionID: worker, messageID: MessageID.make("msg_t10_native_tool_part"),
    callID: action.callID, agent: "build",
    abort: new AbortController().signal, messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.gen(function* () {
      asked++
      if (humanPermission !== "allowed") return yield* Effect.fail(new Error("fixture_human_denied"))
      // Inject operator Stop AFTER normal permission resolves, BEFORE native
      // write obtains its file lock and final authorization witness.
      if (afterAsk) yield* afterAsk()
    }).pipe(Effect.orDie),
    authorizeBeforeWriteMutation: (mutate: {
      filePath: string; relativePath: string; content: string; bom: boolean;
    }) => Effect.gen(function* () {
      finalGuards++
      // The native leaf provides the resolved target and actual bytes. Its
      // relativePath is display metadata relative to InstanceState.worktree,
      // which need not equal the disposable test instance directory.
      if (path.resolve(mutate.filePath) !== path.resolve(filename) ||
        mutate.content !== args.content || mutate.bom) {
        return yield* Effect.fail(new Error("native_write_args_not_approved"))
      }
      const currentPair = yield* repo.current(scope)
      const currentOwner = yield* db.select().from(SessionExecutionOwnerTable)
        .where(eq(SessionExecutionOwnerTable.session_id, worker)).get()
      if (!currentPair?.enabled || currentPair.policy.tier !== "enforced" ||
        currentPair.key.epoch !== pair.key.epoch ||
        currentPair.key.supervisionID !== pair.key.supervisionID ||
        currentPair.objectiveRevision !== pair.objectiveRevision ||
        currentOwner?.owner_id !== ownerID ||
        currentOwner?.generation !== generation ||
        currentOwner?.interrupt_generation !== null ||
        currentOwner?.recovery_owner_id !== null ||
        humanPermission !== "allowed") {
        return yield* Effect.fail(new Error("native_write_final_owner_or_permission_changed"))
      }
    }),
  }

  const invokeLeaf = (frozen: unknown) => Effect.gen(function* () {
    leafCalls++
    const checked = frozen as typeof args
    return yield* leaf.execute(
      corruptLeafArgs ? { ...checked, content: "altered-unapproved-bytes" } : checked,
      ctx,
    )
  })
  const run = (overrides: Partial<Parameters<typeof applyHostActionGate>[0]> = {}) =>
    applyHostActionGate({
      scope, repository: repo, executionOwner, readHost,
      review: (targetID) => Effect.succeed({
        kind: "approve_action", targetID, confidence: "high",
        reason: "Synthetic fixture decision", evidenceRefs: ["csm_ev_1"],
      }),
      invokeLeaf,
      ...overrides,
    })
  const exists = () => Effect.promise(() => fs.stat(filename).then(() => true, () => false))
  return {
    db, repo, scope, args, filename, action, run, exists,
    effects: () => leafCalls, asks: () => asked, guards: () => finalGuards,
    afterPermissionAsk: (fn: () => Effect.Effect<unknown, unknown>) => { afterAsk = fn },
    setHumanPermission: (next: HostActionWitness["humanPermission"]) => { humanPermission = next },
    setUserState: (next: HostActionWitness["userState"]) => { userState = next },
    setRoute: (next: HostActionWitness["route"]) => { route = next },
    setNormalizedArgs: (next: typeof args) => { normalizedArgs = next },
    corruptLeaf: () => { corruptLeafArgs = true },
  }
})

describe("T10 new host action adapter -> actual V1 WriteTool final effect (LAB ONLY)", () => {
  it.instance("genuine host-reviewed approval + durable claim enters real native write exactly once", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("executed")
      expect(f.effects()).toBe(1)
      expect(f.asks()).toBe(1)
      expect(f.guards()).toBe(1)
      expect(yield* f.exists()).toBe(true)
      expect(yield* Effect.promise(() => fs.readFile(f.filename, "utf8")))
        .toBe(f.args.content)
      const claims = yield* f.db.select().from(SupervisionActionClaimTable).all()
      expect(claims).toHaveLength(1)
      expect((yield* f.repo.receipt(f.scope, claims[0]!.decision_id))?.disposition)
        .toBe("applied")
      expect((yield* f.run()).kind).toBe("already_reserved")
      expect(f.effects()).toBe(1)
      expect((yield* f.repo.status(f.scope))?.capabilities.enforce).toBe(false)
    }))

  it.instance("byte-identical existing native write cannot be reported applied when host lacks isNoop witness", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* Effect.promise(() => fs.writeFile(f.filename, f.args.content, "utf8"))
      // Deliberately omit adapter isNoop: fail closed even if an indirect
      // host route forgets the pre-reservation no-op witness.
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(f.effects()).toBe(1)
      expect(f.asks()).toBe(0)
      expect(f.guards()).toBe(0)
      expect(yield* Effect.promise(() => fs.readFile(f.filename, "utf8"))).toBe(f.args.content)
      const claims = yield* f.db.select().from(SupervisionActionClaimTable).all()
      expect(claims).toHaveLength(1)
      const stored = yield* f.repo.receipt(f.scope, claims[0]!.decision_id)
      // A physically reserved but failing leaf must TERMINALLY become
      // unknown, not stay issued where a later direct settlement could
      // incorrectly advance the claim to admitted/applied.
      expect(stored?.disposition).toBe("unknown")
      const replaySettlement = yield* f.repo.transition({
        scope: f.scope, id: claims[0]!.decision_id,
        key: f.action, expected: "issued", next: "admitted",
        action: f.action, execution: { ownerID, generation },
        detail: "improper settlement after leaf returned no effect",
      }).pipe(Effect.exit)
      expect(replaySettlement._tag).toBe("Failure")
      expect((yield* f.run()).kind).toBe("already_reserved")
    }))

  it.instance("held model review cannot call native write, prompt permission or durable claim", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const entered = yield* Deferred.make<void>()
      const released = yield* Deferred.make<unknown>()
      const pending = yield* f.run({
        review: (targetID) => Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          return yield* Deferred.await(released).pipe(Effect.map((decision) => ({
            kind: "veto", targetID, confidence: "high",
            reason: "Synthetic veto", evidenceRefs: ["csm_ev_1"],
          })))
        }),
      }).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      expect(f.effects()).toBe(0)
      expect(f.asks()).toBe(0)
      expect(yield* f.exists()).toBe(false)
      yield* Deferred.succeed(released, null)
      expect((yield* Fiber.join(pending)).kind).toBe("vetoed")
      expect(f.effects()).toBe(0)
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(0)
    }))

  it.instance("Stop after human edit approval is denied at native final write boundary", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.afterPermissionAsk(() => f.db.update(SessionExecutionOwnerTable)
        .set({ interrupt_generation: 1, interrupt_reason: "operator" })
        .where(eq(SessionExecutionOwnerTable.session_id, worker)).run())
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(f.effects()).toBe(1)
      expect(f.asks()).toBe(1)
      expect(f.guards()).toBe(1)
      expect(yield* f.exists()).toBe(false)
      expect((yield* f.repo.status(f.scope))?.latestDisposition).toBe("unknown")
    }))

  it.instance("revocation after human prompt still blocks actual native bytes", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.afterPermissionAsk(() => Effect.sync(() => f.setHumanPermission("denied")))
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(f.effects()).toBe(1)
      expect(f.guards()).toBe(1)
      expect(yield* f.exists()).toBe(false)
    }))

  it.instance("wrong final content bypasses host proposal snapshot but not leaf-owned guard", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.corruptLeaf()
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(f.effects()).toBe(1)
      expect(f.guards()).toBe(1)
      expect(yield* f.exists()).toBe(false)
    }))

  it.instance("unsupported route is denied before any native permission, claim or file operation", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.setRoute("unsupported")
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("blocked")
      expect(f.effects()).toBe(0)
      expect(f.asks()).toBe(0)
      expect(f.guards()).toBe(0)
      expect(yield* f.exists()).toBe(false)
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(0)
    }))
})
