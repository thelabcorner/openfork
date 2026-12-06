import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit } from "effect"
import { ToolRegistry } from "@/tool/registry"
import * as Tool from "@/tool/tool"
import { ToolJsonSchema } from "@/tool/json-schema"
import { MessageID, SessionID } from "@/session/schema"
import { testEffect } from "../lib/effect"
import { disposeAllInstances } from "../fixture/fixture"

afterEach(async () => disposeAllInstances())
const it = testEffect(LayerNode.compile(LayerNode.group([ToolRegistry.node])))
const agent = { name: "build", mode: "primary" as const, permission: [], options: {} }
const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_clipboard_fixture"),
  messageID: MessageID.make("msg_clipboard_fixture"),
  agent: "build",
  abort: new AbortController().signal,
  messages: [],
  retention: "none",
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

describe("native on-demand clipboard tool (real V1 registry)", () => {
  it.instance("registers exactly one lazy identity without expanding the default manifest", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const ids = yield* registry.ids()
      expect(ids.filter((id) => id === "clipboard")).toEqual(["clipboard"])
      const all = yield* registry.all()
      const leaf = all.find((def) => def.id === "clipboard")
      expect(leaf?.exposure).toBe("lazy")
      const visible = yield* registry.tools({ providerID: "opencode" as any, modelID: "gpt-5" as any, agent })
      expect(visible.map((def) => def.id)).toContain("tool")
      expect(visible.map((def) => def.id)).not.toContain("clipboard")
      const schema = ToolJsonSchema.fromTool(leaf!)
      expect(JSON.stringify(schema)).toContain("read_text")
      expect(JSON.stringify(schema)).toContain("write_text")
      expect(JSON.stringify(schema)).toContain("status")
    }),
  )

  it.instance("the actual broker describes clipboard and rejects wrong or missing contracts", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const visible = yield* registry.tools({ providerID: "opencode" as any, modelID: "gpt-5" as any, agent })
      const broker = visible.find((def) => def.id === "tool")!
      const described = JSON.parse((yield* broker.execute({ action: "describe", tool: "clipboard" }, ctx)).output)
      expect(described.tool).toBe("clipboard")
      expect(described.contract).toStartWith("broker-v1:")
      expect(JSON.stringify(described.parameters)).toContain("write_text")
      for (const contract of [undefined, "broker-v1:incorrect"]) {
        const exit = yield* Effect.exit(broker.execute({
          action: "call",
          tool: "clipboard",
          ...(contract ? { contract } : {}),
          args: { action: "status" },
        }, ctx))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("contract")
      }
    }),
  )

  it.instance("a contracted clipboard call rejects the plugin fallback before exposing payload", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const visible = yield* registry.tools({ providerID: "opencode" as any, modelID: "gpt-5" as any, agent })
      const broker = visible.find((def) => def.id === "tool")!
      const described = JSON.parse((yield* broker.execute({ action: "describe", tool: "clipboard" }, ctx)).output)
      const secret = "CLIPBOARD_TEST_ONLY_CANARY_0821"
      const exit = yield* Effect.exit(broker.execute({
        action: "call", tool: "clipboard", contract: described.contract,
        args: { action: "write_text", text: secret },
      }, ctx))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("No shell or plugin fallback")
        expect(Cause.pretty(exit.cause)).not.toContain(secret)
      }
    }),
  )

  it.instance("a real decoded native status invocation fails closed without paired desktop", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const leaf = (yield* registry.all()).find((tool) => tool.id === "clipboard")!
      expect(Tool.hasSemantic(leaf)).toBe(true)
      if (!Tool.hasSemantic(leaf)) return
      const status = yield* Effect.exit(leaf.semantic({ action: "status" }, ctx))
      expect(Exit.isFailure(status)).toBe(true)
      if (Exit.isFailure(status)) {
        const failure = Cause.squash(status.cause)
        expect(String(failure)).toContain("No paired")
      }
      const malformed = yield* Effect.exit(leaf.semantic({ action: "append", text: "No" }, ctx))
      expect(Exit.isFailure(malformed)).toBe(true)
      if (Exit.isFailure(malformed)) expect(Cause.pretty(malformed.cause)).toContain("invalid arguments")
    }),
  )

  it.instance("Code inventory reports clipboard as not callable; lazy broker retains it", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const inventory = yield* registry.capabilities({
        providerID: "opencode" as any,
        modelID: "gpt-5" as any,
        agent,
        sessionID: SessionID.make("ses_clipboard_fixture"),
      })
      const entry = inventory.entries.find((item) => item.identity.ref === "native:clipboard")
      expect(entry).toBeDefined()
      expect(entry?.codeCallable).toBe(false)
      expect(entry?.kind).toBe("lazy")
    }),
  )
})
