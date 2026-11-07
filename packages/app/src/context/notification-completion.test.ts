import { describe, expect, test } from "bun:test"
import { createCompletionNotificationGate } from "./notification-completion"

const human = (sessionID: string, id: string, owner: "user" | "host" | undefined = "user") => ({
  type: "message.updated",
  properties: { info: { sessionID, id, role: "user", provenance: owner ? { owner, source: "test" } : undefined } },
})
const assistant = (sessionID: string, parentID: string, id: string, extra: Record<string, unknown> = {}) => ({
  type: "message.updated",
  properties: { info: { sessionID, parentID, id, role: "assistant", time: { completed: 100 }, ...extra } },
})

describe("turn-scoped completion notifications", () => {
  test("requires a completed, explicitly human-owned turn", () => {
    const gate = createCompletionNotificationGate()
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
    gate.observe(human("ses_a", "msg_host", "host"))
    gate.observe(assistant("ses_a", "msg_host", "msg_bot"))
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
    gate.observe({ type: "message.updated", properties: { info: { sessionID: "ses_a", id: "msg_legacy", role: "user" } } })
    gate.observe(assistant("ses_a", "msg_legacy", "msg_old"))
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
    gate.observe(human("ses_a", "msg_user"))
    gate.observe(assistant("ses_a", "msg_user", "msg_response"))
    expect(gate.consumeIdle("ses_a")).toBe("msg_user")
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
    gate.observe(assistant("ses_a", "msg_user", "msg_response"))
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
  })

  test("new human turns in same session each complete exactly once", () => {
    const gate = createCompletionNotificationGate()
    for (const input of ["msg_1", "msg_2", "msg_3"]) {
      gate.observe(human("ses_a", input))
      gate.observe(assistant("ses_a", input, input + "_response"))
      expect(gate.consumeIdle("ses_a")).toBe(input)
    }
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
  })

  test("ignores errors, incomplete assistant steps, cancelled idle, and unrelated parents", () => {
    const gate = createCompletionNotificationGate()
    gate.observe(human("ses_a", "msg_1"))
    gate.observe({ type: "message.updated", properties: { info: { role: "assistant", id: "msg_a", parentID: "msg_1", sessionID: "ses_a" } } })
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
    gate.observe(assistant("ses_a", "msg_wrong", "msg_b"))
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
    gate.observe(assistant("ses_a", "msg_1", "msg_c", { error: { name: "Failed" } }))
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
    gate.observe(assistant("ses_a", "msg_1", "msg_d"))
    expect(gate.consumeIdle("ses_a", "aborted")).toBeUndefined()
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
    gate.observe({ type: "session.error", properties: { sessionID: "ses_a" } })
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
  })

  test("host synthetic admission suppresses stale human completion; current/V2 input completion is supported", () => {
    const gate = createCompletionNotificationGate()
    gate.observe({ type: "session.next.prompted", properties: { sessionID: "ses_a", messageID: "msg_1", provenance: { owner: "user" } } })
    gate.observe({ type: "session.next.input.completed", properties: { sessionID: "ses_a", messageID: "msg_1" } })
    expect(gate.consumeIdle("ses_a")).toBe("msg_1")
    gate.observe({ type: "session.next.prompted", properties: { sessionID: "ses_a", messageID: "msg_2", provenance: { owner: "user" } } })
    gate.observe({ type: "session.next.input.completed", properties: { sessionID: "ses_a", messageID: "msg_2" } })
    gate.observe({ type: "session.next.synthetic.admitted", properties: { sessionID: "ses_a", messageID: "msg_host" } })
    expect(gate.consumeIdle("ses_a")).toBeUndefined()
  })

  test("keeps completed turn routing isolated across sessions", () => {
    const gate = createCompletionNotificationGate()
    gate.observe(human("ses_a", "msg_1"))
    gate.observe(assistant("ses_a", "msg_1", "msg_a"))
    gate.observe(human("ses_b", "msg_2"))
    gate.observe(assistant("ses_b", "msg_2", "msg_b"))
    expect(gate.consumeIdle("ses_b")).toBe("msg_2")
    expect(gate.consumeIdle("ses_a")).toBe("msg_1")
  })
})
