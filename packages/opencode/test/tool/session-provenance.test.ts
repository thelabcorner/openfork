import { describe, expect, test } from "bun:test"
import { Result, Schema } from "effect"
import { Parameters } from "@/tool/session"
import { ToolJsonSchema } from "@/tool/json-schema"

describe("SessionTool surface", () => {
  test("provider-visible actions exclude creation/prompting mutations", () => {
    const schema = ToolJsonSchema.fromSchema(Parameters)
    expect(schema.properties?.action).toMatchObject({ enum: ["list", "search", "get", "status", "messages", "children", "oxp", "context", "recall", "read", "delete"] })
    for (const action of ["create", "send", "fork", "restore"] as const) {
      expect(Result.isFailure(Schema.decodeUnknownResult(Parameters)({ action }))).toBe(true)
    }
    expect(Result.isSuccess(Schema.decodeUnknownResult(Parameters)({ action: "delete", sessionId: "ses_test" }))).toBe(true)
  })

  test("search exposes bounded recall inputs without mutation fields", () => {
    const properties = ToolJsonSchema.fromSchema(Parameters).properties ?? {}
    expect(properties).toHaveProperty("query")
    expect(properties).toHaveProperty("tool")
    expect(properties).toHaveProperty("scope")
    expect(properties).toHaveProperty("limit")
    expect(properties).toHaveProperty("repairIndex")
  })

  test("model surface contains no prompt/model/delegation mutation fields", () => {
    const properties = ToolJsonSchema.fromSchema(Parameters).properties ?? {}
    for (const key of ["prompt", "title", "model", "agent", "variant", "lastAssistant"]) {
      expect(properties).not.toHaveProperty(key)
    }
    // messageId/partId are exact read-only source locators for action "read"
    // (action-scoped in validateActionParams), never mutation fields.
    expect(properties).toHaveProperty("messageId")
    expect(properties).toHaveProperty("partId")
  })
})
