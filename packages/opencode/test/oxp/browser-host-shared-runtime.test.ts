import { expect, test } from "bun:test"
import { Effect, ManagedRuntime } from "effect"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { BrowserHostBroker } from "@opencode-ai/core/browser/host-broker"
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import { makeActiveRuntime, OxpServer } from "@/oxp/active-runtime"
import { OxpConfig } from "@/oxp/config"

test("OXP browser reaches the Desktop host registered on the served HTTP broker", async () => {
  // The HTTP listener and OXP are independently constructed Effect graphs in
  // the SAME sidecar. Both must lease one process-owned BrowserHostBroker.
  let forwarded = 0
  const knownTabId = "existing-chrome-tab"
  let owner: { kind: "user" } | { kind: "external"; principalId: string } = { kind: "user" }
  const callback = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/browser/request") {
      res.writeHead(404).end()
      return
    }
    let body = ""
    for await (const chunk of req) body += chunk.toString()
    const request = JSON.parse(body) as {
      requestId: string
      tabId?: string
      principal?: { kind: "external"; principalId: string }
      operation: { name: string; input: { tabId?: string; key?: string } }
    }
    forwarded++
    let result: unknown
    if (request.operation.name === "claim") {
      if (request.tabId !== knownTabId || request.operation.input.tabId !== knownTabId ||
        !request.principal || request.principal.kind !== "external" || owner.kind !== "user") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: false, requestId: request.requestId, elapsedMs: 1,
          error: { tag: "BrowserPermissionDenied", message: "Tab not claimable", retryable: false } }))
        return
      }
      owner = { kind: "external", principalId: request.principal.principalId }
      result = { claimed: { tabId: knownTabId, owner } }
    } else if (request.operation.name === "press") {
      if (request.tabId !== knownTabId || request.operation.input.tabId !== knownTabId ||
        owner.kind !== "external" ||
        owner.principalId !== request.principal?.principalId) {
        throw new Error("Host must never receive an unauthorized press")
      }
      result = { pressed: { key: request.operation.input.key, modifiers: [], repeat: false } }
    } else {
      result = {
        status: { connected: true, appearance: "system", recording: { active: false } },
        tabs: [{
          tabId: knownTabId,
          url: "https://example.com/private/path?secret=DO_NOT_EXPOSE",
          title: "Existing Chrome tab",
          active: false,
          owner,
          muted: false,
        }, {
          // The caller already owns a DIFFERENT, active tab. If press.tabId
          // gets silently stripped, the broker may direct the keypress here.
          tabId: "already-owned",
          url: "https://existing-owned.example",
          title: "Unrelated owned tab",
          active: true,
          owner: { kind: "external", principalId: request.principal?.principalId },
          muted: false,
        }],
      }
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({
      ok: true,
      requestId: request.requestId,
      elapsedMs: 1,
      result,
    }))
  })
  await new Promise<void>((resolve, reject) => {
    callback.once("error", reject)
    callback.listen(0, "127.0.0.1", () => {
      callback.off("error", reject)
      resolve()
    })
  })
  const address = callback.address()
  if (!address || typeof address === "string") throw new Error("No loopback address")

  const http = ManagedRuntime.make(AppNodeBuilder.build(BrowserHostBroker.node), { memoMap })
  const oxp = makeActiveRuntime()
  let oxpDisposed = false
  try {
    const httpBroker = await http.runPromise(BrowserHostBroker.Service)
    const registered = await http.runPromise(httpBroker.register({
      protocolVersion: BrowserHostBroker.BROWSER_PROTOCOL_VERSION,
      hostId: "desktop-test",
      hostEpoch: 1,
      connectionId: "desktop-conn-test",
      windowId: `oxp-bridge-test-${randomUUID()}`,
      capabilities: {
        maxSnapshotBytes: 256 * 1024,
        maxResultBytes: 64 * 1024,
        supportedAppearances: ["system", "light", "dark"],
        supportsRecording: true,
        cdp: true,
      },
      guest: { attached: false, activeTabId: null, url: null },
      callbackUrl: `http://127.0.0.1:${address.port}`,
      callbackToken: "test-token",
    }))
    expect(registered.data.accepted).toBe(true)

    // Negative control: independent Effect graphs have separate broker maps
    // unless the shared process memo map is explicitly supplied. This is the
    // exact old OXP failure mode, not a missing Desktop listener.
    const isolated = ManagedRuntime.make(AppNodeBuilder.build(BrowserHostBroker.node))
    try {
      const privateBroker = await isolated.runPromise(BrowserHostBroker.Service)
      expect(await isolated.runPromise(privateBroker.list())).toEqual([])
    } finally {
      await isolated.dispose()
    }

    await oxp.runPromise(OxpConfig.Service.use((config) =>
      Effect.gen(function* () {
        yield* config.setEnabled(true)
        yield* config.setGrant({ browser: true })
      }),
    ))
    const server = await oxp.runPromise(OxpServer.Service)
    const signal = new AbortController().signal
    const meta = { "openai/session": "browser-bridge-runtime-test" }
    const described = await server.execute(
      "capability",
      { action: "describe", namespace: "openfork", capability: "browser", focusAction: "status" },
      meta,
      signal,
    )
    expect(described.result.isError).not.toBe(true)
    const descriptor = JSON.parse((described.result.content[0] as { text: string }).text) as {
      contract: string
      capability?: { description?: string }
      inputSchema?: unknown
    }
    expect(descriptor.contract).toMatch(/^broker-v1:/)
    expect(descriptor.capability?.description).toContain("already-open tab")
    expect(descriptor.capability?.description).toContain("claim")
    expect(JSON.stringify(descriptor.inputSchema)).toContain("AUTOMATICALLY")

    const invoked = await server.execute(
      "capability",
      {
        action: "call",
        namespace: "openfork",
        capability: "browser",
        contract: descriptor.contract,
        args: { operation: "status", args: {} },
      },
      meta,
      signal,
    )
    expect(invoked.result.isError).not.toBe(true)
    expect(forwarded).toBe(1)
    expect(JSON.stringify(invoked.result)).toContain('"connected":true')
    expect(JSON.stringify(invoked.result)).toContain(knownTabId)
    expect(JSON.stringify(invoked.result)).toContain('"url":"https://example.com"')
    expect(JSON.stringify(invoked.result)).not.toContain("DO_NOT_EXPOSE")
    expect(JSON.stringify(invoked.result)).toContain("already-owned")
    expect(JSON.stringify(invoked.result)).toContain("browser.claim")

    const discovered = await server.execute(
      "capability",
      {
        action: "call",
        namespace: "openfork",
        capability: "browser",
        contract: descriptor.contract,
        args: { operation: "status", args: { includeUserTabs: false } },
      },
      meta,
      signal,
    )
    expect(discovered.result.isError).not.toBe(true)
    expect(JSON.stringify(discovered.result)).not.toContain(knownTabId)
    expect(JSON.stringify(discovered.result)).toContain("already-owned")
    expect(JSON.stringify(discovered.result)).not.toContain("DO_NOT_EXPOSE")
    expect(owner).toEqual({ kind: "user" }) // reading cannot change tab ownership

    const pressDescriptor = await server.execute(
      "capability",
      { action: "describe", namespace: "openfork", capability: "browser", focusAction: "press" },
      meta,
      signal,
    )
    const pressContract = JSON.parse((pressDescriptor.result.content[0] as { text: string }).text) as {
      contract: string
    }
    const pressInput = {
      action: "call" as const,
      namespace: "openfork" as const,
      capability: "browser",
      contract: pressContract.contract,
      args: { operation: "press", args: { tabId: knownTabId, key: "Escape" } },
    }
    const beforeClaim = await server.execute("capability", pressInput, meta, signal)
    expect(beforeClaim.result.isError).toBe(true)
    expect(forwarded).toBe(2) // denied before HTTP, not a fake page interaction

    const claimDescriptor = await server.execute(
      "capability",
      { action: "describe", namespace: "openfork", capability: "browser", focusAction: "claim" },
      meta,
      signal,
    )
    expect(claimDescriptor.result.isError).not.toBe(true)
    const claimContract = JSON.parse((claimDescriptor.result.content[0] as { text: string }).text) as {
      contract: string
    }
    const claimed = await server.execute(
      "capability",
      {
        action: "call", namespace: "openfork", capability: "browser", contract: claimContract.contract,
        args: { operation: "claim", args: { tabId: knownTabId } },
      },
      meta,
      signal,
    )
    expect(claimed.result.isError).not.toBe(true)
    expect(JSON.stringify(claimed.result)).toContain('"kind":"external"')
    expect(owner).toMatchObject({ kind: "external" })

    const pressed = await server.execute("capability", pressInput, meta, signal)
    expect(pressed.result.isError).not.toBe(true)
    expect(JSON.stringify(pressed.result)).toContain('"key":"Escape"')

    const afterClaim = await server.execute(
      "capability",
      {
        action: "call", namespace: "openfork", capability: "browser", contract: descriptor.contract,
        args: { operation: "status", args: {} },
      },
      meta,
      signal,
    )
    expect(afterClaim.result.isError).not.toBe(true)
    expect(JSON.stringify(afterClaim.result)).toContain(knownTabId)
    expect(forwarded).toBe(5)
    // Retiring the OXP consumer must not unregister a Desktop host still
    // actively owned by the served HTTP runtime.
    await oxp.dispose()
    oxpDisposed = true
    expect((await http.runPromise(httpBroker.list())).some((host) => host.status === "live")).toBe(true)
  } finally {
    await Promise.all([http.dispose(), ...(oxpDisposed ? [] : [oxp.dispose()])])
    await new Promise<void>((resolve) => callback.close(() => resolve()))
  }
})
