/**
 * T10 authoritative SQLite-backed refusal tests. This is a deny-only host
 * defense, NOT live enforced approval or a hosted-provider evaluation.
 */
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { SupervisionPairTable } from "@opencode-ai/core/supervision/sql"
import * as Repository from "@opencode-ai/core/supervision/repository"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { SessionID } from "@opencode-ai/schema/session-id"
import { Supervision } from "@opencode-ai/schema/supervision"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { makeSupervisionDispatchFence } from "../../src/supervision/dispatch-fence"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, Repository.node])))
const sessionID = SessionID.make("ses_t10_real_dispatch_refusal")
const projectID = ProjectID.make("prj_t10_real_dispatch_refusal")
const workspaceID = WorkspaceID.make("wrk_t10_real_dispatch_refusal")
const directory = "/t10/real-dispatch-refusal"
const scope: Supervision.Scope = { workerSessionID: sessionID, projectID, workspaceID, directory }
const guidance: Supervision.Policy = {
  tier: "guidance", allowCrossRoute: false,
  model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test-model") }),
}
const providerAttempt = { source: "provider_tool", name: "write", callID: "provider-call-1" } as const
const nestedAttempt = { source: "nested_capability", name: "code.invokeSemantic", callID: "code-child-1" } as const

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const repo = yield* Repository.Service
  yield* db.insert(ProjectTable).values({
    id: projectID, worktree: AbsolutePath.make(directory), sandboxes: [],
  }).run()
  yield* db.insert(WorkspaceTable).values({
    id: workspaceID, project_id: projectID,
    name: "dispatch-refusal", type: "local", time_used: 1,
  }).run()
  yield* db.insert(SessionTable).values({
    id: sessionID, project_id: projectID, workspace_id: workspaceID,
    directory, title: "dispatch-refusal", slug: "dispatch-refusal", version: "test", agent: "build",
  }).run()
  const pair = yield* repo.enable({
    scope, policy: guidance, expectedRevision: 0,
    consent: { experimentalOptIn: true, dataSharing: false },
  })
  const fence = makeSupervisionDispatchFence({ scope, repository: repo })
  const syntheticallyEnforce = () => db.update(SupervisionPairTable)
    .set({ policy: { ...guidance, tier: "enforced" } })
    .where(eq(SupervisionPairTable.worker_session_id, sessionID)).run()
  return { db, repo, pair, fence, syntheticallyEnforce }
})

describe("T10 durable dispatch refusal against real SQLite", () => {
  it.effect("guidance preflight and repeated provider/nested reads stay non-authorizing", () =>
    Effect.gen(function* () {
      const f = yield* setup
      expect(Exit.isSuccess(yield* Effect.exit(f.fence.preflight))).toBe(true)
      expect(Exit.isSuccess(yield* Effect.exit(f.fence.allow(providerAttempt)))).toBe(true)
      expect(Exit.isSuccess(yield* Effect.exit(f.fence.allow(nestedAttempt)))).toBe(true)
    }))

  it.effect("persisted synthetic enforced pair is refused at preflight and at all real-time routes", () =>
    Effect.gen(function* () {
      const f = yield* setup
      yield* f.syntheticallyEnforce()
      expect(Exit.isFailure(yield* Effect.exit(f.fence.preflight))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(f.fence.allow(providerAttempt)))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(f.fence.allow(nestedAttempt)))).toBe(true)
    }))

  it.effect("policy changes after preflight are visible; human disable wins even for enforced row", () =>
    Effect.gen(function* () {
      const f = yield* setup
      expect(Exit.isSuccess(yield* Effect.exit(f.fence.preflight))).toBe(true)
      yield* f.syntheticallyEnforce()
      expect(Exit.isFailure(yield* Effect.exit(f.fence.allow(providerAttempt)))).toBe(true)
      yield* f.repo.disable({ scope, key: f.pair.key, expectedRevision: f.pair.revision })
      expect(Exit.isSuccess(yield* Effect.exit(f.fence.allow(providerAttempt)))).toBe(true)
      expect((yield* f.repo.current(scope))?.enabled).toBe(false)
    }))
})
