import { expect, test } from "bun:test"
import { createMemo, createRoot, createSignal } from "solid-js"
import type { PermissionRequest } from "@opencode-ai/sdk/v2/client"
import { sessionPermissionRequest } from "./session-request-tree"

// Client-side Solid reactivity must retain the visible prompt, not merely
// produce the right answer from a static request map under SSR.
test("permission dock keeps the shown request through reactive arrivals, then advances on settlement and navigation", () => {
  createRoot((dispose) => {
    const children = new Map([["root", ["first", "second"]], ["elsewhere", ["other"]]])
    const permission = (id: string) => ({ id } as PermissionRequest)
    const [sessionID, setSessionID] = createSignal("root")
    const [requests, setRequests] = createSignal<Record<string, PermissionRequest[] | undefined>>({
      second: [permission("shown")],
    })
    const selected = createMemo((previous: PermissionRequest | undefined) =>
      sessionPermissionRequest(children, requests(), sessionID(), undefined, previous?.id),
    )
    try {
      expect(selected()?.id).toBe("shown")
      setRequests({ first: [permission("new")], second: [permission("shown")] })
      expect(selected()?.id).toBe("shown")
      setRequests({ first: [permission("new")] })
      expect(selected()?.id).toBe("new")
      setSessionID("elsewhere")
      setRequests({ first: [permission("new")], other: [permission("other")] })
      expect(selected()?.id).toBe("other")
    } finally {
      dispose()
    }
  })
})
