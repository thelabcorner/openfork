import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect } from "bun:test"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type ServerCapabilities,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit, Fiber } from "effect"
import type { MCP as MCPNS } from "../../src/mcp/index"
import { MCP, NATIVE_CODE_IDLE_TTL_MS, OXP_IDLE_TTL_MS } from "../../src/mcp/index"
import { McpOAuthCallback } from "../../src/mcp/oauth-callback"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(MCP.node))
const stdioFixture = path.join(import.meta.dir, "../fixture/mcp-lifecycle-stdio.ts")

type Page<T> = { items: T[]; nextCursor?: string }

interface LifecycleServerState {
  tools: Tool[]
  prompts: Array<{ name: string; description?: string }>
  resources: Array<{ name: string; uri: string; description?: string }>
  resourceTemplates: Array<{ name: string; uriTemplate: string; description?: string }>
  toolPages?: Record<string, Page<Tool>>
  promptPages?: Record<string, Page<{ name: string; description?: string }>>
  resourcePages?: Record<string, Page<{ name: string; uri: string; description?: string }>>
  resourceTemplatePages?: Record<string, Page<{ name: string; uriTemplate: string; description?: string }>>
  listToolsError?: string
  forceHTTPStatus?: number
  initializations: number
  beforeListToolsResponse?: () => Promise<void>
  requestDelay?: number
  beforeToolResponse?: () => Promise<void>
  roots?: Array<{ uri: string; name?: string }>
  requests: string[]
  toolCalls: Array<{ name: string; args: unknown }>
  aborted: number
}

function lifecycleServer(input?: { capabilities?: ServerCapabilities; instructions?: string; requestRoots?: boolean }) {
  const capabilities = input?.capabilities ?? { tools: {}, prompts: {}, resources: {} }
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const state: LifecycleServerState = {
        tools: [{ name: "test_tool", description: "A test tool", inputSchema: { type: "object", properties: {} } }],
        prompts: [],
        resources: [],
        resourceTemplates: [],
        requests: [],
        toolCalls: [],
        aborted: 0,
        initializations: 0,
      }

      const makeProtocol = async () => {
        const protocol = new Server(
          { name: "mcp-lifecycle", version: "1.0.0" },
          { capabilities, instructions: input?.instructions },
        )
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          enableJsonResponse: true,
        })

        if (capabilities.tools) {
          protocol.setRequestHandler(ListToolsRequestSchema, async (request) => {
            if (state.listToolsError) throw new Error(state.listToolsError)
            const page = state.toolPages?.[request.params?.cursor ?? "initial"]
            const listed = page?.items ?? state.tools
            const nextCursor = page?.nextCursor
            await state.beforeListToolsResponse?.()
            return { tools: listed, nextCursor }
          })
          protocol.setRequestHandler(CallToolRequestSchema, ({ params }) => {
            state.toolCalls.push({
              name: params.name,
              args: params.arguments,
            })
            if (state.beforeToolResponse) return state.beforeToolResponse().then(() => ({
              content: [{ type: "text" as const, text: `called:${params.name}` }],
            }))
            if (state.requestDelay) return Bun.sleep(state.requestDelay).then(() => ({
              content: [{ type: "text" as const, text: `called:${params.name}` }],
            }))
            return Promise.resolve({
              content: [
                {
                  type: "text" as const,
                  text: `called:${params.name}`,
                },
              ],
            })
          })
        }
        if (capabilities.prompts) {
          protocol.setRequestHandler(ListPromptsRequestSchema, (request) => {
            const page = state.promptPages?.[request.params?.cursor ?? "initial"]
            return Promise.resolve({ prompts: page?.items ?? state.prompts, nextCursor: page?.nextCursor })
          })
          protocol.setRequestHandler(GetPromptRequestSchema, async () => {
            if (state.requestDelay) await Bun.sleep(state.requestDelay)
            return { messages: [{ role: "user", content: { type: "text", text: "prompt result" } }] }
          })
        }
        if (capabilities.resources) {
          protocol.setRequestHandler(ListResourcesRequestSchema, (request) => {
            const page = state.resourcePages?.[request.params?.cursor ?? "initial"]
            return Promise.resolve({ resources: page?.items ?? state.resources, nextCursor: page?.nextCursor })
          })
          protocol.setRequestHandler(ListResourceTemplatesRequestSchema, (request) => {
            const page = state.resourceTemplatePages?.[request.params?.cursor ?? "initial"]
            return Promise.resolve({
              resourceTemplates: page?.items ?? state.resourceTemplates,
              nextCursor: page?.nextCursor,
            })
          })
          protocol.setRequestHandler(ReadResourceRequestSchema, async (request) => {
            if (state.requestDelay) await Bun.sleep(state.requestDelay)
            return { contents: [{ uri: request.params.uri, text: "resource result" }] }
          })
        }

        protocol.oninitialized = () => {
          state.initializations++
          if (!input?.requestRoots) return
          if (!protocol.getClientCapabilities()?.roots) return
          void Bun.sleep(25)
            .then(() => protocol.listRoots())
            .then((result) => {
              state.roots = result.roots
            })
            .catch(() => {})
        }
        await protocol.connect(transport)
        return { protocol, transport }
      }

      let current = await makeProtocol()
      const http = Bun.serve({
        port: 0,
        fetch(request) {
          state.requests.push(request.method)
          request.signal.addEventListener("abort", () => state.aborted++)
          if (state.forceHTTPStatus) return new Response("MCP endpoint unavailable", { status: state.forceHTTPStatus })
          return current.transport.handleRequest(request)
        },
      })

      return {
        state,
        url: http.url.toString(),
        sendToolListChanged: () => current.protocol.sendToolListChanged(),
        restart: async () => {
          await current.protocol.close().catch(() => {})
          current = await makeProtocol()
        },
        close: async () => {
          await current.protocol.close().catch(() => {})
          http.stop(true)
        },
      }
    }),
    (server) => Effect.promise(server.close),
  )
}

function hangingLifecycleServer() {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const protocol = new Server({ name: "mcp-lifecycle-hanging", version: "1.0.0" }, { capabilities: { tools: {} } })
      protocol.setRequestHandler(ListToolsRequestSchema, () => Promise.resolve({ tools: [] }))
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
      })
      await protocol.connect(transport)
      const requests: string[] = []
      let aborted = 0
      const http = Bun.serve({
        port: 0,
        fetch(request) {
          requests.push(request.method)
          request.signal.addEventListener("abort", () => aborted++)
          return new Promise<Response>(() => {})
        },
      })
      return {
        requests,
        aborted: () => aborted,
        url: http.url.toString(),
        close: async () => {
          await protocol.close().catch(() => {})
          http.stop(true)
        },
      }
    }),
    (server) => Effect.promise(server.close),
  )
}

function statusName(status: Record<string, MCPNS.Status> | MCPNS.Status, server: string) {
  if ("status" in status) return status.status
  return status[server]?.status
}

const remote = (url: string, timeout?: number) => ({ type: "remote" as const, url, oauth: false as const, timeout })

it.instance("a failed same-authority MCP replacement retains the connected client and its catalog", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    const config = remote(server.url)
    yield* mcp.add("stable-replacement", config)
    const original = (yield* mcp.clients())["stable-replacement"]
    expect(original).toBeDefined()
    expect(Object.keys(yield* mcp.tools())).toEqual(["stable-replacement_test_tool"])

    server.state.forceHTTPStatus = 503
    const result = yield* mcp.add("stable-replacement", config)
    expect(statusName(result.status, "stable-replacement")).toBe("connected")
    expect((yield* mcp.clients())["stable-replacement"]).toBe(original)
    expect(Object.keys(yield* mcp.tools())).toEqual(["stable-replacement_test_tool"])

    delete server.state.forceHTTPStatus
    yield* mcp.invokeTool({ server: "stable-replacement", tool: "test_tool", args: { retained: true } })
    expect(server.state.toolCalls).toEqual([{ name: "test_tool", args: { retained: true } }])
  }),
)

it.instance("a failed changed-authority MCP replacement revokes the old client and catalog", () =>
  Effect.gen(function* () {
    const first = yield* lifecycleServer()
    const denied = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("changed-replacement", remote(first.url))
    const original = (yield* mcp.clients())["changed-replacement"]
    expect(original).toBeDefined()
    denied.state.forceHTTPStatus = 503

    const result = yield* mcp.add("changed-replacement", remote(denied.url))
    expect(statusName(result.status, "changed-replacement")).toBe("failed")
    expect((yield* mcp.clients())["changed-replacement"]).toBeUndefined()
    expect(Object.keys(yield* mcp.tools())).not.toContain("changed-replacement_test_tool")
    expect((yield* mcp.exactTools()).some((tool) => tool.server === "changed-replacement")).toBe(false)
  }),
)

it.instance("same URL with rotated MCP credentials is a new authority and may not reuse the old connection", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    const original = { ...remote(server.url), headers: { Authorization: "Bearer old-test-credential" } }
    yield* mcp.add("rotated-credential", original)
    expect((yield* mcp.clients())["rotated-credential"]).toBeDefined()
    server.state.forceHTTPStatus = 503

    const rotated = { ...remote(server.url), headers: { Authorization: "Bearer new-test-credential" } }
    const result = yield* mcp.add("rotated-credential", rotated)
    expect(statusName(result.status, "rotated-credential")).toBe("failed")
    expect((yield* mcp.clients())["rotated-credential"]).toBeUndefined()
    expect((yield* mcp.exactTools()).some((tool) => tool.server === "rotated-credential")).toBe(false)
  }),
)

it.instance("explicit MCP disable still revokes an otherwise healthy same-authority client", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("explicit-disabled-replacement", remote(server.url))
    expect((yield* mcp.clients())["explicit-disabled-replacement"]).toBeDefined()
    const result = yield* mcp.add("explicit-disabled-replacement", { ...remote(server.url), enabled: false })
    expect(statusName(result.status, "explicit-disabled-replacement")).toBe("disabled")
    expect((yield* mcp.clients())["explicit-disabled-replacement"]).toBeUndefined()
    expect(Object.keys(yield* mcp.tools())).not.toContain("explicit-disabled-replacement_test_tool")
  }),
)

it.instance("advertises and lists the instance directory as its root", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ requestRoots: true })
    const mcp = yield* MCP.Service
    const test = yield* TestInstance
    yield* mcp.add("roots", remote(server.url))

    const roots = yield* pollWithTimeout(
      Effect.sync(() => server.state.roots),
      "server did not receive roots",
    )
    expect(roots).toEqual([{ uri: pathToFileURL(test.directory).href }])
  }),
)

it.instance(
  "local mcp cwd resolves relative paths against instance directory",
  () =>
    Effect.gen(function* () {
      const mcp = yield* MCP.Service
      const test = yield* TestInstance
      yield* mcp.add("rel-cwd", {
        type: "local",
        command: [process.execPath, stdioFixture],
        cwd: "plugins/sub",
      })

      expect((yield* mcp.tools())["rel-cwd_current_directory"]?.def.description).toBe(
        path.resolve(test.directory, "plugins/sub"),
      )
    }),
  { init: (directory) => Effect.promise(() => Bun.$`mkdir -p ${path.join(directory, "plugins/sub")}`.quiet()) },
)

it.instance("tools() reuses cached definitions until a protocol notification", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: { listChanged: true } } })
    const mcp = yield* MCP.Service
    yield* mcp.add("cache-server", remote(server.url))
    server.state.tools = [{ name: "next_tool", inputSchema: { type: "object", properties: {} } }]

    expect(Object.keys(yield* mcp.tools())).toEqual(["cache-server_test_tool"])
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        const keys = Object.keys(yield* mcp.tools())
        return keys.includes("cache-server_next_tool") ? keys : undefined
      }),
      "tool cache did not refresh",
    )
    expect(Object.keys(yield* mcp.tools())).toEqual(["cache-server_next_tool"])
  }),
)

it.instance("a tools/list_changed replacement invalidates an already admitted matching tool", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: { listChanged: true } } })
    const mcp = yield* MCP.Service
    yield* mcp.add("relisted-server", remote(server.url))
    const admitted = (yield* mcp.tools())["relisted-server_test_tool"]!.def
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        const current = (yield* mcp.tools())["relisted-server_test_tool"]?.def
        return current && current !== admitted ? true : undefined
      }),
      "MCP tool catalog was not replaced by list_changed",
    )
    const stale = yield* mcp.invokeTool({
      server: "relisted-server",
      tool: "test_tool",
      args: { from: "old-list" },
      expectedDefinition: admitted,
    }).pipe(Effect.exit)
    expect(Exit.isFailure(stale)).toBe(true)
    expect(server.state.toolCalls).toEqual([])
    const current = (yield* mcp.tools())["relisted-server_test_tool"]!.def
    yield* mcp.invokeTool({
      server: "relisted-server",
      tool: "test_tool",
      args: { from: "fresh-list" },
      expectedDefinition: current,
    })
    expect(server.state.toolCalls).toEqual([{ name: "test_tool", args: { from: "fresh-list" } }])
  }),
)

it.instance("a dropped native MCP client retains its catalog and reconnects before executing one call", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("drop-reconnect", remote(server.url))
    const old = (yield* mcp.clients())["drop-reconnect"]!
    yield* Effect.promise(() => old.close())
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return (yield* mcp.status())["drop-reconnect"]?.status === "failed" ? true : undefined
      }),
      "MCP client close did not mark the server disconnected",
    )
    expect((yield* mcp.exactTools()).map((tool) => tool.def.name)).toEqual(["test_tool"])
    const offlineDefinition = (yield* mcp.exactTools())[0]!.def
    // Legacy client-bearing inventory cannot claim a closed Client object.
    expect(Object.keys(yield* mcp.tools())).toEqual([])
    yield* Effect.promise(server.restart)
    const result = yield* mcp.invokeTool({
      server: "drop-reconnect",
      tool: "test_tool",
      args: { id: 1 },
      expectedDefinition: offlineDefinition,
    })
    expect(result.content).toEqual([{ type: "text", text: "called:test_tool" }])
    expect(server.state.toolCalls).toEqual([{ name: "test_tool", args: { id: 1 } }])
    expect((yield* mcp.status())["drop-reconnect"]?.status).toBe("connected")
    expect((yield* mcp.clients())["drop-reconnect"]).toBeDefined()
  }),
)

it.instance("parallel native calls to one dropped server share one reconnect", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("one-reconnect", remote(server.url))
    expect(server.state.initializations).toBe(1)
    const old = (yield* mcp.clients())["one-reconnect"]!
    yield* Effect.promise(() => old.close())
    yield* Effect.promise(server.restart)
    const left = yield* mcp.invokeTool({ server: "one-reconnect", tool: "test_tool", args: { call: 1 } }).pipe(Effect.forkChild)
    const right = yield* mcp.invokeTool({ server: "one-reconnect", tool: "test_tool", args: { call: 2 } }).pipe(Effect.forkChild)
    yield* Fiber.join(left)
    yield* Fiber.join(right)
    expect(server.state.initializations).toBe(2)
    expect(server.state.toolCalls).toEqual([
      { name: "test_tool", args: { call: 1 } },
      { name: "test_tool", args: { call: 2 } },
    ])
  }),
)

it.instance("native Code idle lease expiry retires a dropped server without reconnect", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("expired-reconnect", { ...remote(server.url), enabled: false })
    yield* mcp.connect("expired-reconnect", "code:expired-owner")
    const connectedAt = Date.now()
    const old = (yield* mcp.clients())["expired-reconnect"]!
    yield* Effect.promise(() => old.close())
    expect((yield* mcp.exactTools()).map((tool) => tool.def.name)).toEqual(["test_tool"])
    expect(yield* mcp.codeSweepIdle(connectedAt + NATIVE_CODE_IDLE_TTL_MS + 100)).toEqual(["expired-reconnect"])
    expect((yield* mcp.status())["expired-reconnect"]?.status).toBe("disabled")
    expect(yield* mcp.exactTools()).toEqual([])
    const requests = server.state.requests.length
    expect(Exit.isFailure(yield* mcp.invokeTool({
      server: "expired-reconnect", tool: "test_tool", args: {},
    }).pipe(Effect.exit))).toBe(true)
    expect(server.state.requests).toHaveLength(requests)
  }),
)

it.instance("permanently missing MCP server drops the stale catalog rather than retrying forever", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("removed-reconnect", remote(server.url))
    const old = (yield* mcp.clients())["removed-reconnect"]!
    yield* Effect.promise(() => old.close())
    yield* Effect.promise(server.restart)
    server.state.forceHTTPStatus = 410
    expect(Exit.isFailure(yield* mcp.invokeTool({
      server: "removed-reconnect", tool: "test_tool", args: {},
    }).pipe(Effect.exit))).toBe(true)
    expect((yield* mcp.status())["removed-reconnect"]?.status).toBe("failed")
    expect(yield* mcp.exactTools()).toEqual([])
    expect(server.state.toolCalls).toEqual([])
    const requests = server.state.requests.length
    expect(Exit.isFailure(yield* mcp.invokeTool({
      server: "removed-reconnect", tool: "test_tool", args: {},
    }).pipe(Effect.exit))).toBe(true)
    expect(server.state.requests).toHaveLength(requests)
  }),
)

it.instance("a failed tools/list_changed revocation is never restored by a later transport close", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: { listChanged: true } } })
    const mcp = yield* MCP.Service
    yield* mcp.add("revoked-before-close", remote(server.url))
    const old = (yield* mcp.clients())["revoked-before-close"]!
    server.state.listToolsError = "cannot list revoked tools"
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return Object.keys(yield* mcp.tools()).length === 0 ? true : undefined
      }),
      "MCP revocation did not invalidate cached tools",
    )
    yield* Effect.promise(() => old.close())
    expect(yield* mcp.exactTools()).toEqual([])
    const requests = server.state.requests.length
    expect(Exit.isFailure(yield* mcp.invokeTool({
      server: "revoked-before-close", tool: "test_tool", args: {},
    }).pipe(Effect.exit))).toBe(true)
    expect(server.state.requests).toHaveLength(requests)
  }),
)

it.instance("a native MCP tool error after dispatch is never replayed as a reconnect", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.beforeToolResponse = () => Promise.reject(new Error("remote tool failed"))
    const mcp = yield* MCP.Service
    yield* mcp.add("no-replay", remote(server.url))
    expect(Exit.isFailure(yield* mcp.invokeTool({
      server: "no-replay", tool: "test_tool", args: { mutate: true },
    }).pipe(Effect.exit))).toBe(true)
    expect(server.state.toolCalls).toEqual([{ name: "test_tool", args: { mutate: true } }])
    expect(server.state.initializations).toBe(1)
  }),
)

it.instance("manual native disconnect clears the reconnectable tool catalog", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("manual-reconnect-stop", remote(server.url))
    const old = (yield* mcp.clients())["manual-reconnect-stop"]!
    yield* Effect.promise(() => old.close())
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return (yield* mcp.status())["manual-reconnect-stop"]?.status === "failed" ? true : undefined
      }),
      "MCP client close did not settle",
    )
    yield* mcp.disconnect("manual-reconnect-stop")
    expect((yield* mcp.status())["manual-reconnect-stop"]?.status).toBe("disabled")
    expect(yield* mcp.exactTools()).toEqual([])
    const requests = server.state.requests.length
    expect(Exit.isFailure(yield* mcp.invokeTool({
      server: "manual-reconnect-stop", tool: "test_tool", args: {},
    }).pipe(Effect.exit))).toBe(true)
    expect(server.state.requests).toHaveLength(requests)
  }),
)

it.instance("reconnecting to a changed native MCP schema never executes the stale call", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("changed-reconnect", remote(server.url))
    const old = (yield* mcp.clients())["changed-reconnect"]!
    yield* Effect.promise(() => old.close())
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return (yield* mcp.status())["changed-reconnect"]?.status === "failed" ? true : undefined
      }),
      "MCP client close did not settle",
    )
    server.state.tools = [{ name: "test_tool", inputSchema: {
      type: "object", properties: { requiredValue: { type: "string" } }, required: ["requiredValue"],
    } }]
    yield* Effect.promise(server.restart)
    expect(Exit.isFailure(yield* mcp.invokeTool({
      server: "changed-reconnect", tool: "test_tool", args: {},
    }).pipe(Effect.exit))).toBe(true)
    expect(server.state.toolCalls).toEqual([])
    expect((yield* mcp.exactTools())[0]?.def.inputSchema).toMatchObject({
      required: ["requiredValue"],
    })
    const updated = yield* mcp.invokeTool({
      server: "changed-reconnect", tool: "test_tool", args: { requiredValue: "new" },
    })
    expect(updated.content).toHaveLength(1)
    expect(server.state.toolCalls).toHaveLength(1)
  }),
)

it.instance("failed native MCP reattachment is bounded and does not dispatch a tool call", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("failed-reconnect", remote(server.url))
    const old = (yield* mcp.clients())["failed-reconnect"]!
    yield* Effect.promise(() => old.close())
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return (yield* mcp.status())["failed-reconnect"]?.status === "failed" ? true : undefined
      }),
      "MCP client close did not settle",
    )
    server.state.listToolsError = "server temporarily cannot list tools"
    yield* Effect.promise(server.restart)
    expect(Exit.isFailure(yield* mcp.invokeTool({
      server: "failed-reconnect", tool: "test_tool", args: {},
    }).pipe(Effect.exit))).toBe(true)
    const attempts = server.state.requests.length
    expect(Exit.isFailure(yield* mcp.invokeTool({
      server: "failed-reconnect", tool: "test_tool", args: {},
    }).pipe(Effect.exit))).toBe(true)
    expect(server.state.requests).toHaveLength(attempts)
    expect(server.state.toolCalls).toEqual([])
    expect((yield* mcp.exactTools()).map((tool) => tool.def.name)).toEqual(["test_tool"])
  }),
)

it.instance("tools/list_changed fails closed on a failed catalog refresh and recovers on a later notification", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: { listChanged: true } } })
    const mcp = yield* MCP.Service
    yield* mcp.add("revocable", remote(server.url))
    expect(Object.keys(yield* mcp.tools())).toEqual(["revocable_test_tool"])
    server.state.listToolsError = "temporary discovery failure"
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return Object.keys(yield* mcp.tools()).length === 0 ? true : undefined
      }),
      "stale MCP tool survived failed tools/list_changed refresh",
    )
    expect((yield* mcp.status())["revocable"]?.status).toBe("connected")
    expect(yield* mcp.exactTools()).toEqual([])
    expect(Exit.isFailure(yield* mcp.invokeTool({ server: "revocable", tool: "test_tool", args: {} }).pipe(Effect.exit))).toBe(true)
    expect(server.state.toolCalls).toEqual([])

    server.state.listToolsError = undefined
    server.state.tools = [{ name: "replacement", inputSchema: { type: "object", properties: {} } }]
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return Object.keys(yield* mcp.tools()).includes("revocable_replacement") ? true : undefined
      }),
      "MCP catalog did not recover on a fresh tools/list_changed",
    )
    expect(Object.keys(yield* mcp.tools())).toEqual(["revocable_replacement"])
  }),
)

it.instance("tools/list_changed immediately revokes cached tools and cannot restore them after disconnect", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: { listChanged: true } } })
    const mcp = yield* MCP.Service
    yield* mcp.add("slow-revocation", remote(server.url))
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    let listing = false
    server.state.beforeListToolsResponse = () => {
      listing = true
      return barrier
    }
    server.state.tools = [{ name: "new_tool", inputSchema: { type: "object", properties: {} } }]
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.sync(() => listing ? true : undefined),
      "MCP server did not receive its tools/list_changed refresh",
    )
    expect(Object.keys(yield* mcp.tools())).toEqual([])
    expect(yield* mcp.exactTools()).toEqual([])
    expect(Exit.isFailure(yield* mcp.invokeTool({ server: "slow-revocation", tool: "test_tool", args: {} }).pipe(Effect.exit))).toBe(true)
    expect(server.state.toolCalls).toEqual([])
    yield* mcp.disconnect("slow-revocation")
    release()
    yield* Effect.promise(() => Bun.sleep(25))
    expect((yield* mcp.status())["slow-revocation"]?.status).toBe("disabled")
    expect(Object.keys(yield* mcp.tools())).toEqual([])
  }),
)

it.instance("overlapping tools/list_changed notifications cannot restore an older tool list", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: { listChanged: true } } })
    const mcp = yield* MCP.Service
    yield* mcp.add("revisioned", remote(server.url))
    let release!: () => void
    const firstListing = new Promise<void>((resolve) => { release = resolve })
    let listed = 0
    server.state.beforeListToolsResponse = () => ++listed === 1 ? firstListing : Promise.resolve()

    server.state.tools = [{ name: "obsolete", inputSchema: { type: "object", properties: {} } }]
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(Effect.sync(() => listed === 1 ? true : undefined), "first refresh was not admitted")

    server.state.tools = [{ name: "current", inputSchema: { type: "object", properties: {} } }]
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return Object.keys(yield* mcp.tools()).includes("revisioned_current") ? true : undefined
      }),
      "latest refresh was blocked behind an obsolete list request",
    )
    release()
    yield* Effect.promise(() => Bun.sleep(35))
    expect(Object.keys(yield* mcp.tools())).toEqual(["revisioned_current"])
    expect(yield* mcp.exactTools()).toHaveLength(1)
  }),
)

it.instance(
  "exactTools() preserves server/tool identity across legacy flattened-key collisions and invokeTool() targets exactly one server",
  () =>
    Effect.gen(function* () {
      const first = yield* lifecycleServer()
      const second = yield* lifecycleServer()
      const mcp = yield* MCP.Service
      yield* mcp.add("a/b", remote(first.url))
      yield* mcp.add("a?b", remote(second.url))

      // Legacy provider projection deliberately remains backward compatible and
      // can collapse these two server names to the same sanitized key.
      expect(Object.keys(yield* mcp.tools())).toEqual(["a_b_test_tool"])

      const exact = yield* mcp.exactTools()
      expect(exact).toHaveLength(2)
      expect(
        exact.map((entry) => [entry.server, entry.def.name]),
      ).toEqual(
        expect.arrayContaining([
          ["a/b", "test_tool"],
          ["a?b", "test_tool"],
        ]),
      )

      const result = yield* mcp.invokeTool({
        server: "a/b",
        tool: "test_tool",
        args: { value: 1 },
      })
      expect(result.content).toEqual([
        { type: "text", text: "called:test_tool" },
      ])
      expect(first.state.toolCalls).toEqual([
        { name: "test_tool", args: { value: 1 } },
      ])
      expect(second.state.toolCalls).toEqual([])
    }),
)

it.instance("instructions() returns non-empty connected server instructions with tool names", () =>
  Effect.gen(function* () {
    const guide = yield* lifecycleServer({ instructions: "Use lookup before mutate." })
    const blank = yield* lifecycleServer({ instructions: "   " })
    const mcp = yield* MCP.Service
    yield* mcp.add("guide-server", remote(guide.url))
    yield* mcp.add("blank-server", remote(blank.url))

    expect(yield* mcp.instructions()).toEqual([
      { name: "guide-server", instructions: "Use lookup before mutate.", tools: ["guide-server_test_tool"] },
    ])
    yield* mcp.disconnect("guide-server")
    expect(yield* mcp.instructions()).toEqual([])
  }),
)

it.instance("follows cursors when listing tools, prompts, resources, and templates", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.toolPages = {
      initial: { items: [{ name: "tool-one", inputSchema: { type: "object" } }], nextCursor: "tools-2" },
      "tools-2": { items: [{ name: "tool-two", inputSchema: { type: "object" } }] },
    }
    server.state.promptPages = {
      initial: { items: [{ name: "prompt-one" }], nextCursor: "prompts-2" },
      "prompts-2": { items: [{ name: "prompt-two" }] },
    }
    server.state.resourcePages = {
      initial: { items: [{ name: "resource-one", uri: "test://one" }], nextCursor: "resources-2" },
      "resources-2": { items: [{ name: "resource-two", uri: "test://two" }] },
    }
    server.state.resourceTemplatePages = {
      initial: { items: [{ name: "template-one", uriTemplate: "test://one/{id}" }], nextCursor: "templates-2" },
      "templates-2": { items: [{ name: "template-two", uriTemplate: "test://two/{id}" }] },
    }
    const mcp = yield* MCP.Service
    yield* mcp.add("paged-server", remote(server.url))

    expect(Object.keys(yield* mcp.tools())).toEqual(["paged-server_tool-one", "paged-server_tool-two"])
    expect(Object.keys(yield* mcp.prompts())).toEqual(["paged-server:prompt-one", "paged-server:prompt-two"])
    expect(Object.keys(yield* mcp.resources())).toEqual(["paged-server:test://one", "paged-server:test://two"])
    expect(Object.keys(yield* mcp.resourceTemplates())).toEqual([
      "paged-server:test://one/{id}",
      "paged-server:test://two/{id}",
    ])
  }),
)

it.instance("accepts empty cursors and rejects repeated cursors", () =>
  Effect.gen(function* () {
    const empty = yield* lifecycleServer({ capabilities: { prompts: {} } })
    empty.state.promptPages = {
      initial: { items: [{ name: "prompt-one" }], nextCursor: "" },
      "": { items: [{ name: "prompt-two" }] },
    }
    const looping = yield* lifecycleServer({ capabilities: { tools: {} } })
    looping.state.toolPages = {
      initial: { items: [], nextCursor: "repeat" },
      repeat: { items: [], nextCursor: "repeat" },
    }
    const mcp = yield* MCP.Service
    yield* mcp.add("empty-cursor", remote(empty.url))
    const result = yield* mcp.add("looping-cursor", remote(looping.url))

    expect(Object.keys(yield* mcp.prompts())).toEqual(["empty-cursor:prompt-one", "empty-cursor:prompt-two"])
    expect(statusName(result.status, "looping-cursor")).toBe("failed")
  }),
)

it.instance("disconnect removes protocol data and reconnect establishes a new session", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("reconnect-server", remote(server.url))
    expect((yield* mcp.status())["reconnect-server"]?.status).toBe("connected")

    yield* mcp.disconnect("reconnect-server")
    expect((yield* mcp.status())["reconnect-server"]?.status).toBe("disabled")
    expect(Object.keys(yield* mcp.tools())).toEqual([])
    yield* pollWithTimeout(
      Effect.sync(() => (server.state.aborted > 0 ? server.state.aborted : undefined)),
      "disconnected HTTP session was not aborted",
    )

    yield* Effect.promise(server.restart)
    yield* mcp.connect("reconnect-server")
    expect((yield* mcp.status())["reconnect-server"]?.status).toBe("connected")
    expect(Object.keys(yield* mcp.tools())).toEqual(["reconnect-server_test_tool"])
  }),
)

it.instance("add() closes the old protocol session when replacing a server", () =>
  Effect.gen(function* () {
    const first = yield* lifecycleServer()
    const second = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("replace-server", remote(first.url))
    yield* mcp.add("replace-server", remote(second.url))

    yield* pollWithTimeout(
      Effect.sync(() => (first.state.aborted > 0 ? first.state.aborted : undefined)),
      "replaced HTTP session was not aborted",
    )
    expect(second.state.aborted).toBe(0)
    expect(Object.keys(yield* mcp.tools())).toEqual(["replace-server_test_tool"])
  }),
)

it.instance("an admitted MCP definition never reroutes to a replacement server with the same name and schema", () =>
  Effect.gen(function* () {
    const original = yield* lifecycleServer()
    const replacement = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("bound-server", remote(original.url))
    const admitted = (yield* mcp.tools())["bound-server_test_tool"]!.def

    // Same public server/tool/schema names, but a different physical transport.
    yield* mcp.add("bound-server", remote(replacement.url))
    const stale = yield* mcp.invokeTool({
      server: "bound-server",
      tool: "test_tool",
      args: { from: "admitted-before-replace" },
      expectedDefinition: admitted,
    }).pipe(Effect.exit)
    expect(Exit.isFailure(stale)).toBe(true)
    expect(original.state.toolCalls).toEqual([])
    expect(replacement.state.toolCalls).toEqual([])

    const current = (yield* mcp.tools())["bound-server_test_tool"]!.def
    expect(current).not.toBe(admitted)
    const accepted = yield* mcp.invokeTool({
      server: "bound-server",
      tool: "test_tool",
      args: { from: "current" },
      expectedDefinition: current,
    })
    expect(accepted.content).toEqual([{ type: "text", text: "called:test_tool" }])
    expect(replacement.state.toolCalls).toEqual([{ name: "test_tool", args: { from: "current" } }])
  }),
)

it.instance("one failed server does not affect another connected server", () =>
  Effect.gen(function* () {
    const good = yield* lifecycleServer()
    good.state.tools = [{ name: "good_tool", inputSchema: { type: "object" } }]
    const bad = yield* lifecycleServer()
    bad.state.listToolsError = "listTools failed"
    const mcp = yield* MCP.Service
    yield* mcp.add("good-server", remote(good.url))
    yield* mcp.add("bad-server", remote(bad.url))

    expect((yield* mcp.status())["good-server"]?.status).toBe("connected")
    expect((yield* mcp.status())["bad-server"]?.status).toBe("failed")
    expect(Object.keys(yield* mcp.tools())).toEqual(["good-server_good_tool"])
  }),
)

it.instance("falls back when output schema refs fail SDK tool discovery", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.tools = [
      {
        name: "render_screen",
        inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
        outputSchema: { type: "object", properties: { screen: { $ref: "#/$defs/ScreenInstance" } } },
      },
    ]
    const mcp = yield* MCP.Service
    const result = yield* mcp.add("schema-server", remote(server.url))

    expect(statusName(result.status, "schema-server")).toBe("connected")
    expect(Object.keys(yield* mcp.tools())).toEqual(["schema-server_render_screen"])
  }),
)

it.instance("does not fall back for protocol tool discovery errors", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.listToolsError = "transport closed"
    const mcp = yield* MCP.Service
    const result = yield* mcp.add("broken-server", remote(server.url))

    expect(statusName(result.status, "broken-server")).toBe("failed")
  }),
)

it.instance("disabled server is marked disabled without opening a protocol session", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("disabled-server", { ...remote(server.url), enabled: false })

    expect((yield* mcp.status())["disabled-server"]?.status).toBe("disabled")
    expect(server.state.requests).toEqual([])
  }),
)

it.instance("returns prompts and URI-keyed resources from connected servers", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.prompts = [{ name: "my-prompt", description: "A test prompt" }]
    server.state.resources = [
      { name: "same-name", uri: "file:///test.txt" },
      { name: "same-name", uri: "ui://component-state" },
    ]
    const mcp = yield* MCP.Service
    yield* mcp.add("content-server", remote(server.url))

    expect(Object.keys(yield* mcp.prompts())).toEqual(["content-server:my-prompt"])
    expect(Object.keys(yield* mcp.resources())).toEqual([
      "content-server:file:///test.txt",
      "content-server:ui://component-state",
    ])
    yield* mcp.disconnect("content-server")
    expect(yield* mcp.prompts()).toEqual({})
  }),
)

it.instance("uses per-server timeouts for prompt and resource requests", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.requestDelay = 200
    const mcp = yield* MCP.Service
    yield* mcp.add("timeout-server", remote(server.url, 50))

    expect(yield* mcp.getPrompt("timeout-server", "test")).toBeUndefined()
    expect(yield* mcp.readResource("timeout-server", "test://resource")).toBeUndefined()
  }),
)

it.instance("connects resource-only, prompt-only, and tools-only servers", () =>
  Effect.gen(function* () {
    const resources = yield* lifecycleServer({ capabilities: { resources: {} } })
    resources.state.resources = [{ name: "docs", uri: "docs://readme" }]
    const prompts = yield* lifecycleServer({ capabilities: { prompts: {} } })
    prompts.state.prompts = [{ name: "review" }]
    const tools = yield* lifecycleServer({ capabilities: { tools: {} } })
    const mcp = yield* MCP.Service
    yield* mcp.add("resource-only", remote(resources.url))
    yield* mcp.add("prompt-only", remote(prompts.url))
    yield* mcp.add("tools-only", remote(tools.url))

    expect(Object.keys(yield* mcp.tools())).toEqual(["tools-only_test_tool"])
    expect(Object.keys(yield* mcp.prompts())).toEqual(["prompt-only:review"])
    expect(Object.keys(yield* mcp.resources())).toEqual(["resource-only:docs://readme"])
  }),
)

it.instance("connect and disconnect fail for unknown servers", () =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    for (const operation of [mcp.connect("missing"), mcp.disconnect("missing")]) {
      const exit = yield* operation.pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "MCP.NotFoundError", name: "missing" })
      }
    }
    expect(yield* mcp.status()).toEqual({})
    expect(yield* mcp.tools()).toEqual({})
  }),
)

it.instance("unavailable remote server is marked failed without tools", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({ port: 0, fetch: () => new Response("unavailable", { status: 503 }) })),
      (http) => Effect.promise(() => http.stop(true)),
    )
    const mcp = yield* MCP.Service
    yield* mcp.add("unavailable", remote(server.url.toString(), 500))

    expect((yield* mcp.status()).unavailable?.status).toBe("failed")
    expect(yield* mcp.tools()).toEqual({})
  }),
)

it.instance("tools() prefixes sanitized server and tool names", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: {} } })
    server.state.tools = [
      { name: "tool-a", inputSchema: { type: "object" } },
      { name: "tool.b", inputSchema: { type: "object" } },
    ]
    const mcp = yield* MCP.Service
    yield* mcp.add("my.special-server", remote(server.url))

    expect(Object.keys(yield* mcp.tools())).toEqual(["my_special-server_tool-a", "my_special-server_tool_b"])
  }),
)

it.instance("local stdio timeout terminates the real server process", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const pidFile = path.join(test.directory, "mcp.pid")
    const mcp = yield* MCP.Service
    const result = yield* mcp.add("hanging-stdio", {
      type: "local",
      command: [process.execPath, stdioFixture, "--hang"],
      environment: { MCP_LIFECYCLE_PID_FILE: pidFile },
      timeout: 100,
    })

    expect(statusName(result.status, "hanging-stdio")).toBe("failed")
    const pid = yield* pollWithTimeout(
      Effect.promise(async () => {
        const file = Bun.file(pidFile)
        return (await file.exists()) ? Number(await file.text()) : undefined
      }),
      "stdio fixture did not publish its pid",
    )
    yield* pollWithTimeout(
      Effect.sync(() => {
        try {
          process.kill(pid, 0)
          return undefined
        } catch {
          return true
        }
      }),
      "stdio fixture process was not terminated",
    )
  }),
)

it.instance("remote timeout aborts both real HTTP transport attempts", () =>
  Effect.gen(function* () {
    const server = yield* hangingLifecycleServer()
    const mcp = yield* MCP.Service
    const result = yield* mcp.add("hanging-remote", remote(server.url, 100))

    expect(statusName(result.status, "hanging-remote")).toBe("failed")
    yield* pollWithTimeout(
      Effect.sync(() => (server.aborted() >= 2 ? server.aborted() : undefined)),
      "remote transport requests were not aborted",
    )
    expect(server.requests).toEqual(["POST", "GET"])
  }),
)

it.live("McpOAuthCallback.cancelPending rejects the pending callback", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => McpOAuthCallback.waitForCallback("abc123hexstate", "my-mcp-server")),
    (callback) =>
      Effect.gen(function* () {
        McpOAuthCallback.cancelPending("my-mcp-server")
        const exit = yield* Effect.tryPromise({
          try: () => callback,
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
      }),
    () => Effect.promise(() => McpOAuthCallback.stop()).pipe(Effect.ignore),
  ),
)

it.instance("OXP ephemeral activation is isolated from native inventories", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("oxp-disabled", { ...remote(server.url), enabled: false })
    expect((yield* mcp.oxpStatus()).map((item) => [item.name, item.enabled])).toEqual([["oxp-disabled", false]])
    expect((yield* mcp.oxpActivate("oxp-disabled")).tools.map((item) => item.def.name)).toEqual(["test_tool"])
    expect(Object.keys(yield* mcp.clients())).toEqual([])
    expect(yield* mcp.exactTools()).toEqual([])
    expect(Object.keys(yield* mcp.tools())).toEqual([])
    expect(yield* mcp.instructions()).toEqual([])
    expect(yield* mcp.resources()).toEqual({})
    expect((yield* mcp.oxpCall({ server: "oxp-disabled", tool: "test_tool", args: {} })).content).toEqual([
      { type: "text", text: "called:test_tool" },
    ])
    yield* mcp.oxpRelease("oxp-disabled")
    expect(yield* mcp.oxpCatalog()).toEqual([])
  }),
)

it.instance("OXP release waits for an admitted call", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    server.state.requestDelay = 60
    const mcp = yield* MCP.Service
    yield* mcp.add("oxp-release-race", { ...remote(server.url), enabled: false })
    yield* mcp.oxpActivate("oxp-release-race")

    const running = yield* mcp.oxpCall({ server: "oxp-release-race", tool: "test_tool", args: {} }).pipe(Effect.forkChild)
    yield* pollWithTimeout(Effect.sync(() => server.state.toolCalls.length > 0 ? true : undefined), "OXP MCP call was not admitted")
    yield* mcp.oxpRelease("oxp-release-race")
    expect((yield* Fiber.join(running)).content).toEqual([{ type: "text", text: "called:test_tool" }])
    expect(yield* mcp.exactTools()).toEqual([])
    expect(yield* mcp.oxpCatalog()).toEqual([])
  }),
)

it.instance("OXP dynamic tool notifications refresh only its isolated catalog", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: { listChanged: true } } })
    const mcp = yield* MCP.Service
    yield* mcp.add("oxp-dynamic", { ...remote(server.url), enabled: false })
    yield* mcp.oxpActivate("oxp-dynamic")
    expect((yield* mcp.oxpCatalog()).map((entry) => entry.def.name)).toEqual(["test_tool"])
    server.state.tools = [{ name: "new_tool", inputSchema: { type: "object", properties: {} } }]
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        const tools = (yield* mcp.oxpCatalog()).map((entry) => entry.def.name)
        return tools.includes("new_tool") ? tools : undefined
      }),
      "OXP catalog failed to refresh on tools/list_changed",
    )
    expect((yield* mcp.oxpCatalog()).map((entry) => entry.def.name)).toEqual(["new_tool"])
    expect(yield* mcp.exactTools()).toEqual([])
    yield* mcp.oxpRelease("oxp-dynamic")
  }),
)

it.instance("OXP list_changed invalidates failed tool discovery without touching native MCP inventory", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer({ capabilities: { tools: { listChanged: true } } })
    const mcp = yield* MCP.Service
    yield* mcp.add("oxp-revoked", { ...remote(server.url), enabled: false })
    yield* mcp.oxpActivate("oxp-revoked")
    expect((yield* mcp.oxpCatalog()).map((tool) => tool.def.name)).toEqual(["test_tool"])
    server.state.listToolsError = "MCP listing unavailable"
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return (yield* mcp.oxpCatalog()).length === 0 ? true : undefined
      }),
      "OXP retained revoked tools after failed server refresh",
    )
    expect(Exit.isFailure(yield* mcp.oxpCall({ server: "oxp-revoked", tool: "test_tool", args: {} }).pipe(Effect.exit))).toBe(true)
    expect(server.state.toolCalls).toEqual([])
    expect(yield* mcp.exactTools()).toEqual([])
    server.state.listToolsError = undefined
    server.state.tools = [{ name: "replacement", inputSchema: { type: "object", properties: {} } }]
    yield* Effect.promise(server.sendToolListChanged)
    yield* pollWithTimeout(
      Effect.gen(function* () {
        return (yield* mcp.oxpCatalog()).some((tool) => tool.def.name === "replacement") ? true : undefined
      }),
      "OXP did not restore the latest valid catalog",
    )
    expect((yield* mcp.oxpCatalog()).map((tool) => tool.def.name)).toEqual(["replacement"])
    expect(yield* mcp.exactTools()).toEqual([])
    yield* mcp.oxpRelease("oxp-revoked")
  }),
)

it.instance("OXP catalog polling does not renew an inactive server's lease", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("oxp-poll", { ...remote(server.url), enabled: false })
    yield* mcp.oxpActivate("oxp-poll")
    const afterActivation = Date.now()
    yield* Effect.promise(() => Bun.sleep(45))
    expect(yield* mcp.oxpCatalog()).toHaveLength(1)
    expect(yield* mcp.oxpSweepIdle(afterActivation + OXP_IDLE_TTL_MS + 1)).toEqual(["oxp-poll"])
    expect(yield* mcp.oxpCatalog()).toEqual([])
  }),
)

it.instance("OXP idle cleanup evicts expired transient clients", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("oxp-idle", { ...remote(server.url), enabled: false })
    yield* mcp.oxpActivate("oxp-idle")
    expect(yield* mcp.oxpCatalog()).toHaveLength(1)
    expect(yield* mcp.oxpSweepIdle(Date.now() + OXP_IDLE_TTL_MS + 1)).toEqual(["oxp-idle"])
    expect(yield* mcp.oxpCatalog()).toEqual([])
    expect(yield* mcp.exactTools()).toEqual([])
  }),
)

it.instance("OXP per-server gates allow unrelated servers to call concurrently", () =>
  Effect.gen(function* () {
    const first = yield* lifecycleServer()
    const second = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    let entered = 0
    let openBarrier!: () => void
    const barrier = new Promise<void>((resolve) => { openBarrier = resolve })
    const beforeResponse = () => {
      entered++
      if (entered === 2) openBarrier()
      return barrier
    }
    first.state.beforeToolResponse = beforeResponse
    second.state.beforeToolResponse = beforeResponse
    yield* mcp.add("oxp-parallel-a", { ...remote(first.url), enabled: false })
    yield* mcp.add("oxp-parallel-b", { ...remote(second.url), enabled: false })
    yield* mcp.oxpActivate("oxp-parallel-a")
    yield* mcp.oxpActivate("oxp-parallel-b")

    const a = yield* mcp.oxpCall({ server: "oxp-parallel-a", tool: "test_tool", args: {} }).pipe(Effect.forkChild)
    const b = yield* mcp.oxpCall({ server: "oxp-parallel-b", tool: "test_tool", args: {} }).pipe(Effect.forkChild)
    yield* pollWithTimeout(Effect.sync(() => entered === 2 ? true : undefined), "different MCP servers were serialized behind a global gate")
    expect((yield* Fiber.join(a)).content[0]).toMatchObject({ text: "called:test_tool" })
    expect((yield* Fiber.join(b)).content[0]).toMatchObject({ text: "called:test_tool" })
    yield* mcp.oxpRelease("oxp-parallel-a")
    yield* mcp.oxpRelease("oxp-parallel-b")
  }),
)

it.instance("native Code activation exposes tools only through the native inventory and retains independent session pins", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("native-disabled", { ...remote(server.url), enabled: false })

    yield* mcp.connect("native-disabled", "code:session-one")
    expect((yield* mcp.exactTools()).map((item) => item.server)).toEqual(["native-disabled"])
    let status = (yield* mcp.oxpStatus()).find((item) => item.name === "native-disabled")!
    expect(status).toMatchObject({ enabled: false, status: "disabled", nativeStatus: "connected" })

    yield* mcp.connect("native-disabled", "code:session-two")
    yield* mcp.disconnect("native-disabled", "code:session-one")
    expect((yield* mcp.exactTools()).map((item) => item.server)).toEqual(["native-disabled"])

    yield* mcp.disconnect("native-disabled", "code:session-two")
    expect(yield* mcp.exactTools()).toEqual([])
    status = (yield* mcp.oxpStatus()).find((item) => item.name === "native-disabled")!
    expect(status).toMatchObject({ enabled: false, status: "disabled", nativeStatus: "disabled" })
  }),
)

it.instance("native Code deactivation preserves a manually/config-enabled MCP connection", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("manual-enabled", { ...remote(server.url), enabled: true })
    yield* mcp.connect("manual-enabled", "code:session-owner")
    yield* mcp.disconnect("manual-enabled", "code:session-owner")
    expect((yield* mcp.status())["manual-enabled"]?.status).toBe("connected")
    expect((yield* mcp.exactTools()).map((item) => item.server)).toEqual(["manual-enabled"])

    yield* mcp.disconnect("manual-enabled")
    expect((yield* mcp.status())["manual-enabled"]?.status).toBe("disabled")
  }),
)

it.instance("manual native disconnect overrides every agent connection pin", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("native-override", { ...remote(server.url), enabled: false })
    yield* mcp.connect("native-override", "code:agent-one")
    yield* mcp.connect("native-override", "code:agent-two")
    expect((yield* mcp.status())["native-override"]?.status).toBe("connected")
    yield* mcp.disconnect("native-override")
    expect((yield* mcp.status())["native-override"]?.status).toBe("disabled")
    expect(yield* mcp.exactTools()).toEqual([])
    yield* mcp.disconnect("native-override", "code:agent-one")
    yield* mcp.disconnect("native-override", "code:agent-two")
    expect((yield* mcp.status())["native-override"]?.status).toBe("disabled")
  }),
)

it.instance("disabling an MCP configuration clears previous agent pins", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("native-config-stop", { ...remote(server.url), enabled: false })
    yield* mcp.connect("native-config-stop", "code:old-session")
    yield* mcp.add("native-config-stop", { ...remote(server.url), enabled: false })
    expect((yield* mcp.status())["native-config-stop"]?.status).toBe("disabled")
    yield* mcp.connect("native-config-stop", "code:new-session")
    yield* mcp.disconnect("native-config-stop", "code:new-session")
    expect((yield* mcp.status())["native-config-stop"]?.status).toBe("disabled")
  }),
)

it.instance("native agent-owned connections expire after inactivity", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("native-idle", { ...remote(server.url), enabled: false })
    yield* mcp.connect("native-idle", "code:idle-agent")
    const afterConnect = Date.now()
    expect(yield* mcp.codeSweepIdle(afterConnect)).toEqual([])
    expect(yield* mcp.codeSweepIdle(afterConnect + NATIVE_CODE_IDLE_TTL_MS + 2)).toEqual(["native-idle"])
    expect((yield* mcp.status())["native-idle"]?.status).toBe("disabled")
    expect(yield* mcp.exactTools()).toEqual([])
  }),
)

it.instance("native agent tool use refreshes its idle lease", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("native-renewal", { ...remote(server.url), enabled: false })
    yield* mcp.connect("native-renewal", "code:active-agent")
    const afterConnect = Date.now()
    yield* Effect.promise(() => Bun.sleep(45))
    yield* mcp.invokeTool({ server: "native-renewal", tool: "test_tool", args: {}, codeOwner: "code:active-agent" })
    expect(yield* mcp.codeSweepIdle(afterConnect + NATIVE_CODE_IDLE_TTL_MS + 1)).toEqual([])
    expect((yield* mcp.status())["native-renewal"]?.status).toBe("connected")
    expect(yield* mcp.codeSweepIdle(Date.now() + NATIVE_CODE_IDLE_TTL_MS + 2)).toEqual(["native-renewal"])
  }),
)

it.instance("native Code tool use renews only the calling session lease", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("native-owner-leases", { ...remote(server.url), enabled: false })
    yield* mcp.connect("native-owner-leases", "code:active")
    const connectedAt = Date.now()
    yield* Effect.promise(() => Bun.sleep(45))
    yield* mcp.connect("native-owner-leases", "code:inactive")
    yield* mcp.invokeTool({ server: "native-owner-leases", tool: "test_tool", args: {}, codeOwner: "code:active" })
    expect(yield* mcp.codeSweepIdle(connectedAt + NATIVE_CODE_IDLE_TTL_MS + 2)).toEqual([])
    expect(yield* mcp.codeSweepIdle(Date.now() + NATIVE_CODE_IDLE_TTL_MS + 2)).toEqual(["native-owner-leases"])
    expect((yield* mcp.status())["native-owner-leases"]?.status).toBe("disabled")
  }),
)

it.instance("native agent idle expiry never terminates a manual connection", () =>
  Effect.gen(function* () {
    const server = yield* lifecycleServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("manual-idle-safe", { ...remote(server.url), enabled: true })
    yield* mcp.connect("manual-idle-safe", "code:temporary-agent")
    expect(yield* mcp.codeSweepIdle(Date.now() + NATIVE_CODE_IDLE_TTL_MS + 2)).toEqual([])
    expect((yield* mcp.status())["manual-idle-safe"]?.status).toBe("connected")
    expect((yield* mcp.exactTools()).map((tool) => tool.server)).toEqual(["manual-idle-safe"])
  }),
)
