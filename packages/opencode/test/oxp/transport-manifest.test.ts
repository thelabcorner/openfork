import { describe, expect, test } from "bun:test"
import { OxpSurface } from "../../src/oxp/surface"
import { OXP_STATIC_TRANSPORT } from "../../src/oxp/transport-manifest"

describe("build-generated OXP transport manifest parity", () => {
  test("reproduces every real direct-tool schema, annotation, and instruction", () => {
    expect(OXP_STATIC_TRANSPORT.fingerprint).toBe(OxpSurface.FINGERPRINT)
    expect(OXP_STATIC_TRANSPORT.majorVersion).toBe(OxpSurface.MAJOR_VERSION)
    expect(OXP_STATIC_TRANSPORT.instructions).toBe(OxpSurface.SERVER_INSTRUCTIONS)
    expect(OXP_STATIC_TRANSPORT.tools).toEqual(OxpSurface.TOOLS)
    expect(OXP_STATIC_TRANSPORT.outputSchema).toEqual(OxpSurface.OUTPUT_SCHEMA)
    expect(OXP_STATIC_TRANSPORT.legacyOutputSchema).toEqual(OxpSurface.LEGACY_OUTPUT_SCHEMA)
  })

  test("advertises executable child inventory continuation in the direct Session contract", () => {
    const session = OXP_STATIC_TRANSPORT.tools.find((item) => item.name === "openfork_session")
    expect(session).toBeDefined()
    expect(session?.description).toContain("order=created")
    expect(session?.description).toContain("nextCursor")
    const order = (session?.inputSchema as {
      properties?: { order?: { anyOf?: Array<{ enum?: string[] }> } }
    }).properties?.order
    expect(order?.anyOf?.find((part) => part.enum)?.enum).toEqual(["recent", "created"])
  })

  test("advertises only native Session Todo planning and objective-oriented Goal inputs", () => {
    const session = OXP_STATIC_TRANSPORT.tools.find((item) => item.name === "openfork_session")!
    const properties = (session.inputSchema as { properties: Record<string, any> }).properties
    const goal = properties.goal.anyOf.find((branch: { type: string }) => branch.type === "object")
    expect(goal).toBeDefined()
    expect(goal.properties.action.enum).not.toContain("claim_step")
    expect(goal.properties.action.enum).not.toContain("release_step")
    for (const retired of ["steps", "stepID", "stepStatus", "appendSteps"]) {
      expect(goal.properties).not.toHaveProperty(retired)
    }
    expect(goal.properties).toHaveProperty("objective")
    expect(goal.properties).toHaveProperty("evidence")
    expect(properties).toHaveProperty("todos")
    expect(JSON.stringify(properties.action)).toContain("todo_get")
    expect(JSON.stringify(properties.action)).toContain("todo_set")
  })

  test("cannot poison the next list call by mutating a nested schema", () => {
    expect(Object.isFrozen(OXP_STATIC_TRANSPORT.tools)).toBe(true)
    const first = OXP_STATIC_TRANSPORT.tools[0]!
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.inputSchema)).toBe(true)
    const original = JSON.stringify(first.inputSchema)
    try {
      // A model-origin MCP call must not modify the server-owned static schema.
      ;(first.inputSchema as { properties?: unknown }).properties = {}
    } catch {}
    expect(JSON.stringify(first.inputSchema)).toBe(original)
  })
})
