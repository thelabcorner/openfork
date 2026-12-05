import { describe, expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import {
  webMcpExpression,
  WEBMCP_MAX_INPUT_CHARS,
} from "./browser-webmcp"

function fixture() {
  const win = {}
  const calls: Array<{ name: string; input: unknown }> = []
  const main = {
    name: "search_docs",
    title: "Search documentation",
    description: "Search this website\'s documents",
    outputSchema: { type: "object", properties: { documents: { type: "array" } } },
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    window: win,
    origin: "https://example.com",
    annotations: { readOnlyHint: true },
  }
  const iframe = {
    name: "private_frame_action",
    description: "Should never be exposed",
    inputSchema: { type: "object" },
    window: {},
    origin: "https://example.com",
  }
  const context = {
    TextEncoder,
    document: {
      modelContext: {
        getTools: async () => [main, iframe],
        executeTool: async (tool: { name: string }, input: unknown) => {
          calls.push({ name: tool.name, input })
          return "Found a document"
        },
      },
    },
    location: { href: "https://example.com/search", origin: "https://example.com" },
    window: win,
  }
  const run = async (request: Parameters<typeof webMcpExpression>[0] = null) =>
    await runInNewContext(webMcpExpression(request), context, { timeout: 5000 }) as any
  return { run, calls, main, iframe, context }
}

describe("WebMCP page-native owned document consumer", () => {
  test("lists only the main frame, includes exact schema and stable signature", async () => {
    const f = fixture()
    const listed = await f.run()
    expect(listed.supported).toBe(true)
    expect(listed.total).toBe(1)
    expect(listed.truncated).toBe(false)
    expect(listed.url).toBe("https://example.com/search")
    expect(listed.tools.map((x: { name: string }) => x.name)).toEqual(["search_docs"])
    expect(listed.tools[0].signature).toMatch(/^wm1-[0-9a-f]{8}-\d+$/)
    expect(listed.tools[0].annotations).toEqual({ readOnlyHint: true })
    expect(listed.tools[0].title).toBe("Search documentation")
    expect(listed.tools[0].outputSchema).toEqual({ type: "object", properties: { documents: { type: "array" } } })
    expect(f.calls).toHaveLength(0)
  })
  test("executes one freshly signed registered tool, never unregistered sibling", async () => {
    const f = fixture()
    const { signature } = (await f.run()).tools[0]
    const returned = await f.run({ name: "search_docs", signature, input: { query: "WebMCP" } })
    expect(returned.status).toBe("returned")
    expect(returned.executionMayHaveOccurred).toBe(true)
    expect(returned.output).toBe("Found a document")
    expect(f.calls).toEqual([{ name: "search_docs", input: { query: "WebMCP" } }])
    const denied = await f.run({ name: "private_frame_action", signature, input: {} })
    expect(denied.status).toBe("stale-tool")
    expect(denied.executionMayHaveOccurred).toBe(false)
    expect(f.calls).toHaveLength(1)
  })
  test("changed registration is rejected before any page callback", async () => {
    const f = fixture()
    const { signature } = (await f.run()).tools[0]
    f.main.annotations.readOnlyHint = false
    const denied = await f.run({ name: "search_docs", signature, input: {} })
    expect(denied.status).toBe("stale-tool")
    expect(f.calls).toHaveLength(0)
  })
  test("missing browser support is truthful; no generic eval backdoor", async () => {
    const f = fixture()
    delete (f.context.document as { modelContext?: unknown }).modelContext
    const listed = await f.run()
    expect(listed.supported).toBe(false)
    expect(listed.tools).toEqual([])
    const called = await f.run({ name: "search_docs", signature: "wm1-12345678-10", input: {} })
    expect(called.status).toBe("unsupported")
    expect(called.executionMayHaveOccurred).toBe(false)
    expect(f.calls).toHaveLength(0)
  })
  test("page-side exception reports ambiguous side effects without automatically retrying", async () => {
    const f = fixture()
    const { signature } = (await f.run()).tools[0]
    f.context.document.modelContext.executeTool = async () => {
      f.calls.push({ name: "search_docs", input: {} })
      throw new Error("Website failed after committing")
    }
    const result = await f.run({ name: "search_docs", signature, input: {} })
    expect(result.status).toBe("execution-error")
    expect(result.executionMayHaveOccurred).toBe(true)
    expect(f.calls).toHaveLength(1)
  })
  test("bounded input rejects invalid and oversized values before evaluating the page", () => {
    expect(() => webMcpExpression({ name: "search_docs", signature: "wrong", input: {} })).toThrow()
    expect(() => webMcpExpression({ name: "search_docs", signature: "wm1-12345678-10", input: { q: "x".repeat(WEBMCP_MAX_INPUT_CHARS) } })).toThrow()
    expect(() => webMcpExpression({ name: "", signature: "wm1-12345678-10", input: {} })).toThrow()
  })
})

describe("WebMCP compatibility and bounded registry", () => {
  test("Chrome legacy JSON schema string uses serialized JSON arguments exactly once", async () => {
    const { runInNewContext } = await import("node:vm")
    const window = {}
    const calls: unknown[] = []
    const tool = {
      name: "old_tool", description: "Chrome 150 era",
      inputSchema: JSON.stringify({ type: "object", properties: { q: { type: "string" } } }),
      window, origin: "https://example.com",
    }
    const context = {
      TextEncoder,
      document: { modelContext: {
        getTools: async () => [tool],
        executeTool: async (_tool: unknown, input: unknown) => {
          calls.push(input)
          return "ok"
        },
      } },
      location: { origin: "https://example.com", href: "https://example.com/test" },
      window,
    }
    const list = await runInNewContext(webMcpExpression(), context) as any
    expect(list.tools[0].inputSchema).toEqual({ type: "object", properties: { q: { type: "string" } } })
    const result = await runInNewContext(webMcpExpression({
      name: "old_tool", signature: list.tools[0].signature, input: { q: "answer" },
    }), context) as any
    expect(result.status).toBe("returned")
    expect(calls).toEqual(['{"q":"answer"}'])
  })

  test("large website catalogs are truncated before exceeding the native relay budget", async () => {
    const { runInNewContext } = await import("node:vm")
    const window = {}
    const tools = Array.from({ length: 40 }, (_, i) => ({
      name: "tool_" + i, description: "Description " + "x".repeat(3400),
      inputSchema: { type: "object", properties: {} },
      window, origin: "https://example.com",
    }))
    const context = {
      TextEncoder,
      document: { modelContext: { getTools: async () => tools,
        executeTool: async () => { throw new Error("listing must not call") } } },
      location: { origin: "https://example.com", href: "https://example.com/test" }, window,
    }
    const result = await runInNewContext(webMcpExpression(), context) as any
    expect(result.total).toBe(40)
    expect(result.truncated).toBe(true)
    expect(result.tools.length).toBeLessThan(32)
    expect(JSON.stringify(result).length).toBeLessThan(48_000)
  })
})
