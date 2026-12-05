import { describe, expect } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { ToolRegistry } from "@/tool/registry"
import { ToolExposure } from "@/tool/exposure"
import { Agent } from "@/agent/agent"
import { Session } from "@/session/session"
import { MessageID, PartID } from "@/session/schema"
import type * as Tool from "@/tool/tool"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { DockerProcess } from "@/docker/process"
import type { DockerTyped } from "@/docker/typed"
import { TestConfig } from "../fixture/config"
import { testEffect } from "../lib/effect"
import { cases, createDockerSurfaceFixture, FIXTURE_SECRET } from "../docker/surface-fixture"

const calls: DockerTyped.RunInput[] = []
let surfaceFixture: ((input: DockerTyped.RunInput) => DockerTyped.RunResult) | undefined
const runner = Layer.succeed(DockerProcess.Service, DockerProcess.Service.of({
  run: (input) => Effect.sync(() => {
    calls.push(input)
    if (surfaceFixture) return surfaceFixture(input)
    const args = input.argv
    const stdout = args.includes("context") && args.includes("inspect")
      ? JSON.stringify({ Name: "fixture-local", Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } })
      : args.includes("context") && args.includes("show")
        ? "fixture-local"
        : args.includes("compose") && args.includes("version")
          ? JSON.stringify({ version: "fixture-compose" })
          : args.includes("compose") && args.includes("ls")
            ? "[]"
            : args.includes("version")
              ? JSON.stringify({ Client: { Version: "fixture-client" }, Server: { Version: "fixture-server" } })
              : undefined
    if (stdout === undefined) throw new Error("Unexpected Docker fixture command")
    return { exitCode: 0, stdout, stderr: "" }
  }),
}))
const it = testEffect(LayerNode.compile(
  LayerNode.group([ToolRegistry.node, Agent.node, Session.node]),
  [
    [Config.node, TestConfig.layer({
      directories: () => InstanceState.directory.pipe(Effect.map((dir) => [path.join(dir, ".opencode")])),
    })],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalCodeMode: true })],
    [DockerProcess.node, runner],
  ],
))
const providerID = ProviderV2.ID.opencode
const modelID = ModelV2.ID.make("test")
const allow: PermissionV1.Ruleset = [{ permission: "*", pattern: "*", action: "allow" }]
const deny: PermissionV1.Ruleset = [...allow, { permission: "docker", pattern: "*", action: "deny" }]

describe("Docker native lazy and Code execution", () => {
  it.instance("keeps Docker lazy and executes it via native broker and Code with normal permissions", () =>
    Effect.gen(function* () {
      calls.length = 0
      const registry = yield* ToolRegistry.Service
      const agents = yield* Agent.Service
      const sessions = yield* Session.Service
      const agent = yield* agents.defaultInfo()
      const session = yield* sessions.create({ title: "docker native Code acceptance fixture" })
      const tools = yield* registry.tools({ providerID, modelID, agent, permission: allow })
      const code = tools.find((tool) => tool.id === "code")
      const broker = tools.find((tool) => tool.id === "tool")
      if (!code || !broker) throw new Error("Code or lazy broker missing")
      expect((yield* registry.ids()).includes("docker")).toBe(true)
      expect(ToolExposure.loadPolicy("docker")).toBe("lazy")
      expect(tools.some((tool) => tool.id === "docker")).toBe(false)
      const inventory = (permission: PermissionV1.Ruleset) => registry.capabilities({
        providerID, modelID, agent, permission, sessionID: session.id,
      })
      const entry = (yield* inventory(allow)).entries.find((item) => item.identity.ref === "native:docker")
      expect(entry).toMatchObject({ kind: "lazy", codeCallable: true, availability: { direct: false, broker: true, code: true } })
      expect(entry?.classifyWorkspaceMutation({ action: "status" })).toBe(false)
      const context = (label: string, permission: PermissionV1.Ruleset = allow): Tool.Context => ({
        sessionID: session.id, messageID: MessageID.ascending(), partID: PartID.ascending(),
        callID: `docker_native_${label}`, agent: agent.name, abort: new AbortController().signal,
        permissionRuleset: permission, messages: [], metadata: () => Effect.void,
        ask: (request) => permission === deny && request.permission === "docker"
          ? Effect.die(new Error("Docker denied by test permission policy"))
          : Effect.void,
        captureCapabilities: () => inventory(permission),
      })
      const searched = yield* code.execute({ action: "search", query: "docker" } as never, context("search"))
      expect(JSON.stringify(searched.data ?? searched.output)).toContain("native:docker")
      const described = yield* code.execute({ action: "describe", ref: "native:docker" } as never, context("describe"))
      expect(JSON.stringify(described.data ?? described.output)).toContain("native:docker")
      expect(JSON.stringify(described.data ?? described.output)).toContain("status")
      const brokerDescription = yield* broker.execute({ action: "describe", tool: "docker" }, context("broker_describe"))
      const descriptor = JSON.parse(brokerDescription.output) as { contract: string }
      expect(descriptor.contract).toBeTruthy()
      expect(calls).toHaveLength(0)
      const denied = yield* code.execute({ action: "run", code: 'return await call("native:docker", { action: "status" })' } as never, context("deny", deny))
      expect(denied.data).toMatchObject({ ok: false })
      const deniedPlan = yield* code.execute({ action: "run", code: 'return await call("native:docker", { action: "plan", project: "fixture-app", container: "' + "c".repeat(64) + '", operation: "restart" })' } as never, context("deny_plan", deny))
      expect(deniedPlan.data).toMatchObject({ ok: false })
      expect(calls).toHaveLength(0)
      const brokerResult = yield* broker.execute({ action: "call", tool: "docker", contract: descriptor.contract, args: { action: "status" } }, context("broker_call"))
      expect(brokerResult.output).toContain("fixture-server")
      expect(brokerResult.metadata).toMatchObject({ delegatedTool: "docker" })
      const result = yield* code.execute({ action: "run", code: 'return await call("native:docker", { action: "status" })' } as never, context("run"))
      expect(result.data).toMatchObject({ ok: true })
      expect(JSON.stringify(result.data)).toContain("fixture-server")
      expect(calls.length).toBeGreaterThan(0)
      const directory = yield* InstanceState.directory
      surfaceFixture = yield* Effect.promise(() => createDockerSurfaceFixture(directory))
      yield* Effect.gen(function* () {
        for (const { input, marker } of cases) {
          const ordinary = yield* broker.execute({ action: "call", tool: "docker", contract: descriptor.contract, args: input }, context("broker_" + input.action))
          expect(ordinary.output, input.action).toContain(marker)
          expect(JSON.stringify(ordinary), input.action).not.toContain(FIXTURE_SECRET)
          const composed = yield* code.execute({ action: "run", code: 'return await call("native:docker", ' + JSON.stringify(input) + ')' } as never, context("code_" + input.action))
          expect(composed.data, input.action).toMatchObject({ ok: true })
          expect(JSON.stringify(composed.data), input.action).toContain(marker)
          expect(JSON.stringify(composed.data), input.action).not.toContain(FIXTURE_SECRET)
        }
        const structured = yield* code.execute({
          action: "run",
          code: 'const d = await call("native:docker", { action: "containers", project: "fixture-app" }); return { id: d.observations.rows[0].id, health: d.observations.rows[0].health, version: d.observations.version }',
        } as never, context("structured"))
        expect(structured.data).toMatchObject({ ok: true, value: { id: "c".repeat(64), health: "unhealthy", version: 1 } })
        const count = calls.length
        const blocked = yield* code.execute({ action: "run", code: 'return await call("native:docker", { action: "apply", operation: "restart", project: "fixture-app", container: "' + "c".repeat(64) + '" })' } as never, context("apply_unavailable"))
        expect(blocked.data).toMatchObject({ ok: false })
        expect(calls).toHaveLength(count)
      }).pipe(Effect.ensuring(Effect.sync(() => { surfaceFixture = undefined })))
    }),
    30_000,
  )
})
