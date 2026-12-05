import { expect, test } from "bun:test"
import { Database as NativeDatabase } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "@opencode-ai/core/database/sqlite.bun"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import legacyTaskChild from "../../src/database/migration/20261128085600_legacy_task_child_promptability"

test("historical ordinary Task children regain prompting only with exact durable Task witnesses", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openfork-legacy-task-children-"))
  const filename = join(directory, "legacy.db")
  const normalModel = JSON.stringify({ providerID: "provider", id: "model", variant: "high" })
  const pinnedModel = JSON.stringify({
    providerID: "provider", id: "model", accountID: "account-1", variant: "high",
    routeIntent: { kind: "account", accountID: "account-1", pin: "hard" },
  })
  try {
    const seed = new NativeDatabase(filename)
    try {
      seed.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, project_id TEXT,
          directory TEXT, model TEXT, metadata TEXT
        );
        CREATE TABLE part (session_id TEXT, data TEXT);
        CREATE INDEX part_session_idx ON part(session_id);
      `)
      const addSession = seed.query(`
        INSERT INTO session (id, parent_id, agent, project_id, directory, model, metadata)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      const addPart = seed.query("INSERT INTO part (session_id, data) VALUES (?, ?)")
      const parent = (id: string) => addSession.run(id, null, "build", "project", "/repo", normalModel, null)
      const child = (id: string, options: {
        parent?: string; agent?: string | null; project?: string; directory?: string;
        model?: string; metadata?: Record<string, unknown>
      } = {}) => {
        addSession.run(
          id, options.parent ?? "parent", options.agent === undefined ? "general" : options.agent,
          options.project ?? "project", options.directory ?? "/repo",
          options.model ?? normalModel, options.metadata ? JSON.stringify(options.metadata) : null,
        )
      }
      const witness = (id: string, options: {
        parent?: string; declaredParent?: string; agent?: string; provider?: string;
        modelID?: string; accountID?: string; variant?: string; status?: string;
        tool?: string
      } = {}) => {
        const owner = options.parent ?? "parent"
        addPart.run(owner, JSON.stringify({
          type: "tool", tool: options.tool ?? "task",
          state: {
            status: options.status ?? "completed",
            input: { subagent_type: options.agent ?? "general" },
            metadata: {
              sessionId: id,
              parentSessionId: options.declaredParent ?? owner,
              model: {
                providerID: options.provider ?? "provider",
                modelID: options.modelID ?? "model",
                ...(options.accountID ? { accountID: options.accountID } : {}),
              },
              variant: options.variant ?? "high",
            },
          },
        }))
      }

      parent("parent")
      parent("other_parent")
      child("general")
      witness("general")
      child("explore", { agent: "explore" })
      witness("explore", { agent: "explore", status: "running" })
      child("custom", { agent: "custom-reviewer" })
      witness("custom", { agent: "custom-reviewer", status: "error" })
      child("supervised", { metadata: { taskDelegation: { mode: "supervisor", supervisorSessionID: "parent" }, note: "retain" } })
      witness("supervised")
      child("pinned", { model: pinnedModel })
      witness("pinned", { accountID: "account-1" })

      child("bare")
      child("wrong_parent")
      witness("wrong_parent", { declaredParent: "other_parent" })
      child("wrong_agent", { agent: "explore" })
      witness("wrong_agent", { agent: "general" })
      child("wrong_model")
      witness("wrong_model", { modelID: "other-model" })
      child("wrong_variant")
      witness("wrong_variant", { variant: "other-variant" })
      child("wrong_tool")
      witness("wrong_tool", { tool: "other" })
      child("wrong_project", { project: "other-project" })
      witness("wrong_project")
      child("wrong_directory", { directory: "/other" })
      witness("wrong_directory")
      child("foreign_parent", { parent: "other_parent" })
      witness("foreign_parent", { parent: "parent" })
      child("dreamer", { agent: "dreamer" })
      witness("dreamer", { agent: "dreamer" })
      child("title", { agent: "title" })
      witness("title", { agent: "title" })
      child("special_origin", { metadata: { specialAgent: "future-special" } })
      witness("special_origin")
      child("malformed_special", { metadata: { specialAgent: 1 } })
      witness("malformed_special")
      child("special_owner", { metadata: { specialAgentOwnerID: "owner" } })
      witness("special_owner")
      child("delegated", { metadata: { workerDelegation: { producer: "oxp" } } })
      witness("delegated")
      child("scheduled", { metadata: { scheduledTaskRunID: "run" } })
      witness("scheduled")
      child("null_agent", { agent: null })
      witness("null_agent")
      const already = SessionMetadataOwnership.taskChild({
        parentSessionID: "parent", agent: "general",
        model: { providerID: "provider", modelID: "model", variant: "high" }, supervised: false,
      })
      child("already_marked", { metadata: { ...already, note: "keep" } })
      witness("already_marked")
    } finally {
      seed.close()
    }

    const apply = () => Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* EffectDrizzleSqlite.makeWithDefaults()
        yield* db.transaction((tx) => legacyTaskChild.up(tx), { behavior: "immediate" })
      }).pipe(Effect.provide(sqliteLayer({ filename }))),
    )
    await apply()

    const read = new NativeDatabase(filename, { readonly: true, create: false })
    const snapshot = () => (read.query("SELECT id, metadata FROM session ORDER BY id").all() as {
      id: string; metadata: string | null
    }[])
    try {
      const rows = new Map(snapshot().map((row) => [row.id, row.metadata ? JSON.parse(row.metadata) as Record<string, unknown> : undefined]))
      for (const id of ["general", "explore", "custom", "supervised", "pinned"]) {
        const agent = id === "explore" ? "explore" : id === "custom" ? "custom-reviewer" : "general"
        expect(SessionMetadataOwnership.isHumanControllableTaskChildSession({
          parentID: "parent", agent, metadata: rows.get(id),
        })).toBe(true)
        expect(SessionMetadataOwnership.taskChildCapability(rows.get(id))?.model).toMatchObject({
          providerID: "provider", modelID: "model", variant: "high",
        })
      }
      expect(rows.get("supervised")).toMatchObject({
        note: "retain",
        taskDelegation: { mode: "supervisor", supervisorSessionID: "parent" },
        taskChild: { supervised: true },
      })
      expect(SessionMetadataOwnership.taskChildCapability(rows.get("pinned"))?.model).toMatchObject({
        accountID: "account-1", routeIntent: { kind: "account", accountID: "account-1", pin: "hard" },
      })

      for (const id of [
        "bare", "wrong_parent", "wrong_agent", "wrong_model", "wrong_variant",
        "wrong_tool", "wrong_project", "wrong_directory", "foreign_parent",
        "dreamer", "title", "special_origin", "malformed_special", "special_owner",
        "delegated", "scheduled", "null_agent",
      ]) expect(SessionMetadataOwnership.hasTaskChildCapability(rows.get(id))).toBe(false)
      expect(rows.get("already_marked")).toMatchObject({
        note: "keep",
        taskChild: { parentSessionID: "parent", agent: "general", supervised: false },
      })

      const once = snapshot()
      read.close()
      await apply()
      const verified = new NativeDatabase(filename, { readonly: true, create: false })
      try {
        expect(verified.query("SELECT id, metadata FROM session ORDER BY id").all()).toEqual(once)
      } finally {
        verified.close()
      }
    } finally {
      try { read.close() } catch { /* Already closed before idempotency replay. */ }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
