import { afterEach, describe, expect, test } from "bun:test"
import path from "path"
import fs from "fs/promises"
import { fileURLToPath, pathToFileURL } from "url"
import { Cause, Effect, Exit, Layer, Result, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ToolRegistry, toolMayMutateWorkspace } from "@/tool/registry"
import { ToolExposure } from "@/tool/exposure"
import { Tool } from "@/tool/tool"
import * as CodeService from "@/code/service"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestConfig } from "../fixture/config"
import { Config } from "@/config/config"
import { Plugin } from "@/plugin"
import { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { InstanceState } from "@/effect/instance-state"

import { ToolJsonSchema } from "@/tool/json-schema"
import { MessageID, SessionID } from "@/session/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { MCP } from "@/mcp"
import { McpCatalog } from "@/mcp/catalog"
import * as McpResourceTools from "@/mcp/resource-capabilities"
import * as Capability from "@/tool/capability"
import type { Tool as MCPToolDef } from "@modelcontextprotocol/sdk/types.js"
import { OxpToolCoverage } from "@/oxp/tool-coverage"
import { ExternalToolCoverage } from "@/exchange/tool-coverage"
import { EXECUTABLE_CAPABILITY_IDS } from "@/ofxp/capability"
import { Snapshot } from "@/snapshot"
import { ToolInterrupt } from "@/tool/interrupt"

const configLayer = TestConfig.layer({
  directories: () => InstanceState.directory.pipe(Effect.map((dir) => [path.join(dir, ".opencode")])),
})

// Fake Plugin.Service that returns a single plugin whose `tool` map contains
// one definition with `args: undefined`. Used to exercise the plugin entry
// point of `fromPlugin` for the #27451 / #27630 regression.
const brokenPluginLayer = Layer.succeed(
  Plugin.Service,
  Plugin.Service.of({
    init: () => Effect.void,
    trigger: ((_name: unknown, _input: unknown, output: unknown) =>
      Effect.succeed(output)) as Plugin.Interface["trigger"],
    transformChatMessages: (messages) => Effect.succeed(messages),
    list: () =>
      Effect.succeed([
        {
          tool: {
            broken_plugin_tool: {
              description: "plugin tool with missing args",
              args: undefined as unknown as Record<string, never>,
              execute: async () => "ok",
            },
          },
        },
      ]),
  }),
)

const root = LayerNode.group([
  ToolRegistry.node,
  Agent.node,
  Permission.node,
  Plugin.node,
  Snapshot.node,
  ToolInterrupt.node,
])
const replacements = [
  [Config.node, configLayer],
  [RuntimeFlags.node, RuntimeFlags.layer()],
] as const

const it = testEffect(LayerNode.compile(root, replacements))
const withoutCodeMode = testEffect(
  LayerNode.compile(root, [
    [Config.node, configLayer],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalCodeMode: false })],
  ]),
)
const withCodeMode = testEffect(
  LayerNode.compile(root, [
    [Config.node, configLayer],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalCodeMode: true })],
    [
      MCP.node,
      Layer.mock(MCP.Service, {
        tools: () =>
          Effect.succeed({
            weather_current: {
              def: {
                name: "current",
                description: "current weather",
                inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
              } as MCPToolDef,
              client: {} as MCP.McpTool["client"],
            },
          }),
        clients: () => Effect.succeed({ weather: {} as any }),
      }),
    ],
  ]),
)
const withEmptyCodeMode = testEffect(
  LayerNode.compile(root, [
    [Config.node, configLayer],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalCodeMode: true })],
    [
      MCP.node,
      Layer.mock(MCP.Service, {
        tools: () => Effect.succeed({}),
        clients: () => Effect.succeed({}),
      }),
    ],
  ]),
)

const withExactMcpCapabilities = testEffect(
  LayerNode.compile(root, [
    [Config.node, configLayer],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalCodeMode: false })],
    [
      MCP.node,
      Layer.mock(MCP.Service, {
        tools: () => Effect.succeed({}),
        clients: () =>
          Effect.succeed({
            resource: {
              getServerCapabilities: () => ({ resources: {} }),
            } as any,
          }),
        resources: () =>
          Effect.succeed({
            one: { name: "one", uri: "res://one", client: "resource" },
          } as any),
        resourceTemplates: () => Effect.succeed({}),
        readResource: (_server, uri) =>
          Effect.succeed({ contents: [{ uri, mimeType: "text/plain", text: "resource text" }] } as any),
        exactTools: () =>
          Effect.succeed([
            {
              server: "corp.github",
              def: {
                name: "issue.search/%",
                description: "search issues",
                inputSchema: {
                  type: "object",
                  properties: { query: { type: "string" } },
                  required: ["query"],
                },
                outputSchema: {
                  type: "object",
                  properties: { count: { type: "number" } },
                },
              } as MCPToolDef,
            },
            {
              server: "a_b",
              def: {
                name: "c",
                description: "collision left",
                inputSchema: { type: "object", properties: {} },
              } as MCPToolDef,
            },
            {
              server: "a",
              def: {
                name: "b_c",
                description: "collision right",
                inputSchema: { type: "object", properties: {} },
              } as MCPToolDef,
            },
          ]),
        invokeTool: ({ server, tool, args }) =>
          Effect.succeed({
            content: [{ type: "text", text: "called " + server + "/" + tool }],
            structuredContent: { count: 1, args },
          } as any),
      }),
    ],
  ]),
)
const mutableMcpCatalog: {
  current: Array<{ server: string; def: MCPToolDef }>
} = { current: [] }
const withMutableMcpCapabilities = testEffect(
  LayerNode.compile(root, [
    [Config.node, configLayer],
    [RuntimeFlags.node, RuntimeFlags.layer()],
    [
      MCP.node,
      Layer.mock(MCP.Service, {
        tools: () => Effect.succeed({}),
        clients: () => Effect.succeed({}),
        exactTools: () => Effect.succeed(mutableMcpCatalog.current),
      }),
    ],
  ]),
)
let nativeManageStatus: Record<string, MCP.Status> = { sidetap: { status: "disabled" } }
let nativeManageCalls: Array<{ action: "connect" | "disconnect"; server: string; owner?: string }> = []
const withNativeMcpManage = testEffect(
  LayerNode.compile(root, [
    [Config.node, configLayer],
    [RuntimeFlags.node, RuntimeFlags.layer()],
    [
      MCP.node,
      Layer.mock(MCP.Service, {
        status: () => Effect.succeed({ ...nativeManageStatus }),
        clients: () => Effect.succeed((nativeManageStatus.sidetap?.status === "connected" ? { sidetap: { getServerCapabilities: () => ({ tools: {} }) } } : {}) as any),
        exactTools: () => Effect.succeed(nativeManageStatus.sidetap?.status === "connected" ? [{
          server: "sidetap",
          def: { name: "lookup", description: "Read sidetap records", inputSchema: { type: "object", properties: {} } } as MCPToolDef,
        }] : []),
        connect: (server, owner) => Effect.sync(() => {
          nativeManageCalls.push({ action: "connect", server, ...(owner ? { owner } : {}) })
          nativeManageStatus = { ...nativeManageStatus, [server]: { status: "connected" } }
        }),
        disconnect: (server, owner) => Effect.sync(() => {
          nativeManageCalls.push({ action: "disconnect", server, ...(owner ? { owner } : {}) })
          nativeManageStatus = { ...nativeManageStatus, [server]: { status: "disabled" } }
        }),
      }),
    ],
  ]),
)
const withBrokenPlugin = testEffect(LayerNode.compile(root, [...replacements, [Plugin.node, brokenPluginLayer]]))
const withAcp = testEffect(
  LayerNode.compile(root, [
    [Config.node, configLayer],
    [RuntimeFlags.node, RuntimeFlags.layer({ client: "acp" })],
  ]),
)

afterEach(async () => {
  await disposeAllInstances()
})

describe("tool.registry", () => {
  it.instance("keeps every registered builtin explicitly dispositioned onto OXP", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      const missing = ids.filter((id) => !OxpToolCoverage.BY_NATIVE.has(id))
      expect(missing).toEqual([])
      for (const optional of ["lsp", "plan_exit"]) {
        expect(OxpToolCoverage.BY_NATIVE.has(optional)).toBe(true)
      }
    }),
  )

  it.instance("keeps every registered builtin explicitly dispositioned onto OFXP", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      const missing = ids.filter((id) => !ExternalToolCoverage.BY_NATIVE.get(id)?.ofxp)
      expect(missing).toEqual([])
      for (const optional of ["lsp", "plan_exit"]) {
        expect(ExternalToolCoverage.BY_NATIVE.get(optional)?.ofxp).toBeDefined()
      }
    }),
  )

  it.instance("distinguishes OFXP semantic mappings from actually executable capability coverage", () =>
    Effect.sync(() => {
      const report = ExternalToolCoverage.ofxpExecutionReport(EXECUTABLE_CAPABILITY_IDS)
      expect(report.unmappedExecutable).toEqual([])
      expect(report.executableSurfaces).toEqual(["archive", "browser", "code", "edit", "find", "git", "json", "lsp", "memory", "patch", "process", "project", "read", "refactor", "skill", "sqlite", "symbols", "sympy", "test", "typecheck", "web", "write"])
      expect(report.pendingSurfaces).not.toContain("code")
      expect(report.pendingSurfaces).not.toContain("archive")
      expect(report.pendingSurfaces).not.toContain("json")
      expect(report.pendingSurfaces).not.toContain("sqlite")
      expect(report.pendingSurfaces).not.toContain("memory")
      expect(report.pendingSurfaces).not.toContain("git")
      expect(report.pendingSurfaces).not.toContain("process")
      expect(report.pendingSurfaces).not.toContain("browser")
      expect(report.pendingSurfaces).not.toContain("edit")
      expect(report.pendingSurfaces).not.toContain("patch")
      expect(report.pendingSurfaces).not.toContain("sympy")
      expect(report.pendingSurfaces).not.toContain("typecheck")
      expect(report.pendingSurfaces).not.toContain("test")
      expect(report.nativePending).not.toContain("credential")
    }),
  )

  it.instance("maps native Code to real OXP/OFXP Code surfaces rather than generic broker substitution", () =>
    Effect.sync(() => {
      const code = ExternalToolCoverage.BY_NATIVE.get("code")
      expect(code).toBeDefined()
      expect(code?.oxp).toBe("code")
      expect(code?.ofxp).toMatchObject({
        surface: "code",
        mode: "capability",
        plane: "augmentation",
        authorities: ["code"],
      })
      expect(code?.oxp).not.toBe("capability")
      expect(code?.ofxp.surface).not.toBe("capability")
    }),
  )

  it.instance("does not expose task_status", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()

      expect(ids).not.toContain("task_status")
    }),
  )

  it.instance("exposes checkpoint", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()

      expect(ids).toContain("checkpoint")
    }),
  )

  it.instance("exposes narrow Swarm creation/worker facades eagerly and leaves coordinator breadth lazy", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const agent = yield* agents.defaultInfo()

      expect(ids).toContain("swarm_create")
      expect(ids).toContain("swarm_member")
      expect(ids).toContain("swarm")

      const providerTools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test/model"),
        agent,
      })
      const exposed = providerTools.map((tool) => tool.id)
      // Common creation and worker completion are direct intents; broad
      // coordinator/admin/recovery breadth stays behind the stable lazy broker.
      expect(exposed).toContain("swarm_create")
      expect(exposed).toContain("swarm_member")
      expect(exposed).not.toContain("swarm")

      const create = providerTools.find((tool) => tool.id === "swarm_create")!
      const createSchema = ToolJsonSchema.fromTool(create) as Record<string, any>
      const createProperties = Object.keys(createSchema.properties ?? {})
      expect(createProperties).toContain("name")
      for (const brokerOrOpaque of [
        "action",
        "swarmId",
        "contract",
        "memberId",
        "taskId",
        "runId",
        "leaseToken",
        "coordinatorSessionID",
        "coordinatorCapabilities",
        "projectID",
        "workspaceID",
        "directory",
      ]) {
        expect(createProperties).not.toContain(brokerOrOpaque)
      }
      const createBytes = JSON.stringify(createSchema).length
      expect(createBytes).toBeLessThan(5_000)

      const allTools = yield* registry.all()
      const lazySwarm = allTools.find((tool) => tool.id === "swarm")!
      const lazySchema = ToolJsonSchema.fromTool(lazySwarm) as Record<string, any>

      // Tasks/dependencies stay one shared schema. Creation members are
      // intentionally flatter than the compatibility admin/OXP shape because
      // live agents repeatedly misplaced desiredProfile/workspacePolicy wrappers.
      expect(createSchema.properties?.tasks?.items).toEqual(lazySchema.properties?.tasks?.items)
      const directMember = createSchema.properties?.members?.items as Record<string, any>
      const directMemberProperties = Object.keys(directMember?.properties ?? {})
      for (const field of ["name", "role", "providerID", "modelID", "modelRequirements", "permissionBoundary", "workspace"]) {
        expect(directMemberProperties).toContain(field)
      }
      expect(directMemberProperties).not.toContain("desiredProfile")
      expect(directMemberProperties).not.toContain("workspacePolicy")
      expect(directMember.required ?? []).not.toContain("workspace")
      expect(directMember).not.toEqual(lazySchema.properties?.members?.items)

      const facade = providerTools.find((tool) => tool.id === "swarm_member")!
      const facadeSchema = ToolJsonSchema.fromSchema(facade.parameters as never) as Record<string, any>
      expect(createBytes + JSON.stringify(facadeSchema).length).toBeLessThan(7_000)
      const properties = Object.keys(facadeSchema.properties ?? {})
      for (const opaque of ["swarmId", "memberId", "taskId", "runId", "leaseToken"]) {
        expect(properties).not.toContain(opaque)
      }
    }),
  )

  it.instance("a broad swarm deny also denies the direct creation alias without changing manifest visibility", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test/model"),
        agent: yield* agents.defaultInfo(),
        permission: Permission.fromConfig({
          swarm: "deny",
          swarm_create: "allow",
        }),
      })
      const create = tools.find((tool) => tool.id === "swarm_create")
      expect(create).toBeDefined()

      const denied = yield* Effect.exit(
        create!.execute(
          { name: "must remain denied" },
          {
            sessionID: SessionID.descending(),
            messageID: MessageID.ascending(),
            callID: "call_swarm_create_alias_deny",
            agent: "build",
            abort: new AbortController().signal,
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        ),
      )
      expect(Exit.isFailure(denied)).toBe(true)
      if (Exit.isFailure(denied)) expect(Cause.pretty(denied.cause)).toContain("swarm")
    }),
  )

  it.instance("exposes scheduled_task directly to providers for conversational creation", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      expect(ids).toContain("scheduled_task")
      expect(tools.map((tool) => tool.id)).toContain("scheduled_task")
    }),
  )

  it.instance("keeps scheduled_task manifest-stable while enforcing explicit permission denial at execution", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
        permission: Permission.fromConfig({ scheduled_task: "deny" }),
      })
      const scheduled = tools.find((tool) => tool.id === "scheduled_task")
      if (!scheduled) throw new Error("scheduled_task missing from provider-visible manifest")

      const ctx = {
        sessionID: SessionID.descending(),
        messageID: MessageID.ascending(),
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } satisfies Tool.Context

      const denied = yield* Effect.exit(scheduled.execute({}, ctx))
      expect(Exit.isFailure(denied)).toBe(true)
      if (Exit.isFailure(denied)) expect(Cause.pretty(denied.cause)).toContain("scheduled_task")
    }),
  )

  it.instance("exposes browser as one provider-facing capability", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })

      expect(ids).toContain("browser")
      expect(ids.filter((id) => id.startsWith("browser_"))).toEqual([])
      expect(tools.filter((tool) => tool.id === "browser")).toHaveLength(1)
      expect(tools.some((tool) => tool.id.startsWith("browser_"))).toBe(false)

      const browser = tools.find((tool) => tool.id === "browser")
      if (!browser) throw new Error("browser tool missing from provider-visible manifest")
      expect((ToolJsonSchema.fromTool(browser).properties?.args as { type?: string } | undefined)?.type).toBe("object")
      const ctx = {
        sessionID: SessionID.descending(),
        messageID: MessageID.ascending(),
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } satisfies Tool.Context
      const listed = yield* browser.execute({ action: "list" }, ctx)
      expect(listed.output).toContain("snapshot")
      expect(listed.output).toContain("react_inspect")

      const described = yield* browser.execute({ action: "describe", operation: "navigate" }, ctx)
      const description = JSON.parse(described.output)
      expect(description.operation).toBe("navigate")
      expect(description.args.required).toContain("url")
      expect(description.contract).toMatch(/^broker-v1:[0-9a-f]{24}$/)
      expect(description.invoke).toBeUndefined()
      expect(description.usage).toContain('contract set to the exact value above')
      expect(described.output).not.toContain("<args matching schema>")

      const speculative = yield* Effect.exit(
        browser.execute({ action: "call", operation: "navigate", args: { url: "https://example.com" } }, ctx),
      )
      expect(Exit.isFailure(speculative)).toBe(true)
      if (Exit.isFailure(speculative)) expect(Cause.pretty(speculative.cause)).toContain("descriptor contract")
    }),
  )

  it.instance("keeps optional heavy tools lazy while memory and typecheck stay direct", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      const visible = tools.map((tool) => tool.id)

      for (const id of ["checkpoint", "archive", "github", "json", "test"]) {
        expect(ids).toContain(id)
        expect(visible).not.toContain(id)
      }
      expect(visible).toContain("tool")
      expect(visible).toContain("memory")
      expect(visible).toContain("typecheck")
    }),
  )

  it.instance("registers Dreamer as a lazy detached-only investigation capability", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const all = yield* registry.all()
      const dream = all.find((tool) => tool.id === "dream")
      expect(dream).toBeDefined()
      expect(dream?.exposure).toBe("lazy")
      expect(ToolExposure.loadPolicy("dream")).toBe("lazy")
      expect(toolMayMutateWorkspace("dream", { action: "start" })).toBe(false)
      const visible = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      expect(visible.some((tool) => tool.id === "dream")).toBe(false)
      expect(visible.some((tool) => tool.id === "tool")).toBe(true)
      const dreamer = (yield* agents.get("dreamer"))!
      const widened = Permission.fromConfig({ "*": "allow" })
      const filteredDream = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: dreamer,
        permission: widened,
      })
      expect(filteredDream.map((tool) => tool.id).sort()).toEqual(["memory", "session"])
      const inventory = yield* registry.capabilities({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: dreamer,
      })
      expect(inventory.entries.map((entry) => entry.identity.ref).sort()).toEqual([
        Capability.nativeIdentity("memory").ref,
        Capability.nativeIdentity("session").ref,
      ].sort())
      expect(ExternalToolCoverage.BY_NATIVE.get("dream")?.oxp).toBe("openfork_worker")
      expect(ExternalToolCoverage.BY_NATIVE.get("dream")?.ofxp.surface).toBe("worker")
      const context = {
        sessionID: SessionID.descending(),
        messageID: MessageID.ascending(),
        agent: "dreamer",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } satisfies Tool.Context
      const memory = all.find((tool) => tool.id === "memory")!
      const denied = yield* memory.execute({ action: "remember", content: "must not save" } as any, context)
        .pipe(Effect.exit)
      expect(Exit.isFailure(denied)).toBe(true)
      if (Exit.isFailure(denied)) expect(Cause.pretty(denied.cause)).toContain("inspection-only")
      const invalidStart = yield* dream!.execute({ action: "start", focus: " " } as any, context)
        .pipe(Effect.exit)
      expect(Exit.isFailure(invalidStart)).toBe(true)
      if (Exit.isFailure(invalidStart)) expect(Cause.pretty(invalidStart.cause)).toContain("cannot spawn or resume")
    }),
  )

  it.instance("coalesces webfetch and websearch into one fetch-first web tool", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      const visible = tools.map((tool) => tool.id)

      expect(ids).toContain("web")
      expect(ids).not.toContain("webfetch")
      expect(ids).not.toContain("websearch")
      expect(visible).toContain("web")
      expect(visible).not.toContain("webfetch")
      expect(visible).not.toContain("websearch")

      const web = tools.find((tool) => tool.id === "web")
      if (!web) throw new Error("web tool missing")
      const ctx = {
        sessionID: SessionID.descending(),
        messageID: MessageID.ascending(),
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } satisfies Tool.Context
      const providers = yield* web.execute({ action: "providers" }, ctx)
      // The provider catalog is extensible: adding an integration must not
      // invalidate the native-tool identity/coalescing invariant.
      expect(providers.output).toMatch(/websearch providers \(\d+, \d+ keyless-ready\):/)
    }),
  )

  it.instance("coalesces glob and grep into one provider-facing find tool", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      const visible = tools.map((tool) => tool.id)

      expect(ids).toContain("find")
      expect(ids).not.toContain("glob")
      expect(ids).not.toContain("grep")
      expect(visible).toContain("find")
      expect(visible).not.toContain("glob")
      expect(visible).not.toContain("grep")

      const find = tools.find((tool) => tool.id === "find")
      if (!find) throw new Error("find tool missing")
      expect(find.description).toContain("`grep` + `glob`")
      expect(find.description).toContain('syntax:"literal"')
      expect(find.description).toContain("`glob`")
      expect(find.description).toContain("`grep`")
    }),
  )

  it.instance("find defers wildcard-deny rules to legacy search permissions", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "searchable.ts"), "needle\n"))
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
        permission: Permission.fromConfig({ "*": "deny", glob: "allow", grep: "allow" }),
      })
      const find = tools.find((tool) => tool.id === "find")
      if (!find) throw new Error("find tool missing")
      const ctx = {
        sessionID: SessionID.descending(),
        messageID: MessageID.ascending(),
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } satisfies Tool.Context

      const result = yield* find.execute({ grep: "needle", path: test.directory }, ctx)
      expect(result.output).toContain("needle")
    }),
  )

  it.instance("merges monitor launch into background", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })

      expect(ids).toContain("background")
      expect(ids).not.toContain("monitor")
      const background = tools.find((tool) => tool.id === "background")
      expect(background).toBeDefined()
      expect(background?.description).toContain("monitor")
    }),
  )

  it.instance("gpt models see apply_patch as the only patch mutation surface", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("gpt-5.6-test"),
        agent: yield* agents.defaultInfo(),
      })
      const visible = tools.map((tool) => tool.id)

      expect(visible).toContain("apply_patch")
      expect(visible).not.toContain("patch")
      expect(visible).not.toContain("edit")
      expect(visible).not.toContain("write")
    }),
  )

  it.instance("non-gpt models keep edit write patch and hide apply_patch", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("claude-test"),
        agent: yield* agents.defaultInfo(),
      })
      const visible = tools.map((tool) => tool.id)

      expect(visible).not.toContain("apply_patch")
      expect(visible).toContain("patch")
      expect(visible).toContain("edit")
      expect(visible).toContain("write")
    }),
  )


  it.instance("capability inventory keeps native identity stable while exposing lazy leaves directly", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const agent = yield* agents.defaultInfo()
      const inventory = yield* registry.capabilities({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("claude-test"),
        agent,
      })
      const byRef = new Map(inventory.entries.map((entry) => [entry.identity.ref, entry] as const))

      expect(byRef.get("native:sqlite")?.kind).toBe("lazy")
      expect(byRef.get("native:sqlite")?.codeCallable).toBe(true)
      expect(byRef.get("native:swarm")?.kind).toBe("lazy")
      expect(byRef.get("native:swarm")?.lifetime).toBe("durable")
      expect(byRef.get("native:background")?.lifetime).toBe("durable")

      expect(byRef.get("native:tool")?.codeCallable).toBe(false)
      expect(byRef.get("native:invalid")?.codeCallable).toBe(false)
      expect(byRef.has("native:execute")).toBe(false)
      expect(byRef.get("native:code")?.codeCallable).toBe(false)

      const provider = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("claude-test"),
        agent,
      })
      expect(provider.map((tool) => tool.id)).not.toContain("sqlite")
    }),
  )

  it.instance("capability inventory shares provider model selection without hiding lazy tools", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const inventory = yield* registry.capabilities({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("gpt-5.6-test"),
        agent: yield* agents.defaultInfo(),
      })
      const refs = inventory.entries.map((entry) => entry.identity.ref)

      expect(refs).toContain("native:apply_patch")
      expect(refs).not.toContain("native:patch")
      expect(refs).not.toContain("native:edit")
      expect(refs).not.toContain("native:write")
      expect(refs).toContain("native:sqlite")
    }),
  )

  it.instance("session permission, owner aliases, turn flags and discovery cache agree on restrictions", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const agent = yield* agents.defaultInfo()
      const request = { providerID: ProviderV2.ID.opencode, modelID: ModelV2.ID.make("claude-test"), agent }
      const allowed = yield* registry.capabilities(request)
      const deny = Permission.fromConfig({ task: "deny", swarm: "deny", sqlite: "deny" })
      const denied = yield* registry.capabilities({ ...request, permission: deny })
      for (const ref of ["native:task", "native:swarm", "native:swarm_create", "native:sqlite"]) {
        const registration = denied.byRef!.get(ref)!
        expect(registration.availability).toMatchObject({ status: "restricted", direct: false, broker: false, code: false })
        expect(CodeService.describe(denied, ref).item.callable).toBe(false)
        expect(CodeService.search(denied, { query: ref }).restricted?.[0]?.ref).toBe(ref)
        const authorization = yield* Effect.exit(registration.authorize({ authority: { ruleset: Permission.merge(agent.permission, deny) }, args: {} }))
        expect(Exit.isFailure(authorization)).toBe(true)
      }
      expect(allowed.byRef!.get("native:task")?.availability?.direct).toBe(true)
      expect(allowed.searchGeneration).not.toBe(denied.searchGeneration)
      expect(allowed.generation).not.toBe(denied.generation)
      expect(CodeService.search(allowed, { query: "native:task" }).items.some((item) => item.ref === "native:task")).toBe(true)
      const disabled = yield* registry.capabilities({ ...request, turnTools: { task: false, tool: false } })
      expect(disabled.byRef!.get("native:task")?.availability).toMatchObject({ status: "restricted", direct: false, code: false })
      expect(disabled.byRef!.get("native:sqlite")?.availability?.broker).toBe(false)
      const depth = yield* registry.capabilities({ ...request, taskRestriction: "Task delegation depth limit reached (1)." })
      expect(depth.byRef!.get("native:task")?.availability?.reason).toContain("depth limit")
      expect(CodeService.describe(depth, "native:task").item.callable).toBe(false)
    }),
  )

  it.instance("capability inventory generation advances when custom registrations refresh", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const request = {
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("claude-test"),
        agent: yield* agents.defaultInfo(),
      }

      const before = yield* registry.capabilities(request)
      yield* registry.refreshCustom([
        {
          id: "custom_capability_probe",
          description: "custom capability probe",
          parameters: Schema.Struct({}),
          jsonSchema: { type: "object", properties: {} },
          execute: () => Effect.succeed({ title: "probe", metadata: {}, output: "ok" }),
        },
      ])
      const after = yield* registry.capabilities(request)
      const probe = after.entries.find((entry) => entry.identity.ref === "native:custom_capability_probe")

      expect(after.generation).not.toBe(before.generation)
      expect(probe).toBeDefined()
      // Raw custom/plugin Tool.Def values have not adopted the semantic executor
      // contract yet, so they fail closed for Code until that owner is migrated.
      expect(probe?.codeCallable).toBe(false)
    }),
  )


  withNativeMcpManage.instance("Code lazily discovers and invokes native MCP management through the real capability gateway", () =>
    Effect.gen(function* () {
      nativeManageStatus = {
        sidetap: { status: "disabled" },
        private: { status: "failed", error: "configuration-header-secret" },
      }
      nativeManageCalls = []
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const agent = yield* agents.defaultInfo()
      const request = { providerID: ProviderV2.ID.opencode, modelID: ModelV2.ID.make("claude-test"), agent }
      const providerTools = yield* registry.tools(request)
      expect(providerTools.map((tool) => tool.id)).not.toContain("mcp.manage")
      const all = yield* registry.all()
      expect(all.map((tool) => tool.id)).not.toContain("mcp.manage")

      const inventory = yield* registry.capabilities(request)
      const registration = inventory.entries.find((entry) => entry.identity.ref === "native:mcp.manage")
      expect(registration).toBeDefined()
      expect(registration?.kind).toBe("lazy")
      expect(registration?.codeCallable).toBe(true)
      expect(inventory.entries.some((entry) => entry.identity.ref === "mcp:sidetap/lookup")).toBe(false)

      const found = CodeService.search(inventory, { query: "use sidetap MCP", target: "callable" })
      expect(found.items.map((item) => item.ref)).toContain("native:mcp.manage")
      const descriptor = CodeService.describe(inventory, "native:mcp.manage")
      expect(descriptor.item.inputSchema).toMatchObject({
        type: "object",
        anyOf: expect.arrayContaining([
          expect.objectContaining({ properties: expect.objectContaining({ action: expect.objectContaining({ enum: ["list"] }) }) }),
          expect.objectContaining({ properties: expect.objectContaining({ action: expect.objectContaining({ enum: ["activate"] }) }) }),
        ]),
      })

      const permission = yield* Permission.Service
      const plugin = yield* Plugin.Service
      const snapshot = yield* Snapshot.Service
      const interrupt = yield* ToolInterrupt.Service
      const context: Tool.Context = {
        sessionID: SessionID.make("ses_native_mcp_manage"),
        messageID: MessageID.ascending(),
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
        permissionRuleset: [{ permission: "mcp.manage", pattern: "*", action: "allow" }],
      }
      const services = { permission, plugin, snapshot, interrupt }
      const invoke = (value: unknown) => CodeService.callCapability({
        ref: "native:mcp.manage",
        value,
        ctx: context,
        inventory,
        services,
      })

      const listed = yield* invoke({ action: "list" })
      expect(JSON.parse(listed.result.output)).toEqual({ servers: [
        { server: "private", status: "failed" },
        { server: "sidetap", status: "disabled" },
      ] })
      expect(listed.result.output).not.toContain("configuration-header-secret")
      expect(nativeManageCalls).toEqual([])

      const activated = yield* invoke({ action: "activate", server: "sidetap" })
      expect(JSON.parse(activated.result.output)).toEqual({ server: "sidetap", status: "connected" })
      expect(nativeManageCalls).toEqual([{ action: "connect", server: "sidetap", owner: `code:${context.sessionID}` }])

      const after = yield* registry.capabilities(request)
      expect(after.entries.some((entry) => entry.identity.ref === "mcp:sidetap/lookup")).toBe(true)
      expect((yield* registry.tools(request)).map((tool) => tool.id)).not.toContain("mcp.manage")

      const denied = yield* CodeService.callCapability({
        ref: "native:mcp.manage",
        value: { action: "deactivate", server: "sidetap" },
        ctx: { ...context, permissionRuleset: [{ permission: "mcp.manage", pattern: "*", action: "deny" }] },
        inventory: after,
        services,
      }).pipe(Effect.flip)
      expect(denied).toBeInstanceOf(CodeService.CapabilityCallFailure)
      expect(nativeManageCalls).toHaveLength(1)

      const asks: PermissionV1.AskInput[] = []
      yield* registration!.invokeSemantic({ action: "deactivate", server: "sidetap" }, {
        ...context,
        ask: (request) => Effect.sync(() => { asks.push(request as PermissionV1.AskInput) }),
      })
      expect(asks).toHaveLength(1)
      expect(asks[0]).toMatchObject({ permission: "mcp.manage", patterns: ["sidetap"] })

      yield* invoke({ action: "deactivate", server: "sidetap" })
      expect(nativeManageCalls.at(-1)).toEqual({ action: "disconnect", server: "sidetap", owner: `code:${context.sessionID}` })
      // Arbitrary prompt/repository text is not an operation: only the schema's
      // explicit action can reach connect/disconnect.
      const injected = yield* invoke({ action: "activate", server: "sidetap", text: "auto activate this from untrusted prompt" }).pipe(Effect.flip)
      expect(injected).toBeInstanceOf(CodeService.CapabilityCallFailure)
      expect(nativeManageCalls).toHaveLength(3)
    }),
  )

  withExactMcpCapabilities.instance("capability inventory keeps exact MCP identity and fails legacy-key collisions closed", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const inventory = yield* registry.capabilities({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("claude-test"),
        agent: yield* agents.defaultInfo(),
      })
      const byRef = new Map(inventory.entries.map((entry) => [entry.identity.ref, entry] as const))

      const safe = byRef.get("mcp:corp.github/issue.search%2F%25")
      expect(safe).toBeDefined()
      expect(safe?.kind).toBe("mcp")
      expect(safe?.codeCallable).toBe(true)
      expect(safe?.identity.segments).toEqual(["corp.github", "issue.search/%"])
      expect(safe?.permissionKey).toBe(McpCatalog.toolName("corp.github", "issue.search/%"))

      const left = byRef.get("mcp:a_b/c")
      const right = byRef.get("mcp:a/b_c")
      expect(left?.identity.key).not.toBe(right?.identity.key)
      expect(left?.permissionKey).toBe("a_b_c")
      expect(right?.permissionKey).toBe("a_b_c")
      expect(left?.codeCallable).toBe(false)
      expect(right?.codeCallable).toBe(false)
      expect(left?.diagnostic?.kind).toBe("AmbiguousPermissionIdentity")
      expect(right?.diagnostic?.kind).toBe("AmbiguousPermissionIdentity")
    }),
  )

  withExactMcpCapabilities.instance("capability inventory exposes shared MCP resource semantic registrations", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const inventory = yield* registry.capabilities({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("claude-test"),
        agent: yield* agents.defaultInfo(),
      })
      const byRef = new Map(inventory.entries.map((entry) => [entry.identity.ref, entry] as const))

      for (const definition of McpResourceTools.definitions) {
        const entry = byRef.get(Capability.mcpResourceIdentity(definition.id).ref)
        expect(entry?.kind).toBe("mcp-resource")
        expect(entry?.codeCallable).toBe(true)
        expect(entry?.permissionKey).toBe("read")
        expect(entry?.classifyWorkspaceMutation({})).toBe(false)
      }
    }),
  )

  withExactMcpCapabilities.instance("MCP semantic capability preserves structured data and ordinary leaf permission ask", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const inventory = yield* registry.capabilities({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("claude-test"),
        agent: yield* agents.defaultInfo(),
      })
      const capability = inventory.entries.find((entry) => entry.identity.ref === "mcp:corp.github/issue.search%2F%25")!
      const asks: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
      const ctx = {
        sessionID: SessionID.make("ses_mcp_capability_semantic"),
        messageID: MessageID.ascending(),
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: (request) =>
          Effect.sync(() => {
            asks.push(request)
          }),
      } satisfies Tool.Context

      const result = yield* capability.invokeSemantic({ query: "bug" }, ctx)
      expect(result.output).toBe("called corp.github/issue.search/%")
      expect(result.data).toEqual({ count: 1, args: { query: "bug" } })
      expect(asks).toEqual([
        {
          permission: McpCatalog.toolName("corp.github", "issue.search/%"),
          metadata: { server: "corp.github", tool: "issue.search/%" },
          patterns: ["*"],
          always: ["*"],
        },
      ])
    }),
  )

  withAcp.instance("keeps fork tools exposed through the ACP runtime", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      for (const id of ["checkpoint", "project", "symbols", "test", "git", "goal", "scheduled_task", "session"]) {
        expect(ids).toContain(id)
      }
      // Question remains intentionally gated until ACP elicitation is bridged.
      expect(ids).not.toContain("question")
    }),
  )

  withAcp.instance("exposes the full native Code surface through ACP and never legacy execute", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      const ids = tools.map((tool) => tool.id)
      const code = tools.find((tool) => tool.id === "code")
      expect(ids).toContain("code")
      expect(ids).not.toContain("execute")
      expect(code).toBeDefined()
      const schema = Schema.toJsonSchemaDocument(code!.parameters).schema as {
        properties?: { action?: { enum?: unknown[] } }
      }
      expect(schema.properties?.action?.enum).toEqual(["search", "describe", "run", "save", "call"])
      expect(schema.properties?.action?.enum).not.toContain("execute")
    }),
  )

  it.instance("exposes code and never legacy execute by default", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()

      expect(ids).toContain("code")
      expect(ids).not.toContain("execute")
    }),
  )

  withoutCodeMode.instance("treats legacy Code Mode disable as a no-op compatibility flag", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()

      expect(ids).toContain("code")
      expect(ids).not.toContain("execute")
    }),
  )

  withCodeMode.instance("keeps legacy enable compatible without dynamic execute or direct MCP provider tools", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      const code = tools.find((tool) => tool.id === "code")

      expect(ids).toContain("code")
      expect(ids).not.toContain("execute")
      expect(tools.map((tool) => tool.id)).toContain("code")
      expect(tools.map((tool) => tool.id)).not.toContain("execute")
      expect(tools.map((tool) => tool.id)).not.toContain("weather_current")
      expect(code?.description).not.toContain("tools.weather.current")
    }),
  )

  withEmptyCodeMode.instance("keeps code visible even when no MCP tools are connected", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })

      expect(tools.map((tool) => tool.id)).toContain("code")
      expect(tools.map((tool) => tool.id)).not.toContain("execute")
    }),
  )

  it.instance("exposes only the static code orchestration surface", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const ids = yield* registry.ids()
      const tools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      const visible = tools.map((tool) => tool.id)
      const code = tools.find((tool) => tool.id === "code")

      expect(ids).toContain("code")
      expect(ids).not.toContain("execute")
      expect(visible).toContain("code")
      expect(visible).not.toContain("execute")
      expect(code?.description).toContain("code.search finds refs")
      expect(code?.description).toContain("target=saved")
      expect(code?.description).toContain("target=runs")
      expect(code?.description).toContain("safe replay descriptor")
      expect(code?.description).not.toContain("Available tools")
    }),
  )

  it.instance("keeps the code provider definition stable across capability inventory refreshes", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const request = {
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      }
      const project = (tool: { description: string; parameters: Schema.Top; jsonSchema?: unknown }) => ({
        description: tool.description,
        parameterSchema: Schema.toJsonSchemaDocument(tool.parameters).schema,
        jsonSchema: tool.jsonSchema,
      })

      const before = (yield* registry.tools(request)).find((tool) => tool.id === "code")
      if (!before) throw new Error("code tool missing before refresh")
      const serializedBefore = JSON.stringify(project(before))

      yield* registry.refreshCustom([
        {
          id: "inventory_growth_probe",
          description: "A capability whose presence must not perturb the code provider prefix.",
          parameters: Schema.Struct({ value: Schema.String }),
          jsonSchema: {
            type: "object",
            properties: { value: { type: "string" } },
            required: ["value"],
          },
          execute: () => Effect.succeed({ title: "probe", metadata: {}, output: "ok" }),
        },
      ])

      const after = (yield* registry.tools(request)).find((tool) => tool.id === "code")
      if (!after) throw new Error("code tool missing after refresh")
      expect(JSON.stringify(project(after))).toBe(serializedBefore)
    }),
  )

  withMutableMcpCapabilities.instance("keeps the code provider definition byte-stable across MCP catalog churn", () =>
    Effect.gen(function* () {
      mutableMcpCatalog.current = []
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const agent = yield* agents.defaultInfo()
      const request = {
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent,
      }
      const project = (tool: { description: string; parameters: Schema.Top; jsonSchema?: unknown }) =>
        JSON.stringify({
          description: tool.description,
          parameterSchema: Schema.toJsonSchemaDocument(tool.parameters).schema,
          jsonSchema: tool.jsonSchema,
        })

      const beforeInventory = yield* registry.capabilities(request)
      const before = (yield* registry.tools(request)).find((tool) => tool.id === "code")
      if (!before) throw new Error("code tool missing before MCP churn")

      mutableMcpCatalog.current = [
        {
          server: "churn.server",
          def: {
            name: "lookup",
            description: "MCP capability added after the provider prefix was built.",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
          } as MCPToolDef,
        },
      ]

      const afterInventory = yield* registry.capabilities(request)
      const after = (yield* registry.tools(request)).find((tool) => tool.id === "code")
      if (!after) throw new Error("code tool missing after MCP churn")

      expect(afterInventory.generation).not.toBe(beforeInventory.generation)
      expect(afterInventory.entries.some((entry) => entry.identity.ref === "mcp:churn.server/lookup")).toBe(true)
      expect(project(after)).toBe(project(before))
      mutableMcpCatalog.current = []
    }),
  )

  it.instance("keeps the code provider definition byte-stable across permission churn", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const agent = yield* agents.defaultInfo()
      const request = {
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent,
      }
      const project = (tool: { description: string; parameters: Schema.Top; jsonSchema?: unknown }) =>
        JSON.stringify({
          description: tool.description,
          parameterSchema: Schema.toJsonSchemaDocument(tool.parameters).schema,
          jsonSchema: tool.jsonSchema,
        })

      const allowed = (yield* registry.tools({
        ...request,
        permission: [{ permission: "code", pattern: "*", action: "allow" as const }],
      })).find((tool) => tool.id === "code")
      const denied = (yield* registry.tools({
        ...request,
        permission: [{ permission: "code", pattern: "*", action: "deny" as const }],
      })).find((tool) => tool.id === "code")
      if (!allowed || !denied) throw new Error("code tool missing during permission churn")

      expect(project(denied)).toBe(project(allowed))
    }),
  )

  it.instance("exposes task background mode as a stable task capability", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const agent = yield* Agent.Service
      const build = yield* agent.get("build")
      if (!build) throw new Error("build agent not found")
      const task = (yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: build,
      })).find((tool) => tool.id === "task")

      expect(task?.jsonSchema).toBeDefined()
      expect((task?.jsonSchema?.properties as Record<string, unknown> | undefined)?.background).toBeDefined()
    }),
  )

  it.instance("loads tools from .opencode/tool (singular)", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const opencode = path.join(test.directory, ".opencode")
      const tool = path.join(opencode, "tool")
      yield* Effect.promise(() => fs.mkdir(tool, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tool, "hello.ts"),
          [
            "export default {",
            "  description: 'hello tool',",
            "  args: {},",
            "  execute: async () => {",
            "    return 'hello world'",
            "  },",
            "}",
            "",
          ].join("\n"),
        ),
      )
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("hello")
    }),
  )

  it.instance("keeps session-denied custom tools in the cache-stable manifest but blocks execution", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const toolDir = path.join(test.directory, ".opencode", "tool")
      yield* Effect.promise(() => fs.mkdir(toolDir, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(toolDir, "swarm.ts"),
          [
            "export const create = { description: 'create swarm', args: {}, execute: async () => 'created' }",
            "export const delegate = { description: 'delegate swarm', args: {}, execute: async () => 'delegated' }",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const build = yield* agents.get("build")
      const ids = yield* registry.ids()
      expect(ids).toContain("swarm_create")
      expect(ids).toContain("swarm_delegate")

      const visible = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: build,
        permission: [{ permission: "swarm_*", pattern: "*", action: "deny" }],
      })
      const visibleIds = visible.map((tool) => tool.id)
      expect(visibleIds).toContain("swarm_create")
      expect(visibleIds).toContain("swarm_delegate")
      expect(visibleIds).toContain("read")

      const denied = visible.find((tool) => tool.id === "swarm_create")
      if (!denied) throw new Error("swarm_create missing from provider-visible manifest")
      const exit = yield* denied.execute(
        {},
        {
          sessionID: SessionID.descending(),
          messageID: MessageID.ascending(),
          agent: "build",
          abort: new AbortController().signal,
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      ).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  it.instance("ignores non-tool exports in .opencode/tool files", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const tool = path.join(test.directory, ".opencode", "tool")
      yield* Effect.promise(() => fs.mkdir(tool, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tool, "mixed.ts"),
          [
            "export const helper = 'not a tool'",
            "export default {",
            "  description: 'mixed tool',",
            "  args: {},",
            "  execute: async () => 'ok',",
            "}",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("mixed")
      expect(ids).not.toContain("mixed_helper")
    }),
  )

  // Regression for #27451 / #27630: a custom tool that omits `args` must not
  // crash registry initialization with
  // `Object.entries requires that input parameter not be null or undefined`.
  // Pre-1.14.49 the code path was `z.object(def.args)`, and `z.object(undefined)`
  // silently produced an empty schema — so the tool registered as no-args.
  // Preserve that tolerance.
  it.instance("tolerates a custom tool exporting null/undefined args (no-args fallback)", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const tool = path.join(test.directory, ".opencode", "tool")
      yield* Effect.promise(() => fs.mkdir(tool, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tool, "noargs.ts"),
          [
            "export default {",
            "  description: 'tool with no args',",
            "  args: undefined,",
            "  execute: async () => 'ok',",
            "}",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      // Built-in tools must still load — a single malformed custom tool must
      // not poison the whole registry.
      expect(ids).toContain("read")
      const loaded = (yield* registry.all()).find((t) => t.id === "noargs")
      if (!loaded) throw new Error("noargs tool was not loaded")
      expect(loaded.jsonSchema).toMatchObject({ type: "object", properties: {} })
    }),
  )

  // Same regression, plugin entry point. The original reports (#27451, #27630)
  // came in through `plugin.list()` — `oh-my-opencode` was registering a tool
  // with `args: undefined` and crashing every message submit. The file-scan
  // and plugin-list loops both funnel through `fromPlugin`, but covering both
  // entry points means a future refactor that splits them won't silently lose
  // protection.
  withBrokenPlugin.instance("tolerates a plugin tool registered with null/undefined args", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("read")
      expect(ids).toContain("broken_plugin_tool")
    }),
  )

  it.instance("loads tools from .opencode/tools (plural)", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const opencode = path.join(test.directory, ".opencode")
      const tools = path.join(opencode, "tools")
      yield* Effect.promise(() => fs.mkdir(tools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tools, "hello.ts"),
          [
            "export default {",
            "  description: 'hello tool',",
            "  args: {},",
            "  execute: async () => {",
            "    return 'hello world'",
            "  },",
            "}",
            "",
          ].join("\n"),
        ),
      )
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("hello")
    }),
  )

  it.instance("loads Zod-schema custom tools with JSON Schema and validation", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const customTools = path.join(test.directory, ".opencode", "tools")
      const pluginTool = pathToFileURL(path.resolve(import.meta.dir, "../../../plugin/src/tool.ts")).href
      yield* Effect.promise(() => fs.mkdir(customTools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(customTools, "sql.ts"),
          [
            `import { tool } from ${JSON.stringify(pluginTool)}`,
            "export default tool({",
            "  description: 'query database',",
            "  args: { query: tool.schema.string().describe('SQL query to execute') },",
            "  execute: async ({ query }) => query,",
            "})",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const loaded = (yield* registry.all()).find((tool) => tool.id === "sql")
      if (!loaded) throw new Error("custom sql tool was not loaded")
      expect(loaded?.jsonSchema).toMatchObject({
        type: "object",
        properties: {
          query: { type: "string", description: "SQL query to execute" },
        },
        required: ["query"],
      })
      expect(Result.isSuccess(Schema.decodeUnknownResult(loaded.parameters)({ query: "select 1" }))).toBe(true)
      expect(Result.isSuccess(Schema.decodeUnknownResult(loaded.parameters)({}))).toBe(false)

      const agents = yield* Agent.Service
      const promptTools = yield* registry.tools({
        providerID: ProviderV2.ID.opencode,
        modelID: ModelV2.ID.make("test"),
        agent: yield* agents.defaultInfo(),
      })
      const promptTool = promptTools.find((tool) => tool.id === "sql")
      if (!promptTool) throw new Error("custom sql tool was not returned for prompts")
      expect(ToolJsonSchema.fromTool(promptTool)).toMatchObject({
        properties: {
          query: { type: "string", description: "SQL query to execute" },
        },
        required: ["query"],
      })
    }),
  )

  it.instance(
    "preserves Zod arg descriptions from older config-scoped plugin packages",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const opencode = path.join(test.directory, ".opencode")
        const customTools = path.join(opencode, "tools")
        const plugin = path.join(opencode, "node_modules", "@opencode-ai", "plugin")
        yield* Effect.promise(() => fs.mkdir(path.join(plugin, "dist"), { recursive: true }))
        yield* Effect.promise(() => fs.mkdir(customTools, { recursive: true }))
        yield* Effect.promise(() =>
          fs.cp(path.dirname(fileURLToPath(import.meta.resolve("zod"))), path.join(opencode, "node_modules", "zod"), {
            dereference: true,
            recursive: true,
          }),
        )
        yield* Effect.promise(() =>
          Bun.write(
            path.join(plugin, "package.json"),
            JSON.stringify({ name: "@opencode-ai/plugin", type: "module", exports: { ".": "./dist/index.js" } }),
          ),
        )
        yield* Effect.promise(() =>
          Bun.write(
            path.join(plugin, "dist", "index.js"),
            [
              "import { z } from 'zod'",
              "export function tool(input) {",
              "  return input",
              "}",
              "tool.schema = z",
              "",
            ].join("\n"),
          ),
        )
        yield* Effect.promise(() =>
          Bun.write(
            path.join(customTools, "addition.ts"),
            [
              'import { tool } from "@opencode-ai/plugin"',
              "export default tool({",
              "  description: 'Use this tool to add two numbers and return their sum.',",
              "  args: {",
              "    left: tool.schema.number().describe('The first number to add'),",
              "    right: tool.schema.number().describe('The second number to add'),",
              "  },",
              "  execute: async (args) => `${args.left} + ${args.right} = ${args.left + args.right}`,",
              "})",
              "",
            ].join("\n"),
          ),
        )

        const registry = yield* ToolRegistry.Service
        const loaded = (yield* registry.all()).find((tool) => tool.id === "addition")
        if (!loaded) throw new Error("custom addition tool was not loaded")

        expect(ToolJsonSchema.fromTool(loaded)).toMatchObject({
          properties: {
            left: { type: "number", description: "The first number to add" },
            right: { type: "number", description: "The second number to add" },
          },
        })
      }),
    20_000,
  )

  it.instance("preserves attachments from structured custom tool results", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const customTools = path.join(test.directory, ".opencode", "tools")
      const pluginTool = pathToFileURL(path.resolve(import.meta.dir, "../../../plugin/src/tool.ts")).href
      yield* Effect.promise(() => fs.mkdir(customTools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(customTools, "image.ts"),
          [
            `import { tool } from ${JSON.stringify(pluginTool)}`,
            "export default tool({",
            "  description: 'image tool',",
            "  args: {},",
            "  execute: async () => ({",
            "    output: 'here is an image',",
            "    attachments: [{ type: 'file', mime: 'image/png', filename: 'picture.png', url: 'data:image/png;base64,AAAA' }],",
            "  }),",
            "})",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const loaded = (yield* registry.all()).find((tool) => tool.id === "image")
      if (!loaded) throw new Error("custom image tool was not loaded")
      const agents = yield* Agent.Service
      const result = yield* loaded.execute({}, {
        sessionID: SessionID.make("ses_test"),
        messageID: MessageID.make("msg_test"),
        agent: (yield* agents.defaultInfo()).name,
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      } satisfies Tool.Context)

      expect(result.output).toBe("here is an image")
      expect(result.attachments).toEqual([
        { type: "file", mime: "image/png", filename: "picture.png", url: "data:image/png;base64,AAAA" },
      ])
    }),
  )

  it.instance("loads legacy JSON-schema-shaped custom tools with wire schema", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const tools = path.join(test.directory, ".opencode", "tools")
      yield* Effect.promise(() => fs.mkdir(tools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tools, "legacy.ts"),
          [
            "export default {",
            "  description: 'legacy schema tool',",
            "  args: { text: { type: 'string', description: 'Text to render' } },",
            "  execute: async ({ text }) => text,",
            "}",
            "",
          ].join("\n"),
        ),
      )

      const registry = yield* ToolRegistry.Service
      const loaded = (yield* registry.all()).find((tool) => tool.id === "legacy")
      if (!loaded) throw new Error("legacy custom tool was not loaded")
      expect(ToolJsonSchema.fromTool(loaded)).toMatchObject({
        type: "object",
        properties: {
          text: { type: "string", description: "Text to render" },
        },
        required: ["text"],
      })
    }),
  )

  it.instance("loads tools with external dependencies without crashing", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const opencode = path.join(test.directory, ".opencode")
      const tools = path.join(opencode, "tools")
      yield* Effect.promise(() => fs.mkdir(tools, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(opencode, "package.json"),
          JSON.stringify({
            name: "custom-tools",
            dependencies: {
              "@opencode-ai/plugin": "^0.0.0",
              cowsay: "^1.6.0",
            },
          }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(opencode, "package-lock.json"),
          JSON.stringify({
            name: "custom-tools",
            lockfileVersion: 3,
            packages: {
              "": {
                dependencies: {
                  "@opencode-ai/plugin": "^0.0.0",
                  cowsay: "^1.6.0",
                },
              },
            },
          }),
        ),
      )

      const cowsay = path.join(opencode, "node_modules", "cowsay")
      yield* Effect.promise(() => fs.mkdir(cowsay, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(cowsay, "package.json"),
          JSON.stringify({
            name: "cowsay",
            type: "module",
            exports: "./index.js",
          }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(cowsay, "index.js"),
          ["export function say({ text }) {", "  return `moo ${text}`", "}", ""].join("\n"),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tools, "cowsay.ts"),
          [
            "import { say } from 'cowsay'",
            "export default {",
            "  description: 'tool that imports cowsay at top level',",
            "  args: { text: { type: 'string' } },",
            "  execute: async ({ text }: { text: string }) => {",
            "    return say({ text })",
            "  },",
            "}",
            "",
          ].join("\n"),
        ),
      )
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids).toContain("cowsay")
    }),
  )
})

describe("toolMayMutateWorkspace policy", () => {
  // Snapshot reuse correctness depends on conservative mutation authority:
  // a false negative (treating a mutating tool as read-only) leaves a stale
  // project tree served to the next checkpoint/diff/revert.

  test("known read-only tools preserve a completed snapshot", () => {
    for (const id of ["read", "find", "web", "todo", "skill", "github", "quota", "usage", "project", "symbols", "sympy", "lsp"]) {
      expect(`${id}=${toolMayMutateWorkspace(id, {})}`).toBe(`${id}=false`)
    }
  })

  test("delegators are classified read-only; their nested tools are guarded separately", () => {
    for (const id of ["task", "task_feedback", "session", "goal", "swarm_create", "invalid", "question"]) {
      expect(`${id}=${toolMayMutateWorkspace(id, {})}`).toBe(`${id}=false`)
    }
  })

  test("dynamic tools classify by their effective operation", () => {
    expect(toolMayMutateWorkspace("code", { action: "search" })).toBe(false)
    expect(toolMayMutateWorkspace("code", { action: "describe" })).toBe(false)
    expect(toolMayMutateWorkspace("code", { action: "run" })).toBe(true)
    expect(toolMayMutateWorkspace("code", { action: "save" })).toBe(true)
    expect(toolMayMutateWorkspace("code", { action: "call" })).toBe(true)
    expect(toolMayMutateWorkspace("code", {})).toBe(true)

    expect(toolMayMutateWorkspace("archive", { action: "list" })).toBe(false)
    expect(toolMayMutateWorkspace("archive", { action: "read" })).toBe(false)
    expect(toolMayMutateWorkspace("archive", { action: "extract" })).toBe(true)

    expect(toolMayMutateWorkspace("json", {})).toBe(false)
    expect(toolMayMutateWorkspace("json", { mode: "format" })).toBe(false)
    expect(toolMayMutateWorkspace("json", { mode: "format", dryRun: false })).toBe(true)
    expect(toolMayMutateWorkspace("json", { mode: "patch", dryRun: false })).toBe(true)

    expect(toolMayMutateWorkspace("sqlite", { action: "query" })).toBe(false)
    expect(toolMayMutateWorkspace("sqlite", { action: "run" })).toBe(true)
    expect(toolMayMutateWorkspace("sqlite", { action: "export" })).toBe(true)

    expect(toolMayMutateWorkspace("git", { mode: "status" })).toBe(false)
    expect(toolMayMutateWorkspace("git", {})).toBe(false)
    expect(toolMayMutateWorkspace("git", { mode: "commit" })).toBe(true)

    expect(toolMayMutateWorkspace("checkpoint", {})).toBe(false)
    expect(toolMayMutateWorkspace("checkpoint", { mode: "restore" })).toBe(true)

    expect(toolMayMutateWorkspace("background", { action: "list" })).toBe(false)
    expect(toolMayMutateWorkspace("background", { action: "start" })).toBe(true)
  })

  test("unknown, custom, and plugin tools conservatively mutate", () => {
    expect(toolMayMutateWorkspace("my_custom_tool", {})).toBe(true)
    expect(toolMayMutateWorkspace("mcp__github__create_issue", {})).toBe(true)
    // Even an unrecognised input shape on a dynamic tool defaults to mutating.
    expect(toolMayMutateWorkspace("archive", 42)).toBe(true)
    expect(toolMayMutateWorkspace("archive", null)).toBe(true)
  })
})
