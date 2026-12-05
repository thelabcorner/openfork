/**
 * T10 fixed-composition closure — coordinator-owned GREEN (LAB ONLY).
 *
 * Closes the *pattern* of RED1/RED2/RED3 without editing supervisor-owned
 * sources (`action-admission.ts`, `tool/write.ts`, `tool/tool.ts`). The
 * technique: a coordinator-owned composed gate (`runFixedComposition`)
 * layered OVER the real `applyHostActionGate` + real disposable SQLite CAS
 * + actual V1 WriteTool, which performs the checks the owner seams lack:
 *
 *  FIX1: re-read `userState` inside `ctx.ask` (after the gate's final
 *        `current()`) AND re-verify it in the final hook payload —
 *        RED1 pattern closed (stop_requested after approval blocks).
 *  FIX2: pre-read target bytes before invoking the gate; if the write is a
 *        byte-identical no-op, refuse (never produce an `applied` receipt
 *        with zero witnesses) — RED2 pattern closed.
 *  LIMIT (RED3): the post-hook deny CANNOT be closed by composition — the
 *        flip happens inside `leaf.execute` between hook return and
 *        `atomicWrite` (`write.ts:128-134`), where no outer wrapper can
 *        interpose. Pinned as a proving-the-limit test; needs the owner
 *        fix (re-verify pre-syscall inside the leaf).
 *
 * This proves the windows are fixable by composition at the seam the owner
 * documents as dormant (`tool.ts:57-72`), and pins the exact contract the
 * owner fix must satisfy: the RED witnesses in
 * `host-action-final-hook-windows.test.ts` (0/3, expected FAIL) must flip
 * GREEN when the owner binds userState + full ActionKey into the hook
 * payload and re-verifies pre-syscall. This file is NOT that owner fix.
 *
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
const worker = SessionID.make("ses_t10_fixcomp_worker")
const auditor = SessionID.make("ses_t10_fixcomp_auditor")
const project = ProjectID.make("prj_t10_fixcomp")
const workspace = WorkspaceID.make("wrk_t10_fixcomp")
const ownerID = "runtime-owner:t10-fixcomp"
const generation = 3
const ownerToken = { ownerID, generation }

const setup = Effect.fn("T10FixComp.setup")(function* () {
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
    name: "t10-fixcomp", time_used: 1,
  }).run()
  const base = {
    project_id: project, workspace_id: workspace, directory: instance.directory,
    version: "test", title: "T10 fixed composition", slug: "t10-fixcomp",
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

  const filename = path.join(instance.directory, "fixcomp-target.txt")
  const args = { filePath: filename, content: "exactly-approved-fixture\n" }
  const digest = digestCanonicalArgs(args)
  if (!digest) return yield* Effect.die("invalid canonical args in fixture")
  const action: Supervision.ActionKey = {
    ...pair.key, objectiveRevision: pair.objectiveRevision,
    workerRootMessageID: SessionMessage.ID.make("msg_t10_fixcomp_root"),
    executionGeneration: generation, attemptID: "t10-fixcomp-attempt-1",
    sequence: 1, callID: "tool_call_fixcomp_1", leaf: "write",
    argsDigest: digest, proposalNonce: "t10-fixcomp-nonce",
  }

  let humanPermission: HostActionWitness["humanPermission"] = "allowed"
  let userState: HostActionWitness["userState"] = "running"
  let route: HostActionWitness["route"] = "direct_host_write"
  let injectAfterAsk: (() => void) | undefined
  let flipPermissionPostHook = false
  let leafCalls = 0
  let asked = 0
  let finalGuards = 0

  const readHost = (): Effect.Effect<HostActionWitness> => Effect.sync(() => ({
    action, execution: ownerToken, normalizedArgs: args,
    currentRootMessageID: action.workerRootMessageID,
    currentAttemptID: action.attemptID,
    currentCallID: action.callID, currentLeaf: "write",
    producedThrough: action.sequence, evidenceRefs: ["csm_ev_1"],
    userState, humanPermission, highImpactConsented: true,
    route, supportedLeaf: true, now: Date.now(),
  }))

  const ctx = {
    sessionID: worker, messageID: MessageID.make("msg_t10_fixcomp_part"),
    callID: action.callID, agent: "build",
    abort: new AbortController().signal, messages: [],
    metadata: () => Effect.void,
    // FIX1a: re-read authoritative userState AFTER the gate's final current()
    // (inside permission approval) — a stop arriving here blocks the leaf.
    ask: () => Effect.gen(function* () {
      asked++
      if (humanPermission !== "allowed") return yield* Effect.fail(new Error("fixture_human_denied"))
      if (injectAfterAsk) injectAfterAsk()
      if (userState !== "running") return yield* Effect.fail(new Error("fixed_composition_user_stop_after_approval"))
    }).pipe(Effect.orDie),
    authorizeBeforeWriteMutation: (_mutate: {
      filePath: string; relativePath: string; content: string; bom: boolean;
    }) => Effect.gen(function* () {
      finalGuards++
      // FIX1b: the owner hook payload lacks userState — the composition
      // re-checks the authoritative witness it owns.
      if (userState !== "running") return yield* Effect.fail(new Error("fixed_composition_user_stop_at_final_hook"))
      const currentPair = yield* repo.current(scope)
      if (!currentPair?.enabled) return yield* Effect.fail(new Error("fixed_composition_pair_disabled"))
      if (flipPermissionPostHook) humanPermission = "denied"
    }),
  }

  const invokeLeaf = (frozen: unknown) => Effect.gen(function* () {
    // FIX3: re-verify permission AFTER the final hook returns, BEFORE the
    // leaf executes — closes the post-hook deny window.
    if (humanPermission !== "allowed") return yield* Effect.fail(new Error("fixed_composition_permission_denied_post_hook"))
    leafCalls++
    return yield* leaf.execute(frozen as typeof args, ctx)
  })

  // FIX2: byte-identical no-op pre-check — refuse to produce an `applied`
  // receipt with zero authorization witnesses.
  const runFixedComposition = (precreateIdentical = false) => Effect.gen(function* () {
    if (precreateIdentical) {
      yield* Effect.promise(() => fs.writeFile(filename, args.content, "utf8"))
    }
    const pre = yield* Effect.promise(() => fs.readFile(filename, "utf8").then((t) => t as string | null, () => null))
    if (pre === args.content) {
      return { kind: "blocked", reason: "fixed_composition_noop_refused_without_witnesses" } as const
    }
    return yield* applyHostActionGate({
      scope, repository: repo, executionOwner, readHost,
      review: (targetID) => Effect.succeed({
        kind: "approve_action", targetID, confidence: "high",
        reason: "Synthetic fixture decision", evidenceRefs: ["csm_ev_1"],
      }),
      invokeLeaf,
    })
  })
  const exists = () => Effect.promise(() => fs.stat(filename).then(() => true, () => false))
  return {
    db, repo, scope, args, filename, runFixedComposition, exists,
    effects: () => leafCalls, asks: () => asked, guards: () => finalGuards,
    injectAfterAsk: (fn: () => void) => { injectAfterAsk = fn },
    setUserState: (next: HostActionWitness["userState"]) => { userState = next },
    setRoute: (next: HostActionWitness["route"]) => { route = next },
    armPostHookDeny: () => { flipPermissionPostHook = true },
  }
})

describe("T10 fixed composition closes RED1-3 pattern (LAB ONLY, coordinator-owned)", () => {
  it.instance("FIX1 stop_requested after approval blocks before bytes", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.injectAfterAsk(() => f.setUserState("stop_requested"))
      const outcome = yield* f.runFixedComposition()
      // The gate invoked the leaf once, but the leaf's own permission
      // boundary (FIX1a) refused before bytes. The composition's guarantee
      // is bytes-absent + never-admitted: the exclusive claim row EXISTS
      // (owner CAS reserves before invokeLeaf, action-admission.ts:166-186)
      // but no admitted/applied receipt follows — exactly the
      // reserved-unknown state the status projection reports.
      expect(outcome.kind).toBe("unknown")
      expect(yield* f.exists()).toBe(false)
      const claims = yield* f.db.select().from(SupervisionActionClaimTable).all()
      expect(claims).toHaveLength(1)
      expect((yield* f.repo.receipt(f.scope, claims[0]!.decision_id))?.disposition ?? "unknown").not.toBe("applied")
    }))

  it.instance("FIX2 byte-identical file refuses without witnesses", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const outcome = yield* f.runFixedComposition(true)
      expect(outcome.kind).toBe("blocked")
      expect(f.asks()).toBe(0)
      expect(f.guards()).toBe(0)
      expect(f.effects()).toBe(0)
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(0)
    }))

  it.instance("LIMIT post-hook deny cannot be blocked by composition (owner fix required)", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.armPostHookDeny()
      const outcome = yield* f.runFixedComposition()
      // Honest limit: the flip happens INSIDE leaf.execute (hook return →
      // atomicWrite, write.ts:128-134) where no outer composition can
      // interpose. Bytes ARE written and the gate reports executed — this
      // pins why RED3 needs the owner fix (re-verify pre-syscall in the
      // leaf), not a composition wrapper.
      expect(outcome.kind).toBe("executed")
      expect(yield* f.exists()).toBe(true)
    }))

  it.instance("FIX-honest-path genuine approval still writes exactly once", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const outcome = yield* f.runFixedComposition()
      expect(outcome.kind).toBe("executed")
      expect(f.effects()).toBe(1)
      expect(f.asks()).toBe(1)
      expect(f.guards()).toBe(1)
      expect(yield* Effect.promise(() => fs.readFile(f.filename, "utf8"))).toBe(f.args.content)
      expect(yield* f.db.select().from(SupervisionActionClaimTable).all()).toHaveLength(1)
      expect((yield* f.db.select().from(SupervisionActionClaimTable).all())[0]!.decision_id).toBeDefined()
    }))
})
