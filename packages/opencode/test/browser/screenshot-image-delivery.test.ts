import { describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import { BrokerClient } from "@/browser/broker-client"
import { BrowserScreenshotTool } from "@/tool/browser/screenshot"
import * as Tool from "@/tool/tool"
import * as Truncate from "@/tool/truncate"

const PIXELS = "aGVsbG8="

const ctx: Tool.Context = {
  sessionID: "session-image" as Tool.Context["sessionID"],
  messageID: "message-image" as Tool.Context["messageID"],
  callID: "call-image",
  agent: "build",
  abort: new AbortController().signal,
  messages: [],
  ask: () => Effect.void,
  metadata: () => Effect.void,
}

function runScreenshot(
  mime: "image/png" | "image/jpeg",
  options?: { ask?: Tool.Context["ask"]; onCapture?: () => void },
) {
  const screenshot = {
    tabId: "tab-1",
    url: "https://example.com",
    title: "Example",
    mime,
    data: PIXELS,
    width: 1280,
    height: 800,
    viewport: { width: 1280, height: 800, dpr: 1, scrollX: 0, scrollY: 0 },
    capturedAt: 123,
  }
  const broker = Layer.succeed(
    BrokerClient.Service,
    BrokerClient.Service.of({
      run: (() => {
        options?.onCapture?.()
        return Effect.succeed({ result: { screenshot }, requestId: "request-1", elapsedMs: 5 })
      }) as BrokerClient.Interface["run"],
    }),
  )
  const truncate = Layer.mock(Truncate.Service, {
    output: (content: string) => Effect.succeed({ content, truncated: false as const }),
  })
  return Effect.runPromise(
    Effect.gen(function* () {
      const info = yield* BrowserScreenshotTool
      const tool = yield* Tool.init(info)
      return yield* tool.execute({ format: mime === "image/jpeg" ? "jpeg" : "png" }, {
        ...ctx,
        ask: options?.ask ?? ctx.ask,
      })
    }).pipe(Effect.provide(Layer.merge(broker, truncate))),
  )
}

describe("native browser screenshot model delivery", () => {
  for (const mime of ["image/png", "image/jpeg"] as const) {
    it(`delivers ${mime} as a vision-readable file attachment, not hidden metadata`, async () => {
      const result = await runScreenshot(mime)
      expect(result.attachments).toEqual([
        {
          type: "file",
          mime,
          url: `data:${mime};base64,${PIXELS}`,
          filename: mime === "image/jpeg" ? "browser-screenshot.jpg" : "browser-screenshot.png",
        },
      ])
      expect(result.output).toContain("1280x800")
      expect(result.output).not.toContain(PIXELS)
      expect(JSON.stringify(result.metadata)).not.toContain(PIXELS)
      expect(result.metadata).toMatchObject({
        op: "screenshot",
        mime,
        width: 1280,
        height: 800,
      })
    })
  }

  it("does not capture or expose pixels if screenshot permission is denied", async () => {
    let captures = 0
    await expect(runScreenshot("image/png", {
      ask: () => Effect.die(new Error("permission denied")),
      onCapture: () => { captures++ },
    })).rejects.toThrow("permission denied")
    expect(captures).toBe(0)
  })
})
