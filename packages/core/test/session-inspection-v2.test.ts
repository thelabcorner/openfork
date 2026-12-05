import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionInspection } from "@opencode-ai/core/session/inspection"
import { SessionTable, SessionMessageTable } from "@opencode-ai/core/session/sql"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([
  Database.node,
  SessionInspection.node,
])))
const projectID = ProjectV2.ID.make("inspection-v2-project")
const sessionID = SessionV2.ID.make("ses_sa_goal_auditor_inspection_v2")

describe("SessionInspection V2 special-agent history", () => {
  it.effect("pages real V2-only auditor messages while keeping reasoning out of message previews", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const inspection = yield* SessionInspection.Service
      yield* db.insert(ProjectTable).values({
        id: projectID, worktree: AbsolutePath.make("/inspection-v2"), sandboxes: [],
      }).run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: projectID, slug: sessionID,
        title: "Goal Auditor", directory: "/inspection-v2", version: "test",
      }).run()
      type Encoded = typeof SessionMessageTable.$inferInsert.data
      yield* db.insert(SessionMessageTable).values([
        {
          id: "msg_v2_goal_one" as never, session_id: sessionID,
          type: "synthetic", seq: 1, time_created: 1_000, time_updated: 1_000,
          data: {
            time: { created: 1_000 },
            provenance: { owner: "host", source: "special-agent.goal-auditor" },
            text: "<goal>Independently verify the worker</goal>",
          } as unknown as Encoded,
        },
        {
          id: "msg_v2_goal_two" as never, session_id: sessionID,
          type: "assistant", seq: 2, time_created: 2_000, time_updated: 2_000,
          data: {
            time: { created: 2_000 },
            agent: "goal_auditor",
            content: [
              { type: "reasoning", text: "Private model reasoning should not be projected" },
              { type: "text", text: "Concrete verification finding" },
              { type: "tool", name: "audit_verdict", state: { status: "running" } },
            ],
          } as unknown as Encoded,
        },
        {
          id: "msg_v2_goal_three" as never, session_id: sessionID,
          type: "system", seq: 3, time_created: 3_000, time_updated: 3_000,
          data: { time: { created: 3_000 }, text: "[GOAL AUDIT CYCLE] cycle started" } as unknown as Encoded,
        },
      ]).run()
      const latest = yield* inspection.messages({ sessionID, limit: 2 })
      expect(latest.more).toBe(true)
      expect(latest.items.map((item) => item.id)).toEqual(["msg_v2_goal_two", "msg_v2_goal_three"])
      expect(latest.items[0]).toMatchObject({ role: "assistant", kind: "assistant" })
      expect(latest.items[0]!.text).toContain("Concrete verification finding")
      expect(latest.items[0]!.text).toContain("[tool: audit_verdict]")
      expect(latest.items[0]!.text).not.toContain("Private model reasoning")
      expect(latest.beforeMessageID).toBe("msg_v2_goal_two")
      const older = yield* inspection.messages({
        sessionID, beforeMessageID: latest.beforeMessageID, limit: 2,
      })
      expect(older.more).toBe(false)
      expect(older.items).toHaveLength(1)
      expect(older.items[0]).toMatchObject({
        id: "msg_v2_goal_one", role: "user", owner: "host",
        source: "special-agent.goal-auditor", kind: "synthetic",
      })
      expect((yield* inspection.messages({ sessionID, beforeMessageID: "not-in-this-session" })).items).toEqual([])
    }),
  )
})
