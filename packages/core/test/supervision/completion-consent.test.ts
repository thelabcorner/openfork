import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { SessionTable, SessionInputTable } from "@opencode-ai/core/session/sql"
import { SessionExecutionOwnerTable } from "@opencode-ai/core/session/execution-owner.sql"
import * as Repository from "@opencode-ai/core/supervision/repository"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { eq } from "drizzle-orm"
import { testEffect } from "../lib/effect.js"

const it = testEffect(LayerNode.compile(LayerNode.group([Database.node, Repository.node])))
const worker = SessionID.make("ses_t11_consent_worker")
const project = ProjectID.make("prj_t11_consent")
const root = SessionMessage.ID.make("msg_t11_consent_root")
const newer = SessionMessage.ID.make("msg_t11_consent_newer")
const host = SessionMessage.ID.make("msg_t11_consent_host")

const setup = Effect.fn("T11Consent.setup")(function* () {
  const { db } = yield* Database.Service
  const repo = yield* Repository.Service
  const directory = "/tmp/t11-consent"
  const scope: Supervision.Scope = { workerSessionID: worker, projectID: project, workspaceID: null, directory }
  yield* db.insert(ProjectTable).values({ id: project, worktree: AbsolutePath.make(directory), sandboxes: [] }).run()
  yield* db.insert(SessionTable).values({ id: worker, project_id: project, directory, version: "test", title: "T11 consent", slug: "t11-consent", agent: "build" }).run()
  const human = (id: SessionMessage.ID, seq: number, promoted: number | null) =>
    db.insert(SessionInputTable).values({
      id, session_id: worker, kind: "user", admission_class: "user", delivery: "queue",
      prompt: { text: "Task" }, input: { type: "user", prompt: { text: "Task" } },
      provenance: { owner: "user", source: "prompt" }, admitted_seq: seq, promoted_seq: promoted,
    }).run()
  yield* human(root, 1, 2)
  const pair = yield* repo.enable({ scope, expectedRevision: 0,
    policy: { tier: "guidance", allowCrossRoute: false, model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("fixture") }) },
    consent: { experimentalOptIn: true, dataSharing: false },
  })
  const grant = {
    scope, key: pair.key, expectedRevision: pair.revision, rootMessageID: root,
    explicitOptIn: true as const, objective: "Return verified evidence",
    acceptanceCriteria: ["Report the passing test result"],
  }
  return { db, repo, scope, pair, grant, human }
})

describe("T11 durable per-task completion consent (LAB ONLY)", () => {
  it.effect("operator preview is read-only and commits exactly the displayed canonical task and criteria", () => Effect.gen(function* () {
    const f = yield* setup()
    const request = { scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision, rootMessageID: root,
      action: "grant" as const, acceptanceCriteria: ["Report actual test result"], allowOneCorrection: false }
    const preview = yield* f.repo.previewCompletionControl(request)
    expect(preview.objective).toBe("Task")
    expect(preview.allowOneCorrection).toBe(false)
    expect(preview.acceptanceCriteria).toEqual(request.acceptanceCriteria)
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeUndefined()
    const changed = yield* f.repo.applyCompletionControl(request, preview.digest)
    expect(changed.revision).toBe(f.pair.revision + 1)
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toMatchObject({
      objective: "Task", acceptanceCriteria: ["Report actual test result"], allowOneCorrection: false,
    })
    expect((yield* Effect.result(f.repo.applyCompletionControl(request, preview.digest)))._tag).toBe("Failure")
  }))
  it.effect("operator preview does not authorize changed criteria, correction permission or canonical task", () => Effect.gen(function* () {
    const f = yield* setup()
    const request = { scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision, rootMessageID: root,
      action: "grant" as const, acceptanceCriteria: ["Report actual test result"], allowOneCorrection: false }
    const preview = yield* f.repo.previewCompletionControl(request)
    for (const changed of [{ ...request, allowOneCorrection: true }, { ...request, acceptanceCriteria: ["Different criterion"] }])
      expect((yield* Effect.result(f.repo.applyCompletionControl(changed, preview.digest)))._tag).toBe("Failure")
    yield* f.db.update(SessionInputTable).set({ input: { type: "user", prompt: { text: "Different task" } } }).where(eq(SessionInputTable.id, root)).run()
    expect((yield* Effect.result(f.repo.applyCompletionControl(request, preview.digest)))._tag).toBe("Failure")
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeUndefined()
  }))
  it.effect("a newer queued human root invalidates a prepared operator grant", () => Effect.gen(function* () {
    const f = yield* setup()
    const request = { scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision, rootMessageID: root,
      action: "grant" as const, acceptanceCriteria: ["Report actual test result"], allowOneCorrection: true }
    const preview = yield* f.repo.previewCompletionControl(request)
    yield* f.human(newer, 3, null)
    expect((yield* Effect.result(f.repo.applyCompletionControl(request, preview.digest)))._tag).toBe("Failure")
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeUndefined()
  }))
  it.effect("a worker generation acquired and released during confirmation invalidates its grant", () => Effect.gen(function* () {
    const f = yield* setup()
    const request = { scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision, rootMessageID: root,
      action: "grant" as const, acceptanceCriteria: ["Report actual test result"], allowOneCorrection: false }
    const preview = yield* f.repo.previewCompletionControl(request)
    yield* f.db.insert(SessionExecutionOwnerTable).values({ session_id: worker, generation: 1, owner_id: null }).run()
    expect((yield* Effect.result(f.repo.applyCompletionControl(request, preview.digest)))._tag).toBe("Failure")
    const fresh = yield* f.repo.previewCompletionControl(request)
    expect(fresh.executionGeneration).toBe(1)
    yield* f.db.update(SessionInputTable).set({ completed_seq: 3 }).where(eq(SessionInputTable.id, root)).run()
    expect((yield* Effect.result(f.repo.applyCompletionControl(request, fresh.digest)))._tag).toBe("Failure")
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeUndefined()
  }))
  it.effect("operator revoke is exact, preview-only until applied, and cannot revive authority", () => Effect.gen(function* () {
    const f = yield* setup()
    const grant = { scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision, rootMessageID: root,
      action: "grant" as const, acceptanceCriteria: ["Report actual test result"], allowOneCorrection: true }
    const preview = yield* f.repo.previewCompletionControl(grant)
    const pair = yield* f.repo.applyCompletionControl(grant, preview.digest)
    const revoke = { scope: f.scope, key: pair.key, expectedRevision: pair.revision, rootMessageID: root, action: "revoke" as const }
    const revocation = yield* f.repo.previewCompletionControl(revoke)
    expect(revocation.allowOneCorrection).toBe(true)
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeDefined()
    expect((yield* Effect.result(f.repo.applyCompletionControl(revoke, preview.digest)))._tag).toBe("Failure")
    yield* f.repo.applyCompletionControl(revoke, revocation.digest)
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeUndefined()
    expect((yield* Effect.result(f.repo.applyCompletionControl(revoke, revocation.digest)))._tag).toBe("Failure")
  }))
  it.effect("operator grant rejects attachments, invisible control text, and non-prompt provenance", () => Effect.gen(function* () {
    const f = yield* setup()
    const request = { scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision, rootMessageID: root,
      action: "grant" as const, acceptanceCriteria: ["Report actual test result"], allowOneCorrection: false }
    yield* f.db.update(SessionInputTable).set({ input: { type: "user", prompt: { text: "Task", files: [{ uri: "file:///tmp/fixture", mime: "text/plain" }] } } }).where(eq(SessionInputTable.id, root)).run()
    expect((yield* Effect.result(f.repo.previewCompletionControl(request)))._tag).toBe("Failure")
    yield* f.db.update(SessionInputTable).set({ input: { type: "user", prompt: { text: "Task\u202eunsafe" } } }).where(eq(SessionInputTable.id, root)).run()
    expect((yield* Effect.result(f.repo.previewCompletionControl(request)))._tag).toBe("Failure")
    yield* f.db.update(SessionInputTable).set({ input: { type: "user", prompt: { text: "Task" } }, provenance: { owner: "user", source: "command" } }).where(eq(SessionInputTable.id, root)).run()
    expect((yield* Effect.result(f.repo.previewCompletionControl(request)))._tag).toBe("Failure")
  }))
  it.effect("pair enable is not completion consent; explicit grant binds one human root", () => Effect.gen(function* () {
    const f = yield* setup()
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeUndefined()
    const granted = yield* f.repo.grantCompletionConsent(f.grant)
    expect(granted.revision).toBe(f.pair.revision + 1)
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toMatchObject({
      rootMessageID: root, humanAdmittedSeq: 1, epoch: f.pair.key.epoch,
      objectiveRevision: f.pair.objectiveRevision, objective: f.grant.objective,
      grantRevision: granted.revision,
      acceptanceCriteria: f.grant.acceptanceCriteria,
    })
    expect(yield* f.repo.currentCompletionConsent(f.scope, newer)).toBeUndefined()
  }))
  it.effect("explicit revoke changes the pair revision and stale requests cannot silently regrant", () => Effect.gen(function* () {
    const f = yield* setup()
    const granted = yield* f.repo.grantCompletionConsent(f.grant)
    const revoked = yield* f.repo.revokeCompletionConsent({ ...f.grant, expectedRevision: granted.revision })
    expect(revoked.revision).toBe(granted.revision + 1)
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeUndefined()
    const stale = yield* Effect.result(f.repo.grantCompletionConsent(f.grant))
    expect(stale._tag).toBe("Failure")
  }))
  it.effect("a newer queued human admission immediately invalidates old root consent", () => Effect.gen(function* () {
    const f = yield* setup()
    yield* f.repo.grantCompletionConsent(f.grant)
    yield* f.human(newer, 3, null)
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeUndefined()
  }))
  it.effect("a host-owned compatibility user-shaped row cannot grant task consent", () => Effect.gen(function* () {
    const f = yield* setup()
    yield* f.db.insert(SessionInputTable).values({
      id: host, session_id: worker, kind: "user", admission_class: "host", delivery: "queue",
      prompt: { text: "Synthetic" }, input: { type: "user", prompt: { text: "Synthetic" } },
      provenance: { owner: "host", source: "goal.continuation" }, admitted_seq: 3, promoted_seq: 4,
    }).run()
    const result = yield* Effect.result(f.repo.grantCompletionConsent({ ...f.grant, rootMessageID: host }))
    expect(result._tag).toBe("Failure")
    expect(yield* f.repo.currentCompletionConsent(f.scope, host)).toBeUndefined()
  }))
  it.effect("amendment clears consent and does not revive it on the same root", () => Effect.gen(function* () {
    const f = yield* setup()
    const granted = yield* f.repo.grantCompletionConsent(f.grant)
    yield* f.repo.amendObjective({ scope: f.scope, key: granted.key, expectedRevision: granted.revision })
    expect(yield* f.repo.currentCompletionConsent(f.scope, root)).toBeUndefined()
  }))
  it.effect("admitted but not promoted root may be armed but is not yet reviewable", () => Effect.gen(function* () {
    const f = yield* setup()
    yield* f.human(newer, 3, null)
    yield* f.repo.grantCompletionConsent({ ...f.grant, rootMessageID: newer })
    expect(yield* f.repo.currentCompletionConsent(f.scope, newer)).toBeUndefined()
    yield* f.db.update(SessionInputTable).set({ promoted_seq: 4 }).where(eq(SessionInputTable.id, newer)).run()
    expect(yield* f.repo.currentCompletionConsent(f.scope, newer)).toMatchObject({ rootMessageID: newer, humanAdmittedSeq: 3 })
  }))
})
