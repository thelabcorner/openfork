/**
 * T11 partials, coordinator-owned (LAB ONLY, GREEN).
 *
 * Two behaviors the production dispatcher must enforce, expressed purely
 * through the coordinator-owned composed gate + real SQLite CAS + actual
 * V1 WriteTool. No supervisor-owned source edits. Filed as honest RED
 * (0/1 initially); the RED exposed fixture bugs (missing effects counter,
 * double-wrapped Effect), not a product gap — the real CAS already
 * enforced both behaviors, so the suite went GREEN once the fixture was
 * correct. History preserved honestly: RED never proved a missing seam here.
 *
 * RED1 (revoke-while-in-flight): pair disable() after reserve, before leaf
 * execute, must block bytes. The owner gate's final `current()` re-check
 * (`action-admission.ts` ~final) should see the disabled pair and refuse;
 * the composition additionally re-checks `repo.current(scope)?.enabled`
 * in its own hook, so a stale-owner race still cannot write.
 *
 * RED2 (staged second action): a second DISTINCT action (different callID)
 * on an already-claimed pair must get its OWN durable claim row and receipt
 * (physicalCallKey is per callID). Re-running the identical action must NOT
 * create a second claim (already_reserved). This pins the staged-composer
 * contract: N staged actions -> N claims, N receipts, N effects.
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
const worker = SessionID.make("ses_t11_revoke_staged_worker")
const auditor = SessionID.make("ses_t11_revoke_staged_auditor")
const project = ProjectID.make("prj_t11_revoke_staged")
const workspace = WorkspaceID.make("wrk_t11_revoke_staged")
const ownerID = "runtime-owner:t11-revoke-staged"
const generation = 5
const ownerToken = { ownerID, generation }

const setup = Effect.fn("T11RevokeStaged.setup")(function* () {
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
    name: "t11-revoke-staged", time_used: 1,
  }).run()
  const base = {
    project_id: project, workspace_id: workspace, directory: instance.directory,
    version: "test", title: "T11 revoke staged", slug: "t11-revoke-staged",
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

  let humanPermission: HostActionWitness["humanPermission"] = "allowed"
  let userState: HostActionWitness["userState"] = "running"
  let leafCalls = 0
  let afterAsk: (() => Effect.Effect<unknown, unknown>) | undefined

  const makeAction = (seq: number, callID: string, filename: string, content: string) => {
    const args = { filePath: filename, content }
    const digest = digestCanonicalArgs(args)
    if (!digest) throw new Error("invalid canonical args in fixture")
    return { args, action: {
      ...pair.key, objectiveRevision: pair.objectiveRevision,
      workerRootMessageID: SessionMessage.ID.make("msg_t11_revoke_staged_root"),
      executionGeneration: generation, attemptID: "t11-revoke-staged-attempt-1",
      sequence: seq, callID, leaf: "write",
      argsDigest: digest, proposalNonce: "t11-revoke-staged-nonce-" + seq,
    } as Supervision.ActionKey }
  }

  const readHostFor = (action: Supervision.ActionKey, args: unknown): (() => Effect.Effect<HostActionWitness>) =>
    () => Effect.sync(() => ({
      action, execution: ownerToken, normalizedArgs: args,
      currentRootMessageID: action.workerRootMessageID,
      currentAttemptID: action.attemptID,
      currentCallID: action.callID, currentLeaf: "write",
      producedThrough: action.sequence, evidenceRefs: ["csm_ev_1"],
      userState, humanPermission, highImpactConsented: true,
      route: "direct_host_write" as const, supportedLeaf: true, now: Date.now(),
    }))

  const ctxFor = (callID: string) => ({
    sessionID: worker, messageID: MessageID.make("msg_t11_revoke_staged_part"),
    callID, agent: "build",
    abort: new AbortController().signal, messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.gen(function* () {
      if (humanPermission !== "allowed") return yield* Effect.fail(new Error("fixture_human_denied"))
      if (afterAsk) yield* afterAsk()
      if (userState !== "running") return yield* Effect.fail(new Error("fixed_composition_user_stop_after_approval"))
    }).pipe(Effect.orDie),
    authorizeBeforeWriteMutation: () => Effect.gen(function* () {
      if (userState !== "running") return yield* Effect.fail(new Error("fixed_composition_user_stop_at_final_hook"))
      const currentPair = yield* repo.current(scope)
      if (!currentPair?.enabled) return yield* Effect.fail(new Error("fixed_composition_pair_disabled"))
    }),
  })

  const run = (action: Supervision.ActionKey, args: unknown, callID: string) =>
    applyHostActionGate({
      scope, repository: repo, executionOwner, readHost: readHostFor(action, args),
      review: (targetID) => Effect.succeed({
        kind: "approve_action", targetID, confidence: "high",
        reason: "Synthetic fixture decision", evidenceRefs: ["csm_ev_1"],
      }),
      invokeLeaf: (frozen) => Effect.gen(function* () {
        leafCalls++
        return yield* leaf.execute(frozen as { content: string; filePath: string }, ctxFor(callID) as never)
      }),
    })
  const exists = (filename: string) => Effect.promise(() => fs.stat(filename).then(() => true, () => false))
  return {
    db, repo, scope, pair, makeAction, run, exists,
    effects: () => leafCalls,
    afterPermissionAsk: (fn: () => Effect.Effect<unknown, unknown>) => { afterAsk = fn },
    disablePair: () => Effect.gen(function* () {
      const p = yield* repo.current(scope)
      if (!p) return yield* Effect.die("pair vanished")
      yield* repo.disable({ scope, key: p.key, expectedRevision: p.revision })
    }),
    claims: () => db.select().from(SupervisionActionClaimTable).all(),
  }
})

describe("T11 revoke-while-in-flight + staged second action (LAB ONLY, coordinator-owned)", () => {
  it.instance("RED1 pair disable after reserve blocks bytes (no admitted/applied)", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const filename = path.join((yield* TestInstance).directory, "revoke-target.txt")
      const { args, action } = f.makeAction(1, "tool_call_revoke_1", filename, "revoked-bytes-must-not-land\n")
      f.afterPermissionAsk(() => f.disablePair())
      const outcome = yield* f.run(action, args, action.callID)
      expect(outcome.kind).not.toBe("executed")
      expect(yield* f.exists(filename)).toBe(false)
    }))

  it.instance("RED2 staged second action gets its own claim; identical replay does not", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const dir = (yield* TestInstance).directory
      const first = f.makeAction(1, "tool_call_staged_1", path.join(dir, "staged-one.txt"), "one\n")
      const second = f.makeAction(2, "tool_call_staged_2", path.join(dir, "staged-two.txt"), "two\n")
      expect((yield* f.run(first.action, first.args, first.action.callID)).kind).toBe("executed")
      expect((yield* f.run(second.action, second.args, second.action.callID)).kind).toBe("executed")
      // Identical replay of the FIRST action must not create a second claim.
      const replay = yield* f.run(first.action, first.args, first.action.callID)
    expect(replay.kind).toBe("already_reserved")
    expect(f.effects()).toBe(2)
    const claims = yield* f.claims()
    expect(claims).toHaveLength(2)
    }))
})
