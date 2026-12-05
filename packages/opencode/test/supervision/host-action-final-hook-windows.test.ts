/**
 * T10 final-hook transfer windows — coordinator-owned RED falsifiers (LAB ONLY).
 *
 * These tests are EXPECTED TO FAIL against the current tree. Each proves one
 * window where `applyHostActionGate` + disposable SQLite CAS + actual V1
 * WriteTool + fixture final hook do NOT enforce what a production gate would
 * need. Do NOT relabel failures as green; close the windows at the
 * authoritative owners (action-admission.ts, tool/write.ts) first.
 *
 * Fixture is a self-contained copy of the host-action-native-write lab setup
 * (plus hook-mode/precreate controls) so no supervisor-owned file is edited.
 * No model, customer file, or external I/O. Synthetic enforced pair only.
 */
import { afterEach, describe, expect } from "bun:test"
import { Effect } from "effect"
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
const worker = SessionID.make("ses_t10_hookwin_worker")
const auditor = SessionID.make("ses_t10_hookwin_auditor")
const project = ProjectID.make("prj_t10_hookwin")
const workspace = WorkspaceID.make("wrk_t10_hookwin")
const ownerID = "runtime-owner:t10-hookwin"
const generation = 3
const ownerToken = { ownerID, generation }

const setup = Effect.fn("T10HookWin.setup")(function* () {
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
    name: "t10-hookwin", time_used: 1,
  }).run()
  const base = {
    project_id: project, workspace_id: workspace, directory: instance.directory,
    version: "test", title: "T10 hook windows", slug: "t10-hookwin",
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
  yield* db.update(SupervisionPairTable)
    .set({ policy: { ...guidance, tier: "enforced" } })
    .where(eq(SupervisionPairTable.worker_session_id, worker)).run()
  const pair = yield* repo.current(scope)
  if (!pair) return yield* Effect.die("disposable CSM pairing missing")

  const filename = path.join(instance.directory, "hookwin-target.txt")
  const args = { filePath: filename, content: "exactly-approved-fixture\n" }
  const digest = digestCanonicalArgs(args)
  if (!digest) return yield* Effect.die("invalid canonical args in fixture")
  const action: Supervision.ActionKey = {
    ...pair.key, objectiveRevision: pair.objectiveRevision,
    workerRootMessageID: SessionMessage.ID.make("msg_t10_hookwin_root"),
    executionGeneration: generation, attemptID: "t10-hookwin-attempt-1",
    sequence: 1, callID: "tool_call_hookwin_1", leaf: "write",
    argsDigest: digest, proposalNonce: "t10-hookwin-nonce",
  }

  let humanPermission: HostActionWitness["humanPermission"] = "allowed"
  let userState: HostActionWitness["userState"] = "running"
  let route: HostActionWitness["route"] = "direct_host_write"
  let normalizedArgs = args
  let afterAsk: (() => Effect.Effect<unknown, unknown>) | undefined
  let hookMode: "strict" | "passThenDeny" | "passThenAbort" = "strict"
  let leafCalls = 0
  let asked = 0
  let finalGuards = 0

  const readHost = (): Effect.Effect<HostActionWitness> => Effect.sync(() => ({
    action, execution: ownerToken, normalizedArgs,
    currentRootMessageID: action.workerRootMessageID,
    currentAttemptID: action.attemptID,
    currentCallID: action.callID, currentLeaf: "write",
    producedThrough: action.sequence, evidenceRefs: ["csm_ev_1"],
    userState, humanPermission, highImpactConsented: true,
    route, supportedLeaf: true, now: Date.now(),
  }))

  const abortController = new AbortController()
  const ctx = {
    sessionID: worker, messageID: MessageID.make("msg_t10_hookwin_part"),
    callID: action.callID, agent: "build",
    abort: abortController.signal, messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.gen(function* () {
      asked++
      if (humanPermission !== "allowed") return yield* Effect.fail(new Error("fixture_human_denied"))
      if (afterAsk) yield* afterAsk()
    }).pipe(Effect.orDie),
    authorizeBeforeWriteMutation: (mutate: {
      filePath: string; relativePath: string; content: string; bom: boolean;
    }) => Effect.gen(function* () {
      finalGuards++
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
      // Models revocation after hook approval but before the syscall: the
      // owner write.ts live recheck probe must refuse. passThenDeny flips
      // permission with no abort signal — the probe re-reads it live.
      // passThenAbort exercises the cooperative abort path.
      if (hookMode === "passThenDeny") humanPermission = "denied"
      if (hookMode === "passThenAbort") abortController.abort()
    }),
    // Owner-threaded live revocation probe: re-reads humanPermission and
    // userState at the last instant before the first atomicWrite.
    recheckBeforeWriteMutation: (_probe: { filePath: string; relativePath: string }) =>
      humanPermission !== "allowed" || userState !== "running"
        ? Effect.fail(new Error("native_write_live_revocation_pre_syscall"))
        : Effect.void,
  }

  const invokeLeaf = (frozen: unknown) => Effect.gen(function* () {
    leafCalls++
    return yield* leaf.execute(frozen as typeof args, ctx)
  })
  const run = (overrides: Partial<Parameters<typeof applyHostActionGate>[0]> & { markArgsNoop?: boolean } = {}) =>
    applyHostActionGate({
      scope, repository: repo, executionOwner, readHost,
      review: (targetID) => Effect.succeed({
        kind: "approve_action", targetID, confidence: "high",
        reason: "Synthetic fixture decision", evidenceRefs: ["csm_ev_1"],
      }),
      invokeLeaf,
      isNoop: overrides.markArgsNoop ? () => true : undefined,
      ...(Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== "markArgsNoop"))),
    })
  const exists = () => Effect.promise(() => fs.stat(filename).then(() => true, () => false))
  return {
    db, repo, scope, args, filename, action, run, exists,
    effects: () => leafCalls, asks: () => asked, guards: () => finalGuards,
    afterPermissionAsk: (fn: () => Effect.Effect<unknown, unknown>) => { afterAsk = fn },
    setUserState: (next: HostActionWitness["userState"]) => { userState = next },
    abortAfterAsk: () => { abortController.abort() },
    setHookMode: (next: typeof hookMode) => { hookMode = next },
    precreateIdenticalFile: () => Effect.promise(() => fs.writeFile(filename, args.content, "utf8")),
  }
})

describe("T10 final-hook windows (LAB ONLY)", () => {
  it.instance("RED1 abort after final hook is denied before bytes (owner post-hook abort check)", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      // Abort arrives between hook return and atomicWrite: the owner
      // post-hook ctx.abort check in write.ts must refuse before bytes.
      f.setHookMode("passThenAbort")
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(yield* f.exists()).toBe(false)
    }))

  it.instance("RED2 byte-identical pre-existing file is rejected without witnesses or claim (owner no-op detection)", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.precreateIdenticalFile()
      const outcome = yield* f.run({ markArgsNoop: true })
      expect(outcome.kind).toBe("blocked")
      expect(f.asks()).toBe(0)
      expect(f.guards()).toBe(0)
      expect(f.effects()).toBe(0)
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(0)
      // A positively identified no-op must not leave a durable approved
      // decision stuck as issued/pending after the leaf was never invoked.
      const receipts = yield* f.repo.history(f.scope, 5)
      expect(receipts.some((receipt) => receipt.disposition === "rejected")).toBe(true)
      expect(receipts.every((receipt) => receipt.disposition !== "applied")).toBe(true)
    }))

  it.instance("RED3 permission denied after final hook success must not reach disk (owner live recheck probe)", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.setHookMode("passThenDeny")
      const outcome = yield* f.run()
      expect(outcome.kind).toBe("unknown")
      expect(f.guards()).toBe(1)
      expect(yield* f.exists()).toBe(false)
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(1)
    }))
})
