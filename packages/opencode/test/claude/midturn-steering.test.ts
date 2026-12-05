import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { selectMidTurnSteering } from "../../src/session/llm/claude-steering"

const MODEL = "claude-haiku-5-5"
const SESSION = "ses_steering_test"

function user(id: string, overrides: Record<string, unknown> = {}): SessionV1.Info {
  return {
    id,
    sessionID: SESSION,
    role: "user",
    time: { created: 1 },
    agent: "build",
    model: { providerID: "claude", modelID: MODEL },
    ...overrides,
  } as SessionV1.Info
}

function textPart(text: string): SessionV1.Part {
  return {
    id: "prt_" + text,
    sessionID: SESSION,
    messageID: "msg",
    type: "text",
    text,
  } as SessionV1.Part
}

function select(
  rows: readonly { id: string; data: SessionV1.Info }[],
  partsByMessage: ReadonlyMap<string, readonly SessionV1.Part[]>,
  seen: ReadonlySet<string> = new Set(),
) {
  return selectMidTurnSteering({
    rows,
    partsByMessage,
    seen,
    limit: 4,
    agent: "build",
    providerID: "claude",
    modelID: MODEL,
  })
}

describe("Claude durable user-message steering admission", () => {
  test("keeps genuine new text as distinct SDK user messages in durable order", () => {
    const rows = [
      { id: "one", data: user("one") },
      { id: "two", data: user("two") },
    ]
    const parts = new Map([
      ["one", [textPart("First instruction.")]],
      ["two", [textPart("Second instruction.")]],
    ])
    expect(select(rows, parts)).toEqual([
      { id: "one", text: "First instruction." },
      { id: "two", text: "Second instruction." },
    ])
    expect(select(rows, parts, new Set(["one"]))).toEqual([{ id: "two", text: "Second instruction." }])
  })

  test("never steals host-owned, changed-provider, changed-agent or special-policy turns", () => {
    const rows = [
      { id: "provider", data: user("provider", { model: { providerID: "claude-api", modelID: MODEL } }) },
      { id: "agent", data: user("agent", { agent: "title" }) },
      { id: "system", data: user("system", { system: "Host-only instructions" }) },
      { id: "tools", data: user("tools", { tools: { bash: false } }) },
      { id: "format", data: user("format", { format: { type: "json_schema" } }) },
    ]
    const parts = new Map(rows.map(({ id }) => [id, [textPart("Do not forward.")]] as const))
    expect(select(rows, parts)).toEqual([])
  })

  test("does not degrade attachments, tool operations, or oversized text into steering", () => {
    const rows = [
      { id: "attachment", data: user("attachment") },
      { id: "oversized", data: user("oversized") },
      { id: "synthetic", data: user("synthetic") },
    ]
    const parts = new Map<string, SessionV1.Part[]>([
      ["attachment", [textPart("Please see"), { type: "file" } as SessionV1.Part]],
      ["oversized", [textPart("x".repeat(32_001))]],
      ["synthetic", [{ ...textPart("Do not forward"), synthetic: true } as SessionV1.Part]],
    ])
    expect(select(rows, parts)).toEqual([])
  })
})
