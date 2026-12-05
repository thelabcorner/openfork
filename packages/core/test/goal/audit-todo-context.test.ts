import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import type { Database } from "@opencode-ai/core/database/database"
import { GoalAuditTodoContext } from "@opencode-ai/core/goal/audit-todo-context"
import { SessionV2 } from "@opencode-ai/core/session"

const sessionID = SessionV2.ID.make("ses_audit_todo_context")

const databaseFailing = (failure: () => Effect.Effect<unknown>) => {
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    all: failure,
    get: failure,
  }
  return { select: () => chain } as unknown as Database.DatabaseShape
}

describe("Goal audit native Todo context", () => {
  test("distinguishes an unavailable snapshot from an empty plan without leaking the raw error", async () => {
    const snapshot = await Effect.runPromise(
      GoalAuditTodoContext.load(
        databaseFailing(() => Effect.die(new Error("PRIVATE_DB_DETAIL"))),
        sessionID,
      ),
    )
    expect(snapshot).toEqual({ status: "unavailable" })
    const rendered = GoalAuditTodoContext.render(snapshot, sessionID)
    expect(rendered).toContain("state: unavailable")
    expect(rendered).toContain("not an empty plan")
    expect(rendered).not.toContain("PRIVATE_DB_DETAIL")
    expect(rendered).not.toContain("(the worker currently reports no native Todo items)")
  })

  test("propagates interruption instead of converting it into an unavailable snapshot", async () => {
    const exit = await Effect.runPromise(
      Effect.exit(GoalAuditTodoContext.load(databaseFailing(() => Effect.interrupt), sessionID)),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.hasInterrupts(exit.cause)).toBe(true)
  })

  test("bounds adversarial escaped fields and keeps well-formed markup", () => {
    const todos = Array.from({ length: 25 }, (_, index) => ({
      content: `<script>alert("${index}")</script>${"&".repeat(900)}`,
      status: `${"x".repeat(500)}${index}`,
      priority: "y".repeat(500),
      contentTruncated: true,
      attributeTruncated: true,
    }))
    const rendered = GoalAuditTodoContext.render(
      { status: "available", total: 500, todos },
      sessionID,
    )

    expect(rendered.length).toBeLessThanOrEqual(GoalAuditTodoContext.MAX_SNAPSHOT_CHARS)
    expect(rendered.startsWith("<native-todo-snapshot")).toBe(true)
    expect(rendered.endsWith("</native-todo-snapshot>")).toBe(true)
    expect(rendered).toContain("omitted")
    expect(rendered).toContain("fields were truncated")
    expect(rendered).toContain("&amp;")
    expect(rendered).toContain("&lt;script&gt;")
    expect(rendered).not.toContain("<script>")
    expect(rendered.match(/<todo /g)?.length).toBe(rendered.match(/<\/todo>/g)?.length)
  })
})
