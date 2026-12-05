import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { resolveCurrentEvidence } from "../../src/tool/memory-evidence-context"

type Message = SessionV1.WithParts
const sessionID = "ses_real"
const invocation = (messages: Message[], retention?: "none") => ({
  sessionID: sessionID as any,
  messageID: "msg_current" as any,
  messages,
  ...(retention ? { retention } : {}),
})
const user = (id: string, text: string, owner: "user" | "host" = "user", source?: string): Message => ({
  info: {
    id,
    sessionID,
    role: "user",
    provenance: { owner, source: source ?? (owner === "user" ? "prompt" : "goal.continuation") },
  } as any,
  parts: [{ type: "text", text, synthetic: false }] as any,
})
const tool = (messageID: string, partID: string, name: string, output: string): Message => ({
  info: { id: messageID, sessionID, role: "assistant" } as any,
  parts: [{
    id: partID,
    sessionID,
    messageID,
    type: "tool",
    tool: name,
    state: { status: "completed", output },
  }] as any,
})

describe("native Memory evidence resolution", () => {
  test("binds a bare user_message to the latest explicitly human-owned user turn", () => {
    const messages = [user("msg_older", "Previous request"), user("msg_human", "Persist my preference")]
    expect(resolveCurrentEvidence([{ source_type: "user_message" }], invocation(messages))).toEqual([{
      source_type: "user_message", session_id: sessionID, message_id: "msg_human",
    }])
    expect(resolveCurrentEvidence([{ source_type: "user_message", excerpt: "Previous request" }], invocation(messages))).toEqual([{
      source_type: "user_message", excerpt: "Previous request", session_id: sessionID, message_id: "msg_older",
    }])
  })

  test("never borrows human evidence across a host continuation or fabricated role", () => {
    const history = [user("msg_real", "Actual human request"), user("msg_host", "Goal continuation", "host")]
    expect(() => resolveCurrentEvidence([{ source_type: "user_message" }], invocation(history))).toThrow(
      "Cannot resolve user_message",
    )
    expect(() => resolveCurrentEvidence([{ source_type: "user_message", excerpt: "Goal continuation" }], invocation(history)))
      .toThrow("Cannot resolve user_message")
    const unknown = user("msg_unknown", "Unattributed")
    const uncertain = [{ ...unknown, info: { ...unknown.info, provenance: undefined } } as Message]
    expect(() => resolveCurrentEvidence([{ source_type: "user_message" }], invocation(uncertain))).toThrow(
      "Cannot resolve user_message",
    )
  })

  test("binds one real tool result, not the currently invoking memory tool", () => {
    const history = [
      user("msg_human", "Remember the test outcome"),
      tool("msg_assistant", "prt_test", "process", "PASS all 8 cases"),
      tool("msg_assistant2", "prt_memory", "memory", "Stored memory"),
    ]
    expect(resolveCurrentEvidence([{ source_type: "tool_output" }], invocation(history))).toEqual([{
      source_type: "tool_output",
      session_id: sessionID, message_id: "msg_assistant", part_id: "prt_test",
    }])
  })

  test("ambiguous tool outputs fail with bounded actionable candidate IDs, not guessed provenance", () => {
    const history = [
      tool("msg_old", "prt_old", "process", "Ancient result"),
      user("msg_human", "Please remember the result"),
      tool("msg_new_a", "prt_a", "read", "Alpha marker"),
      tool("msg_new_b", "prt_b", "process", "Beta marker"),
    ]
    expect(() => resolveCurrentEvidence([{ source_type: "tool_output" }], invocation(history)))
      .toThrow("2 candidate(s)")
    expect(resolveCurrentEvidence([{ source_type: "tool_output", excerpt: "Beta marker" }], invocation(history))).toEqual([{
      source_type: "tool_output", excerpt: "Beta marker",
      session_id: sessionID, message_id: "msg_new_b", part_id: "prt_b",
    }])
    expect(resolveCurrentEvidence([{ source_type: "tool_output", part_id: "prt_a" }], invocation(history))).toEqual([{
      source_type: "tool_output", part_id: "prt_a",
      session_id: sessionID, message_id: "msg_new_a",
    }])
    expect(() => resolveCurrentEvidence([{ source_type: "tool_output", excerpt: "Not present" }], invocation(history)))
      .toThrow("0 candidate(s)")
  })

  test("does not manufacture historical/external identities or repair an explicit different Session", () => {
    const history = [user("msg_human", "User text"), tool("msg_tool", "prt_one", "read", "hello")]
    const external = [{ source_type: "user_message" as const }]
    expect(resolveCurrentEvidence(external, invocation(history, "none"))).toEqual(external)
    const other = [{ source_type: "tool_output" as const, session_id: "ses_other" }]
    expect(resolveCurrentEvidence(other, invocation(history))).toEqual(other)
    const explicit = [{
      source_type: "tool_output" as const, session_id: sessionID, message_id: "msg_supplied", part_id: "prt_supplied",
    }]
    expect(resolveCurrentEvidence(explicit, invocation(history))).toEqual(explicit)
  })
})
