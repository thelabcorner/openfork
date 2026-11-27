import { afterEach, describe, expect } from "bun:test"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Effect } from "effect"
import { ToolRegistry } from "@/tool/registry"
import { PdfTool } from "@/tool/pdf"
import { TOOL_ACCESS_ID } from "@/tool/access"
import type { Tool } from "@/tool/tool"
import { SessionID, MessageID } from "@/session/schema"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { makePdfFixture } from "../pdf/fixture"

const it = testEffect(LayerNode.compile(LayerNode.group([ToolRegistry.node])))

afterEach(async () => {
  await disposeAllInstances()
})

describe("native lazy PDF tool through V1 registry", () => {
  it.instance("discovers and executes only read-only file operations with a real Session permission context", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const filePath = join(test.directory, "manual.pdf")
      const data = makePdfFixture()
      yield* Effect.promise(() => Bun.write(filePath, data))
      const before = createHash("sha256").update(data).digest("hex")
      const registry = yield* ToolRegistry.Service
      const tools = yield* registry.all()
      const pdf = tools.find((tool) => tool.id === PdfTool.id)
      expect(pdf).toBeDefined()
      if (!pdf) throw new Error("PDF tool not registered")
      const permissions: string[] = []
      const ctx: Tool.Context = {
        sessionID: SessionID.make("ses_pdf_fixture"),
        messageID: MessageID.make("msg_pdf_fixture"),
        callID: "call_pdf_fixture",
        agent: "build",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: (request: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">) =>
          Effect.sync(() => {
            permissions.push(request.permission)
          }),
      }
      const inspected = yield* pdf.execute({ action: "inspect", path: filePath }, ctx)
      expect(inspected.output).toContain('"pageCount":2')
      const searched = yield* pdf.execute({ action: "search", path: filePath, queries: ["morphology"] }, ctx)
      expect(searched.output).toContain("Crystalline morphology")
      const read = yield* pdf.execute({ action: "read", path: filePath, page: 2 }, ctx)
      expect(read.output).toContain('"noExtractableText":true')
      const modelTools = yield* registry.tools({
        providerID: "opencode" as any,
        modelID: "gpt-5" as any,
        agent: { name: "build", mode: "primary" as const, permission: [], options: {} },
      })
      expect(modelTools.map((t) => t.id)).not.toContain("pdf")
      const broker = modelTools.find((t) => t.id === TOOL_ACCESS_ID)
      expect(broker).toBeDefined()
      if (!broker) throw new Error("Lazy tool broker missing")
      const described = JSON.parse((yield* broker.execute({ action: "describe", tool: "pdf" }, ctx)).output)
      expect(described.tool).toBe("pdf")
      const delegated = yield* broker.execute(
        {
          action: "call",
          tool: "pdf",
          contract: described.contract,
          args: { action: "search", path: filePath, queries: ["morphology"] },
        },
        ctx,
      )
      expect(delegated.output).toContain("Crystalline morphology")
      const rendered = yield* broker.execute(
        {
          action: "call",
          tool: "pdf",
          contract: described.contract,
          args: { action: "render", path: filePath, page: 1 },
        },
        ctx,
      )
      expect(rendered.attachments).toHaveLength(1)
      expect(rendered.attachments![0]!.mime).toBe("image/png")
      expect(rendered.attachments![0]!.url).toStartWith("data:image/png;base64,")
      expect(rendered.output).not.toContain("iVBOR")
      expect(permissions).toEqual(["read", "read", "read", "read", "read"])
      expect(
        createHash("sha256")
          .update(Buffer.from(yield* Effect.promise(() => Bun.file(filePath).arrayBuffer())))
          .digest("hex"),
      ).toBe(before)
    }),
  )
})
