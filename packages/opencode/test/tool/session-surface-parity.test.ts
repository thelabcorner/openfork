/**
 * M5 executable parity cells for the session tool family (context/recall/read):
 * - Code Mode / lazy broker: the registry's Capability.Registration for "session"
 *   is code-callable and its invokeSemantic dispatches the real SessionTool
 *   semantics (this is exactly the leaf the Code invocation gateway calls).
 * - ACP: presentation mapping is stable; execution is routed to the owning
 *   native Session runtime (the same dispatcher proven in session-context-recovery).
 * - MCP: no inbound native-tool export surface exists; the outbound MCP catalog
 *   never re-exports native tools (negative boundary).
 */
import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import { eq } from "drizzle-orm"
import { readFileSync } from "node:fs"
import path from "node:path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { SessionAttachment } from "@opencode-ai/core/session/attachment"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { MessageTable, PartTable, SessionRecoveryBudgetTable, SessionTable } from "@opencode-ai/core/session/sql"
import { ToolRegistry } from "@/tool/registry"
import * as Capability from "@/tool/capability"
import type { Tool } from "@/tool/tool"
import { toToolKind, toLocations } from "@/acp/tool"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([ToolRegistry.node, Database.node])))

const agent = { name: "build", mode: "primary" as const, permission: [], options: {} }
// Durable reservations survive restarts, so each run uses a fresh caller epoch.
const budgetRunID = randomUUID().slice(0, 8)

describe("session tool surface parity (Code/lazy executable)", () => {
  it.instance("session capability is code-callable and dispatches context/recall/read through invokeSemantic", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      const sessionID = SessionSchema.ID.make("ses_m5_code_parity")
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: ProjectV2.ID.global,
          slug: "m5-code-parity",
          directory: "/project",
          title: "M5 code parity",
          version: "test",
          time_created: 10,
          time_updated: 10,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(MessageTable)
        .values({
          id: "msg_m5_code" as never,
          session_id: sessionID as never,
          time_created: 10,
          data: { role: "user", time: { created: 10 } } as never,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(PartTable)
        .values({
          id: "prt_m5_code" as never,
          message_id: "msg_m5_code" as never,
          session_id: sessionID as never,
          time_created: 10,
          data: { type: "text", text: "M5-CODE-CELL-EVIDENCE", time: { start: 10 } } as never,
          search_text: "M5-CODE-CELL-EVIDENCE",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)

      const inventory = yield* registry.capabilities({
        providerID: "opencode" as never,
        modelID: "gpt-5" as never,
        agent,
        sessionID: "ses_m5_code_parity" as never,
      })
      const registration = Capability.lookup(inventory, "native:session")
      expect(registration).toBeDefined()
      expect(registration!.kind === "native" || registration!.kind === "lazy").toBe(true)
      expect(registration!.codeCallable).toBe(true)
      expect(registration!.identity.ref).toBe("native:session")

      const ctx: Tool.Context = {
        sessionID: "ses_m5_code_parity" as never,
        messageID: "msg_m5_code" as never,
        callID: "call_m5_code",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } as never

      const context = yield* registration!.invokeSemantic({ action: "context" }, ctx)
      const contextData = JSON.parse(context.output) as { sessionID: string; cumulativeUsage: unknown; lastSettledContext: unknown; activeContext: { status: string } }
      expect(contextData.sessionID).toBe(String(sessionID))
      // native surface keeps AC-05 fields flat and distinct (OXP/OFXP group them under usage)
      expect(contextData.cumulativeUsage).toBeDefined()
      expect(contextData.activeContext.status).toBe("unavailable")

      const recall = yield* registration!.invokeSemantic({ action: "recall", mode: "search", query: "M5-CODE-CELL-EVIDENCE" }, ctx)
      const recallData = JSON.parse(recall.output) as { hits: Array<{ messageID: string; fidelity: string }> }
      expect(recallData.hits.some((hit) => hit.messageID === "msg_m5_code")).toBe(true)
      expect(recallData.hits[0]!.fidelity).toBe("bounded-index-projection")

      const read = yield* registration!.invokeSemantic({ action: "read", messageId: "msg_m5_code", partId: "prt_m5_code", maxBytes: 4096 }, ctx)
      const readData = JSON.parse(read.output) as { fidelity: string; text?: string }
      expect(readData.fidelity).toBe("original")
      expect(readData.text).toContain("M5-CODE-CELL-EVIDENCE")

      // The exact same native leaf is Code-callable for explicit on-demand
      // retrieval of a user upload after the original turn leaves context.
      const asset = yield* SessionAttachment.registerUpload(db, {
        sessionID, messageID: "msg_m5_code", partID: "prt_m5_code_upload",
        origin: "user-upload", mime: "text/plain", filename: "original.txt",
        bytes: new TextEncoder().encode("CODE-RECOVERED-ORIGINAL-USER-ATTACHMENT"),
      })
      const indexed = yield* registration!.invokeSemantic({ action: "attachments" }, ctx)
      expect(JSON.parse(indexed.output).items.some((item: { handle: string }) => item.handle === asset.handle)).toBe(true)
      const reopened = yield* registration!.invokeSemantic({ action: "attachment.read", handle: asset.handle }, ctx)
      expect(JSON.parse(reopened.output).text).toBe("CODE-RECOVERED-ORIGINAL-USER-ATTACHMENT")
      expect(reopened.attachments).toBeUndefined()
    }),
  )

  it.instance("native budget exhaustion is cumulative within one caller epoch and leaks no payload", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      const sessionID = SessionSchema.ID.make(`ses_m5_budget_${budgetRunID}`)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: ProjectV2.ID.global,
          slug: "m5-budget-parity",
          directory: "/project",
          title: "M5 budget parity",
          version: "test",
          time_created: 10,
          time_updated: 10,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(MessageTable)
        .values({
          id: `msg_m5_budget_${budgetRunID}` as never,
          session_id: sessionID as never,
          time_created: 10,
          data: { role: "user", time: { created: 10 } } as never,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(PartTable)
        .values({
          id: `prt_m5_budget_${budgetRunID}` as never,
          message_id: `msg_m5_budget_${budgetRunID}` as never,
          session_id: sessionID as never,
          time_created: 10,
          data: { type: "text", text: "BUDGET-PARITY-".concat("x".repeat(20_000)), time: { start: 10 } } as never,
          search_text: "BUDGET-PARITY",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)

      const inventory = yield* registry.capabilities({
        providerID: "opencode" as never,
        modelID: "gpt-5" as never,
        agent,
        sessionID: `ses_m5_budget_${budgetRunID}` as never,
      })
      const registration = Capability.lookup(inventory, "native:session")!
      const ctx: Tool.Context = {
        sessionID: `ses_m5_budget_${budgetRunID}` as never,
        messageID: `msg_m5_budget_${budgetRunID}` as never,
        callID: "call_m5_budget",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } as never

      const first = yield* registration.invokeSemantic({ action: "read", messageId: `msg_m5_budget_${budgetRunID}`, partId: `prt_m5_budget_${budgetRunID}`, maxBytes: 8192 }, ctx)
      const firstData = JSON.parse(first.output) as { fidelity: string }
      expect(firstData.fidelity).toBe("original")

      const second = yield* registration.invokeSemantic({ action: "read", messageId: `msg_m5_budget_${budgetRunID}`, partId: `prt_m5_budget_${budgetRunID}`, maxBytes: 8192 }, ctx)
      const refused = JSON.parse(second.output) as {
        status: string
        text?: string
        fidelity?: string
        recovery: { scope: string; allowedBytes: number; requestedBytes: number; remainingBytes: number; note: string }
      }
      expect(refused.status).toBe("budget-exhausted")
      expect(refused.recovery.scope).toBe("caller-epoch")
      expect(refused.recovery.allowedBytes).toBe(0)
      expect(refused.recovery.requestedBytes).toBeGreaterThan(0)
      expect(refused.text).toBeUndefined()
      expect(refused.fidelity).toBeUndefined()
      expect(refused.recovery.note).toContain("budget exhausted")

      // No fake replay: an identical follow-up stays refused in the same epoch.
      const third = yield* registration.invokeSemantic({ action: "read", messageId: `msg_m5_budget_${budgetRunID}`, partId: `prt_m5_budget_${budgetRunID}`, maxBytes: 8192 }, ctx)
      expect((JSON.parse(third.output) as { status: string }).status).toBe("budget-exhausted")

      // AX regression: exhausting ORIGINAL source bytes must not also disable
      // bounded index navigation. The agent needs these exact locators to
      // identify what it could not read; memory search already has this shape.
      const search = yield* registration.invokeSemantic({
        action: "search", scope: "project", query: "BUDGET-PARITY", ranking: "relevance", limit: 3,
      }, ctx)
      const searchData = JSON.parse(search.output) as { status?: string; sessions?: unknown[] }
      expect(searchData.status).not.toBe("budget-exhausted")
      expect(searchData.sessions).toBeDefined()

      const recall = yield* registration.invokeSemantic({
        action: "recall", sessionId: String(sessionID), mode: "search", query: "BUDGET-PARITY", limit: 3,
      }, ctx)
      const recallData = JSON.parse(recall.output) as { status?: string; hits?: unknown[]; coverage?: unknown }
      expect(recallData.status).not.toBe("budget-exhausted")
      expect(recallData.hits).toBeDefined()
      expect(recallData.coverage).toBeDefined()

      // Same actual registry/Tool.Context path for Memory: a saved-memory +
      // indexed-Session search uses the same per-invocation discovery class
      // and does not silently gain original-source authority.
      const memoryRegistration = Capability.lookup(inventory, "native:memory")!
      const memory = yield* memoryRegistration.invokeSemantic({
        action: "search", query: "BUDGET-PARITY", sources: "both", limit: 3,
      }, ctx)
      expect(memory.output).toContain("<memory-search")
      expect(memory.output).not.toContain('"status":"budget-exhausted"')
    }),
  )

  it.instance("native cross-Session source recovery charges the real caller, never the inspected target", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const { db } = yield* Database.Service
      yield* db.insert(ProjectTable)
        .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing().run().pipe(Effect.orDie)

      const suffix = randomUUID().slice(0, 8)
      const callerID = SessionSchema.ID.make(`ses_ax_real_caller_${suffix}`)
      const targetID = SessionSchema.ID.make(`ses_ax_inspected_target_${suffix}`)
      const callerMessage = `msg_ax_real_caller_${suffix}`
      const targetMessage = `msg_ax_target_${suffix}`
      const targetPart = `prt_ax_target_${suffix}`
      yield* db.insert(SessionTable).values([
        { id: callerID, project_id: ProjectV2.ID.global, slug: `caller-${suffix}`, directory: "/project", title: "Caller", version: "test", time_created: 10, time_updated: 10 },
        { id: targetID, project_id: ProjectV2.ID.global, slug: `target-${suffix}`, directory: "/project", title: "Target", version: "test", time_created: 10, time_updated: 10 },
      ]).run().pipe(Effect.orDie)
      yield* db.insert(MessageTable).values([
        { id: callerMessage as never, session_id: callerID as never, time_created: 10, data: { role: "user", time: { created: 10 } } as never },
        { id: targetMessage as never, session_id: targetID as never, time_created: 10, data: { role: "user", time: { created: 10 } } as never },
      ]).run().pipe(Effect.orDie)
      yield* db.insert(PartTable).values({
        id: targetPart as never,
        message_id: targetMessage as never,
        session_id: targetID as never,
        time_created: 10,
        data: { type: "text", text: "TARGET-EXACT-EVIDENCE", time: { start: 10 } } as never,
        search_text: "TARGET-EXACT-EVIDENCE",
      }).run().pipe(Effect.orDie)

      const inventory = yield* registry.capabilities({
        providerID: "opencode" as never,
        modelID: "gpt-5" as never,
        agent,
        sessionID: callerID,
      })
      const registration = Capability.lookup(inventory, "native:session")!
      const ctx: Tool.Context = {
        sessionID: callerID,
        messageID: callerMessage,
        callID: `call_ax_real_caller_${suffix}`,
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } as never
      const result = yield* registration.invokeSemantic({
        action: "read",
        sessionId: String(targetID),
        messageId: targetMessage,
        partId: targetPart,
        maxBytes: 2048,
      }, ctx)
      expect((JSON.parse(result.output) as { fidelity: string; text: string }).fidelity).toBe("original")
      expect(result.output).toContain("TARGET-EXACT-EVIDENCE")

      const callerRows = yield* db.select().from(SessionRecoveryBudgetTable)
        .where(eq(SessionRecoveryBudgetTable.session_id, callerID)).all().pipe(Effect.orDie)
      const targetRows = yield* db.select().from(SessionRecoveryBudgetTable)
        .where(eq(SessionRecoveryBudgetTable.session_id, targetID)).all().pipe(Effect.orDie)
      expect(callerRows).toHaveLength(1)
      expect(callerRows[0]!.used_bytes).toBeGreaterThan(0)
      expect(targetRows).toHaveLength(0)
    }),
  )
})

describe("session tool surface parity (ACP routing)", () => {
  test("ACP presentation mapping is stable and non-crashing; execution routes to the owning native Session runtime", () => {
    // ACP surfaces tool calls of the owning native Session; the session tool
    // executes in that same runtime (session-context-recovery.test.ts is the
    // executable dispatch evidence). This cell only owns presentation mapping.
    const kind = toToolKind("session")
    expect(typeof kind).toBe("string")
    expect(toLocations("session", { action: "context" })).toEqual([])
    expect(toLocations("session", { action: "read", messageId: "msg_x", partId: "prt_x" })).toEqual([])
    // and the recovery actions must not be mistaken for filesystem tool kinds
    expect(toToolKind("session")).not.toBe("edit")
    expect(toToolKind("session")).not.toBe("execute")
  })
})

describe("session tool surface parity (MCP boundary)", () => {
  test("no inbound MCP native-tool export exists; the outbound catalog never re-exports the session tool", () => {
    const mcpDir = path.resolve(import.meta.dir, "../../src/mcp")
    for (const file of ["catalog.ts", "index.ts", "resource-capabilities.ts", "browser.ts", "auth.ts"]) {
      const text = readFileSync(path.join(mcpDir, file), "utf8")
      // Inbound native-tool re-export is explicitly unsupported: the MCP
      // modules must never advertise or dispatch the native session tool.
      expect(text).not.toContain("SessionTool")
      expect(text).not.toMatch(/from ["'][^"']*\/tool\/session["']/)
    }
  })
})
