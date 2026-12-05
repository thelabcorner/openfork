import { afterEach, describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { Context, Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { GoalStepTable } from "@opencode-ai/core/goal/sql"
import { Goal } from "@opencode-ai/schema/goal"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { AppRuntime } from "../../src/effect/app-runtime"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { GoalPaths } from "../../src/server/routes/instance/httpapi/groups/goal"
import { SessionPaths } from "../../src/server/routes/instance/httpapi/groups/session"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"

const context = Context.empty() as Context.Context<unknown>
const pathFor = (route: string, params: Record<string, string>) =>
  Object.entries(params).reduce((path, [key, value]) => path.replace(`:${key}`, value), route)

function request(route: string, directory: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("x-opencode-directory", directory)
  if (init.body !== undefined) headers.set("content-type", "application/json")
  return HttpApiApp.webHandler().handler(new Request(`http://localhost${route}`, { ...init, headers }), context)
}

async function json<T>(response: Response) {
  const body = await response.json()
  if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(body)}`)
  return body as T
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("Retired Goal step HttpApi", () => {
  test("cannot mutate a real historical step and supports only objective/criterion evidence", async () => {
    // Do not allow this old-format storage fixture to touch a real database,
    // even if this test is accidentally invoked without the package preload.
    expect(Database.path()).toBe(":memory:")
    await using tmp = await tmpdir({ git: true })
    const session = await json<{ id: string; projectID: string }>(
      await request(SessionPaths.create, tmp.path, {
        method: "POST", body: JSON.stringify({ title: "Retired step boundary" }),
      }),
    )
    const created = await json<{ goal: { id: string; revision: number }; criteria: unknown[] }>(
      await request(GoalPaths.create, tmp.path, {
        method: "POST",
        body: JSON.stringify({ projectID: session.projectID, title: "Whole objective", objective: "Verify the actual result." }),
      }),
    )
    expect(created).not.toHaveProperty("steps")
    const goalID = Goal.ID.make(created.goal.id)
    const sessionID = SessionSchema.ID.make(session.id)
    const stepID = Goal.StepID.make("gst_historical_http_boundary")
    const original = await AppRuntime.runPromise(Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db.insert(GoalStepTable).values({
        id: stepID, goal_id: goalID, position: 0, title: "Legacy task", description: "Do not mutate",
        status: "pending", assigned_session_id: sessionID, attempts: 2,
      }).run().pipe(Effect.orDie)
      return yield* db.select().from(GoalStepTable).where(eq(GoalStepTable.id, stepID)).get().pipe(Effect.orDie)
    }))
    expect(original?.status).toBe("pending")

    // Use the former literal URL, not a removed generated client method.
    // A valid, existing row makes this a discriminating dispatch test.
    const removed = await request(`/goal/${goalID}/step/${stepID}`, tmp.path, {
      method: "PATCH",
      body: JSON.stringify({ expectedRevision: created.goal.revision, status: "completed", assignedSessionID: null }),
    })
    expect([404, 405]).toContain(removed.status)
    const getRoute = pathFor(GoalPaths.get, { goalID })
    const current = await json<typeof created>(await request(getRoute, tmp.path))
    expect(current.goal.revision).toBe(created.goal.revision)
    expect(current).not.toHaveProperty("steps")
    const stored = await AppRuntime.runPromise(Effect.gen(function* () {
      const { db } = yield* Database.Service
      return yield* db.select().from(GoalStepTable).where(eq(GoalStepTable.id, stepID)).get().pipe(Effect.orDie)
    }))
    expect(stored).toEqual(original)

    const evidenceRoute = pathFor(GoalPaths.evidence, { goalID })
    const oldEvidence = await request(evidenceRoute, tmp.path, {
      method: "POST",
      body: JSON.stringify({
        expectedRevision: current.goal.revision, stepID, type: "test",
        summary: "Do not reinterpret old step proof as whole-objective evidence",
      }),
    })
    expect(oldEvidence.status).toBe(400)
    expect(await json<unknown[]>(await request(evidenceRoute, tmp.path))).toEqual([])
    expect((await json<typeof created>(await request(getRoute, tmp.path))).goal.revision).toBe(current.goal.revision)

    const evidence = await json<{ summary: string; stepID?: string; criterionID?: string }>(
      await request(evidenceRoute, tmp.path, {
        method: "POST",
        body: JSON.stringify({ expectedRevision: current.goal.revision, type: "test", sessionID, summary: "Objective-level test result" }),
      }),
    )
    expect(evidence.summary).toBe("Objective-level test result")
    expect(evidence.stepID).toBeUndefined()
    expect(evidence.criterionID).toBeUndefined()
    expect(await json<unknown[]>(await request(evidenceRoute, tmp.path))).toHaveLength(1)
  }, 30_000)
})
