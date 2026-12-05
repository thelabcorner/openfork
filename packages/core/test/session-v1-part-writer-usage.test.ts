import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { Project } from "../src/project"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionV1 } from "../src/v1/session"
import { SessionSchema } from "../src/session/schema"
import { SessionProjector } from "../src/session/projector"
import { SessionTable, PartTable } from "../src/session/sql"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node])))

it.live("certified step-finish replacement adjusts usage once and clears its old contribution on type change", () =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service
    const sessionID = SessionSchema.ID.make("ses_v1_accounting_scalar_projection")
    const userID = SessionV1.MessageID.make("msg_v1_scalar_user")
    const assistantID = SessionV1.MessageID.make("msg_v1_scalar_assistant")
    const partID = SessionV1.PartID.make("prt_v1_scalar_step")
    yield* db.insert(ProjectTable).values({
      id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [],
    }).onConflictDoNothing().run()
    yield* events.publish(SessionV1.Event.Created, {
      sessionID,
      info: {
        id: sessionID, slug: "scalar", projectID: Project.ID.global,
        directory: "/project", title: "scalar accounting", version: "test",
        time: { created: 1000, updated: 1000 },
      },
    })
    yield* events.publish(SessionV1.Event.MessageUpdated, {
      sessionID,
      info: {
        id: userID, sessionID, role: "user", agent: "build", time: { created: 1001 },
        model: { providerID: "test", modelID: "test" },
      } as SessionV1.User,
    })
    yield* events.publish(SessionV1.Event.MessageUpdated, {
      sessionID,
      info: {
        id: assistantID, sessionID, role: "assistant", parentID: userID,
        modelID: "test", providerID: "test", mode: "build", agent: "build",
        path: { cwd: "/project", root: "/project" }, cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1002 },
      } as SessionV1.Assistant,
    })
    const step = (cost: number, input: number): SessionV1.StepFinishPart => ({
      id: partID, sessionID, messageID: assistantID,
      type: "step-finish", reason: "stop", cost,
      tokens: { total: input + 2, input, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    const totals = () => db.select({
      cost: SessionTable.cost,
      input: SessionTable.tokens_input,
      output: SessionTable.tokens_output,
    }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get()
    yield* events.publish(SessionV1.Event.PartUpdated, { sessionID, part: step(0.5, 10), time: 1003 })
    expect(yield* totals()).toEqual({ cost: 0.5, input: 10, output: 2 })
    yield* events.publish(SessionV1.Event.PartUpdated, { sessionID, part: step(0.75, 20), time: 1004 })
    expect(yield* totals()).toEqual({ cost: 0.75, input: 20, output: 2 })
    yield* events.publish(SessionV1.Event.PartUpdated, {
      sessionID, time: 1005,
      part: {
        id: partID, sessionID, messageID: assistantID, type: "text", text: "replacement",
      } as SessionV1.Part,
    })
    expect(yield* totals()).toEqual({ cost: 0, input: 0, output: 0 })
    const row = yield* db.select({ kind: PartTable.context_kind }).from(PartTable)
      .where(eq(PartTable.id, partID)).get()
    expect(row?.kind).toBe("text")
  }),
)