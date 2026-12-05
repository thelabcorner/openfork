import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { BrowserScrollTool } from "@/tool/browser/scroll"
import { BrokerClient } from "@/browser/broker-client"
import * as Tool from "@/tool/tool"
import * as Truncate from "@/tool/truncate"
import type { SessionID, MessageID } from "@/session/schema"

describe("native V1 browser_scroll semantic tool execution", () => {
  test("reports the measured scroller offsets for a targeted scroll", async () => {
    const permissions: Array<{ permission: string; patterns: unknown }> = []
    const dispatched: Array<{ operation: string; timeoutMs: number; input: unknown }> = []
    const aborted = new AbortController()
    const broker = BrokerClient.Service.of({
      run: ((input: { operation: string; timeoutMs: number; input: unknown }) => {
        dispatched.push(input)
        return Effect.succeed({
          requestId: "scroll-request",
          elapsedMs: 4,
          result: {
            scrolled: {
              viewport: { width: 1280, height: 800, dpr: 1, scrollX: 0, scrollY: 0 },
              scrollX: 0,
              scrollY: 8899,
            },
          },
        })
      }) as BrokerClient.Interface["run"],
    })
    const context: Tool.Context = {
      sessionID: "test-session" as SessionID,
      messageID: "test-message" as MessageID,
      callID: "call-scroll",
      agent: "test",
      abort: aborted.signal,
      messages: [],
      metadata: () => Effect.void,
      ask: ((input: { permission: string; patterns: unknown }) => {
        permissions.push({ permission: input.permission, patterns: input.patterns })
        return Effect.void
      }) as Tool.Context["ask"],
    }
    const retention = Truncate.Service.of({
      cleanup: () => Effect.void,
      write: (value: string) => Effect.succeed(value),
      writer: () => Effect.die("No writer used in browser_scroll tests"),
      output: (value: string) => Effect.succeed({ content: value, truncated: false as const }),
      retainTimeline: () => Effect.succeed(false),
      limits: () => Effect.succeed({ maxLines: 2000, maxBytes: 50 * 1024 }),
    })
    const layer = Layer.merge(
      Layer.succeed(BrokerClient.Service, broker),
      Layer.succeed(Truncate.Service, retention),
    )
    const result = await Effect.gen(function* () {
      const info = yield* BrowserScrollTool
      const tool = yield* Tool.init(info)
      return yield* tool.semantic(
        { target: { type: "css", value: "#scroller" }, to: "start" },
        context,
      )
    }).pipe(Effect.provide(layer), Effect.runPromise)

    expect(permissions).toEqual([{ permission: "browser.interact", patterns: ["*"] }])
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]?.operation).toBe("scroll")
    expect(dispatched[0]?.timeoutMs).toBe(15_000)
    expect(result.output).toContain("viewport now 1280x800@1x scroll(0,0)")
    expect(result.output).toContain("scroller scroll(0,8899)")
  })
})
