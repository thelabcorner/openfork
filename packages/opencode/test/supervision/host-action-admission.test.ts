/**
 * T10 host action gate: real disposable filesystem leaf + durable Core receipt.
 *
 * LAB L0 ONLY, not installed in SessionTools, native provider adapters,
 * the nested Code gateway or external MCP. No hosted models or customer files.
 */
import { afterEach, describe, expect } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { eq } from "drizzle-orm"
import * as fs from "node:fs/promises"
import path from "node:path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionExecutionOwnerTable } from "@opencode-ai/core/session/execution-owner.sql"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { RuntimeOwnerTable } from "@opencode-ai/core/runtime-owner.sql"
import { SupervisionPairTable } from "@opencode-ai/core/supervision/sql"
import * as Repository from "@opencode-ai/core/supervision/repository"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { TestInstance, disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { applyHostActionGate, type HostActionWitness } from "../../src/supervision/action-admission"
import { digestCanonicalArgs } from "../../src/supervision/action-canonical"

afterEach(async () => { await disposeAllInstances() })
const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, Repository.node, SessionExecutionOwner.node])))
const worker = SessionID.make("ses_t10_host_action_lab")
const auditor = SessionID.make("ses_t10_host_action_auditor")
const project = ProjectID.make("prj_t10_host_action")
const workspace = WorkspaceID.make("wrk_t10_host_action")
const ownerID = "runtime-owner:t10-host-action"
const generation = 7

const setup = Effect.gen(function* () {
  const instance = yield* TestInstance
  const { db } = yield* Database.Service
  const repo = yield* Repository.Service
  const executionOwner = yield* SessionExecutionOwner.Service
  const scope: Supervision.Scope = {
    workerSessionID: worker, projectID: project, workspaceID: workspace,
    directory: instance.directory,
  }
  yield* db.insert(ProjectTable).values({
    id: project, worktree: AbsolutePath.make(instance.directory), sandboxes: [],
  }).run()
  yield* db.insert(WorkspaceTable).values({
    id: workspace, project_id: project, type: "local", name: "host-action-lab", time_used: 1,
  }).run()
  const base = { project_id: project, workspace_id: workspace,
    directory: instance.directory, version: "test", title: "host-action-lab", slug: "host-action-lab" }
  yield* db.insert(SessionTable).values([
    { ...base, id: worker, agent: "build" },
    { ...base, id: auditor, parent_id: worker, metadata: {
      specialAgent: "supervision_auditor", specialAgentOwnerKind: "session",
      specialAgentOwnerID: worker,
    } },
  ]).run()
  yield* db.insert(RuntimeOwnerTable).values({
    id: ownerID, pid: 1, started_at: 1, heartbeat_at: 1, control_epoch: 0,
  }).run()
  yield* db.insert(SessionExecutionOwnerTable).values({
    session_id: worker, generation, owner_id: ownerID, acquired_at: 1,
    interrupt_generation: null, recovery_owner_id: null,
  }).run()
  const policy: Supervision.Policy = {
    tier: "guidance", allowCrossRoute: false,
    model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test-model") }),
  }
  const enabled = yield* repo.enable({
    scope, policy, expectedRevision: 0,
    consent: { experimentalOptIn: true, dataSharing: false },
  })
  yield* repo.bindAuditor({
    scope, key: enabled.key, expectedRevision: enabled.revision, auditorSessionID: auditor,
  })
  // Synthetic fixture only: normal Core enable(enforced) remains refused.
  yield* db.update(SupervisionPairTable).set({ policy: { ...policy, tier: "enforced" } })
    .where(eq(SupervisionPairTable.worker_session_id, worker)).run()
  const pair = yield* repo.current(scope)
  if (!pair) return yield* Effect.die("pair unavailable")
  const filename = path.join(instance.directory, "actual-host-leaf.txt")
  const args = { filePath: filename, content: "T10 real test-only file contents\n" }
  const digest = digestCanonicalArgs(args)
  if (!digest) return yield* Effect.die("canonical args invalid")
  const action: Supervision.ActionKey = {
    ...pair.key, objectiveRevision: pair.objectiveRevision,
    workerRootMessageID: SessionMessage.ID.make("msg_t10_real_user_root"),
    executionGeneration: generation, attemptID: "physical-t10-real-attempt",
    sequence: 1, callID: "actual-t10-call", leaf: "write",
    argsDigest: digest, proposalNonce: "host-minted-nonce",
  }
  let input = args
  let humanPermission: HostActionWitness["humanPermission"] = "allowed"
  let userState: HostActionWitness["userState"] = "running"
  let effectCount = 0
  const readHost = (): Effect.Effect<HostActionWitness> => Effect.sync(() => ({
    action, execution: { ownerID, generation }, normalizedArgs: input,
    currentRootMessageID: action.workerRootMessageID,
    currentAttemptID: action.attemptID, currentCallID: action.callID,
    currentLeaf: "write", producedThrough: action.sequence,
    evidenceRefs: ["csm_ev_1"], userState, humanPermission,
    highImpactConsented: true, route: "direct_host_write", supportedLeaf: true,
    now: Date.now(),
  }))
  const run = (modelKind: "approve_action" | "veto" = "approve_action",
    overrides: Partial<Parameters<typeof applyHostActionGate>[0]> = {}) =>
    applyHostActionGate({
      scope, repository: repo, executionOwner, readHost,
      review: (targetID) => Effect.succeed({
        kind: modelKind, targetID, confidence: "high" as const,
        reason: "Bounded synthetic auditor verdict", evidenceRefs: ["csm_ev_1"],
      }),
      invokeLeaf: (canonicalArgs) => Effect.tryPromise(() => {
        effectCount++
        const passed = canonicalArgs as typeof args
        return fs.writeFile(passed.filePath, passed.content, "utf8")
      }),
      ...overrides,
    })
  const exists = () => Effect.promise(() => fs.stat(filename).then(() => true, () => false))
  return { scope, pair, repo, db, executionOwner, action, args, run, exists,
    readHost, filename, effects: () => effectCount,
    setPermission: (value: HostActionWitness["humanPermission"]) => { humanPermission = value },
    setUserState: (value: HostActionWitness["userState"]) => { userState = value },
    setArgs: (value: typeof args) => { input = value },
  }
})

describe("T10 exact host materialization and real disposable leaf (LAB L0)", () => {
  it.instance("opaque auditor veto holds a real filesystem leaf at zero effects", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const entered = yield* Deferred.make<void>()
      const verdict = yield* Deferred.make<unknown>()
      const task = yield* f.run("veto", { review: () => Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined)
        return yield* Deferred.await(verdict)
      }) }).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      expect(yield* f.exists()).toBe(false)
      expect(f.effects()).toBe(0)
      yield* Deferred.succeed(verdict, {
        kind: "veto", targetID: "csm_target_invalid", confidence: "high",
        reason: "Reject exact action", evidenceRefs: ["csm_ev_1"],
      })
      // An unoffered model target is not a veto grant and still blocks leaf.
      expect((yield* Fiber.join(task)).kind).toBe("blocked")
      expect(yield* f.exists()).toBe(false)
      expect(f.effects()).toBe(0)
    }), 40_000)

  it.instance("exact host-offered approval commits one real file and applied durable receipt", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const result = yield* f.run()
      expect(result.kind).toBe("executed")
      expect(f.effects()).toBe(1)
      expect(yield* f.exists()).toBe(true)
      expect(yield* Effect.promise(() => fs.readFile(f.filename, "utf8"))).toBe(f.args.content)
      expect((yield* f.repo.status(f.scope))?.latestDisposition).toBe("applied")
      expect((yield* f.repo.status(f.scope))?.capabilities.enforce).toBe(false)
      expect((yield* f.run()).kind).toBe("already_reserved")
      expect(f.effects()).toBe(1)
    }), 40_000)

  it.instance("an approved model cannot overrule human permission or changed normalized args", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const rejected = yield* f.run("approve_action", {
        review: (targetID) => Effect.sync(() => {
          f.setPermission("denied")
          return { kind: "approve_action", targetID, confidence: "high", reason: "model allowed",
            evidenceRefs: ["csm_ev_1"] }
        }),
      })
      expect(rejected.kind).toBe("blocked")
      expect(f.effects()).toBe(0)
      f.setPermission("allowed")
      const changed = yield* f.run("approve_action", {
        review: (targetID) => Effect.sync(() => {
          f.setArgs({ ...f.args, content: "different bytes" })
          return { kind: "approve_action", targetID, confidence: "high", reason: "model allowed",
            evidenceRefs: ["csm_ev_1"] }
        }),
      })
      expect(changed.kind).toBe("blocked")
      expect(f.effects()).toBe(0)
      expect(yield* f.exists()).toBe(false)
    }), 40_000)

  it.instance("operator Stop after durable reservation prevents side effect and cannot be replayed", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const raced = {
        ...f.repo,
        reserveAction: (input: Repository.ActionReservationInput) =>
          f.repo.reserveAction(input).pipe(Effect.tap(() =>
            f.db.update(SessionExecutionOwnerTable)
              .set({ interrupt_generation: 1, interrupt_reason: "operator" })
              .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
              .pipe(Effect.orDie),
          )),
      }
      const outcome = yield* f.run("approve_action", { repository: raced })
      expect(outcome.kind).toBe("unknown")
      expect(f.effects()).toBe(0)
      expect(yield* f.exists()).toBe(false)
      expect((yield* f.repo.status(f.scope))?.latestDisposition).toBe("unknown")
      expect((yield* f.repo.status(f.scope))?.blocked).toBe("action_leaf_outcome_unconfirmed")
    }), 40_000)
})
