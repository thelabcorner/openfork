import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Permission } from "@/permission"
import { SessionID } from "@/session/schema"
import type { Session } from "@/session/session"
import * as TaskAvailability from "@/session/task-availability"

const root = { id: SessionID.make("ses_task_availability_root") } as Session.Info
const child = { id: SessionID.make("ses_task_availability_child"), parentID: root.id } as Session.Info
const sessions = { get: () => Effect.succeed(root) }
const ruleset = Permission.fromConfig({ "*": "allow" })

describe("Task availability", () => {
  test("uses actual lineage depth and keeps approved nesting distinct from permission", async () => {
    expect(await Effect.runPromise(TaskAvailability.sessionDepth(sessions, child))).toBe(1)
    expect(await Effect.runPromise(TaskAvailability.restriction({ ruleset, session: root, sessions, maxDepth: 1 }))).toBeUndefined()
    expect(await Effect.runPromise(TaskAvailability.restriction({ ruleset, session: child, sessions, maxDepth: 1 }))).toContain("depth limit")
    expect(await Effect.runPromise(TaskAvailability.restriction({ ruleset, session: child, sessions, maxDepth: 2 }))).toBeUndefined()
  })

  test("effective Session denial and turn disable outrank a mention", async () => {
    const deny = Permission.merge(ruleset, Permission.fromConfig({ task: "deny" }))
    const reason = await Effect.runPromise(TaskAvailability.restriction({
      ruleset: deny, session: child, sessions, maxDepth: 2,
    }))
    expect(reason).toContain("permissions restrict")
    const instruction = TaskAvailability.mentionInstruction("general", reason)
    expect(instruction).toContain("Do not try alternate invocation routes")
    expect(instruction).not.toContain("generate a standalone prompt")
    expect(TaskAvailability.entryRestriction(ruleset, { task: false })).toContain("disabled")
  })

  test("ordinary eligible targets receive conditional instructions; special agents do not", () => {
    expect(TaskAvailability.mentionInstruction("general")).toContain('subagent_type="general"')
    expect(TaskAvailability.mentionInstruction("general")).toContain("If Task is exposed")
    expect(TaskAvailability.mentionInstruction("dreamer")).toContain("host-owned special agent")
    expect(TaskAvailability.mentionInstruction("dreamer")).not.toContain('subagent_type="dreamer"')
  })
})