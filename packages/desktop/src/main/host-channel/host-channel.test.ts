import { describe, expect, test } from "bun:test"
import * as http from "node:http"
import {
  HOST_CHANNEL_CAPABILITIES,
  HOST_CHANNEL_ROUTES,
  HostChannelError,
  hostChannelIsBootstrapFree,
  hostChannelLane,
  negotiateHostChannel,
  parseHostChannelInput,
  projectRuntimeDescriptor,
  type HostChannelAuthority,
  type HostChannelOp,
} from "./host-channel-protocol"
import { createHostChannel, hostChannelRequiredCapability, type HostChannelOptions } from "./host-channel"

const BASIC = `Basic ${Buffer.from("opencode:hunter2").toString("base64")}`

/** Realistic `GET /global/health` payload, including the privileged path block. */
const HEALTH = {
  healthy: true,
  version: "1.18.34",
  path: {
    home: "C:/Users/slooshied/AppData/Roaming/opencode",
    state: "C:/Users/slooshied/AppData/Local/opencode",
    config: "C:/Users/slooshied/.config/opencode",
    worktree: "C:/Users/slooshied/WebstormProjects",
    directory: "C:/Users/slooshied/WebstormProjects",
  },
}

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string }

function startRuntime(handler: (seen: Seen) => { status?: number; body?: unknown } = () => ({})) {
  const seen: Seen[] = []
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const record: Seen = {
        method: request.method ?? "",
        path: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }
      seen.push(record)
      const result = handler(record)
      const status = result.status ?? 200
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(result.body === undefined ? { ok: true } : result.body))
    })
  })
  return new Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      resolve({
        url: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

function harness(
  overrides: Partial<HostChannelOptions> & { url?: string; generation?: number } = {},
): HostChannelOptions & { url: string; generation: number } {
  const { url = "http://127.0.0.1:4096", generation = 7, ...rest } = overrides
  let current = generation
  const authority = (): HostChannelAuthority | null => ({ generation: current, url, authorization: BASIC })
  return {
    url,
    generation,
    authority,
    lifecycle: {
      status: () => ({ state: "ready", generation: current }),
      ensureStarted: async () => ({ ready: true, generation: current }),
      stop: async () => ({ generation: current }),
      restart: async () => ({ generation: ++current }),
    },
    // Real transport by default: these tests assert what the runtime actually
    // received, so a canned response would prove nothing.
    fetch: async (url, init) => await globalThis.fetch(url, init),
    ...rest,
  } as HostChannelOptions & { url: string; generation: number }
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toBeInstanceOf(HostChannelError)
  try {
    await promise
  } catch (error) {
    expect((error as HostChannelError).code).toBe(code)
  }
}

describe("host channel operation vocabulary", () => {
  test("is finite: no caller-supplied url, method, header, or body exists on the surface", async () => {
    const options = harness()
    const channel = createHostChannel(options)

    // Every accepted input is a declared key of that operation's schema.
    for (const op of Object.keys(HOST_CHANNEL_ROUTES) as Array<keyof typeof HOST_CHANNEL_ROUTES>) {
      expect(parseHostChannelInput(op, { url: "http://evil.test", method: "DELETE", headers: {} }).ok).toBe(false)
    }

    // There is no proxy entry point to reach with a URL.
    await expectCode(channel.request("request" as HostChannelOp, { url: "http://127.0.0.1:4096/session" }), "unknown-operation")
    await expectCode(channel.request("runtime.fetch" as HostChannelOp), "unknown-operation")
    expect(Object.values(HOST_CHANNEL_ROUTES).every((route) => typeof route.path === "function")).toBe(true)
  })

  test("classifies admission and urgent lanes, and keeps cheap process reads bootstrap-free", () => {
    expect(hostChannelLane("messages.send")).toBe("admission")
    expect(hostChannelLane("sessions.create")).toBe("admission")
    for (const op of [
      "messages.abort",
      "permissions.reply",
      "questions.reply",
      "runtime.describe",
      "runtime.status",
    ] as const)
      expect(hostChannelLane(op)).toBe("urgent")

    // spec sec. 14.8: a cheap global/status/health probe must not construct a
    // workspace instance.
    for (const op of ["runtime.describe", "runtime.capabilities", "runtime.status", "events.subscribe"] as const)
      expect(hostChannelIsBootstrapFree(op)).toBe(true)
    for (const op of ["sessions.create", "messages.send", "messages.get"] as const)
      expect(hostChannelIsBootstrapFree(op)).toBe(false)
  })

  test("every gated operation carries a capability requirement", () => {
    const ungated = new Set(["runtime.describe", "runtime.capabilities", "runtime.status"])
    for (const op of Object.keys(HOST_CHANNEL_ROUTES) as Array<keyof typeof HOST_CHANNEL_ROUTES>) {
      const required = hostChannelRequiredCapability(op)
      if (ungated.has(op)) expect(required).toBeUndefined()
      else expect(HOST_CHANNEL_CAPABILITIES).toContain(required as never)
    }
  })

  test("refuses an empty sessions list, which would suppress the whole event stream", () => {
    // `POST /global/event/interest` requires a concrete session set and suppresses
    // everything outside it. `[]` is "interested in nothing", not "no filter", so
    // forwarding a caller's "no filter" reading would blind every session silently.
    expect(parseHostChannelInput("events.subscribe", { subscriber: "sub_1", sessions: [] }).ok).toBe(false)
    expect(parseHostChannelInput("events.subscribe", { subscriber: "sub_1", sessions: ["ses_1"] }).ok).toBe(true)
    // Omitting `sessions` entirely stays legal; pass-through is the connection's job.
    expect(parseHostChannelInput("events.subscribe", { subscriber: "sub_1" }).ok).toBe(true)
  })

  test("rejects unknown input keys and path-shaped identifiers before any dispatch", () => {
    expect(parseHostChannelInput("messages.send", { sessionID: "ses_1", nope: 1 }).ok).toBe(false)
    expect(parseHostChannelInput("messages.send", { sessionID: "../../etc/passwd" }).ok).toBe(false)
    expect(parseHostChannelInput("messages.send", { sessionID: "ses_1/../ses_2" }).ok).toBe(false)
    expect(parseHostChannelInput("sessions.get", { sessionID: "ses_1?x=1" }).ok).toBe(false)
    expect(parseHostChannelInput("messages.abort", { sessionID: "ses_1" }).ok).toBe(true)
  })
})

describe("host channel authority boundary", () => {
  test("descriptor drops the privileged path block the runtime actually returns", () => {
    const descriptor = projectRuntimeDescriptor({ healthy: HEALTH.healthy, version: HEALTH.version })
    expect(descriptor).toEqual({
      hostChannelProtocol: 1,
      openForkRuntimeVersion: "1.18.34",
      runtimeBuild: "1.18.34",
      capabilities: [],
    })
    expect(JSON.stringify(descriptor)).not.toContain("AppData")
    expect(JSON.stringify(descriptor)).not.toContain("127.0.0.1")
  })

  test("fails closed when a runtime inlines an origin or credential into its identity", () => {
    expect(projectRuntimeDescriptor({ healthy: true, version: "http://127.0.0.1:4096/v1" })).toBeUndefined()
    expect(projectRuntimeDescriptor({ healthy: true, version: "1.0 Basic YWJjOmRlZg==" })).toBeUndefined()
    expect(projectRuntimeDescriptor({ healthy: false, version: "1.18.34" })).toBeUndefined()
    expect(projectRuntimeDescriptor({ healthy: true })).toBeUndefined()
  })

  test("a runtime error cannot reflect loopback authority or a credential back out", async () => {
    const runtime = await startRuntime(() => ({
      status: 500,
      body: { error: "connect ECONNREFUSED http://127.0.0.1:4096/mcp/abc Authorization: Basic b3BlbmNvZGU6aHVudGVyMg==" },
    }))
    try {
      const channel = createHostChannel(harness({ url: runtime.url }))
      try {
        await channel.request("runtime.describe")
        throw new Error("expected a typed runtime failure")
      } catch (error) {
        expect((error as HostChannelError).code).toBe("runtime-error")
        expect((error as HostChannelError).message).not.toContain("127.0.0.1")
        expect((error as HostChannelError).message).not.toContain("hunter2")
        expect((error as HostChannelError).message).not.toContain("Basic")
        expect((error as HostChannelError).message).toContain("[redacted")
      }
    } finally {
      await runtime.close()
    }
  })

  test("refuses a non-loopback authority and a non-Basic credential", async () => {
    const remote = createHostChannel(harness({ url: "http://example.test:4096" }))
    await expectCode(remote.request("runtime.describe"), "internal")
    const bearer = createHostChannel(harness({ authority: () => ({ generation: 1, url: "http://127.0.0.1:4096", authorization: "Bearer abc" }) }))
    await expectCode(bearer.request("runtime.describe"), "internal")
  })

  test("the credential never appears in a dispatched path, query, or body", async () => {
    const runtime = await startRuntime((seen) => (seen.path === "/global/health" ? { body: HEALTH } : { body: { ok: true } }))
    try {
      const channel = createHostChannel(harness({ url: runtime.url }))
      await channel.refresh()
      await channel.request("messages.send", { sessionID: "ses_1", parts: [{ type: "text", text: "hi" }] })
      const record = runtime.seen.at(-1)!
      expect(`${record.path}${record.body}`).not.toContain("hunter2")
      expect(record.headers.authorization).toBe(BASIC)
      expect(record.path).toBe("/session/ses_1/prompt_async")
      expect(JSON.parse(record.body)).toEqual({ parts: [{ type: "text", text: "hi" }] })
    } finally {
      await runtime.close()
    }
  })
})

describe("host channel negotiation", () => {
  test("is deterministic and refuses rather than downgrading", () => {
    const mismatch = negotiateHostChannel({ hostChannelProtocol: 2, openForkRuntimeVersion: "1", runtimeBuild: "1", capabilities: [] })
    expect(mismatch).toMatchObject({ ok: false, reason: "protocol-mismatch" })

    const descriptor = {
      hostChannelProtocol: 1,
      openForkRuntimeVersion: "1.18.34",
      runtimeBuild: "1.18.34",
      capabilities: ["local.sessions"],
    }
    const missing = negotiateHostChannel(descriptor, ["local.events.v1", "local.permissions.v1", "local.events.v1"])
    expect(missing).toMatchObject({ ok: false, reason: "capability-missing" })
    if (!missing.ok) expect(missing.missing).toEqual(["local.events.v1", "local.permissions.v1"])

    expect(negotiateHostChannel(descriptor, ["local.sessions"])).toMatchObject({ ok: true })
    expect(negotiateHostChannel(descriptor, ["local.sessions.v9"])).toMatchObject({ ok: false, reason: "capability-missing" })
  })

  test("advertises only capabilities the channel can actually service", async () => {
    const runtime = await startRuntime(() => ({ body: HEALTH }))
    try {
      const channel = createHostChannel(harness({ url: runtime.url }))
      const descriptor = await channel.refresh()
      // No tool registry wired, so tool bridging must not be advertised.
      expect(descriptor?.capabilities).toEqual(["local.sessions", "local.events.v1", "local.permissions.v1"])
      expect(descriptor?.capabilities).not.toContain("local.presgen-tools.v1")
    } finally {
      await runtime.close()
    }
  })

  test("a gated operation is refused before negotiation and after a mismatch", async () => {
    const unnegotiated = createHostChannel(harness())
    await expectCode(unnegotiated.request("messages.send", { sessionID: "ses_1" }), "incompatible-runtime")
    expect(unnegotiated.describe()).toBeNull()

    const runtime = await startRuntime(() => ({ body: { healthy: false, version: "1.18.34" } }))
    try {
      const channel = createHostChannel(
        harness({ url: runtime.url, requiredCapabilities: ["local.permissions.v1"] }),
      )
      expect(await channel.refresh()).toBeNull()
      expect(channel.negotiation()?.ok).toBe(false)
      await expectCode(channel.request("messages.send", { sessionID: "ses_1" }), "incompatible-runtime")
      // Bootstrap-free reads are explicitly ungated: a host must still be able to
      // observe runtime health after a failed negotiation.
      expect(await channel.request("runtime.describe")).toEqual({ healthy: false, version: "1.18.34" })
      expect(runtime.seen.map((record) => record.path)).toContain("/global/health")
    } finally {
      await runtime.close()
    }
  })

  test("denies a capability the channel does not implement", async () => {
    const runtime = await startRuntime(() => ({ body: HEALTH }))
    try {
      const channel = createHostChannel(harness({ url: runtime.url }))
      await channel.refresh()
      // runtime.* needs no capability; the tool capability is only claimed with handlers.
      const upstream = await channel.dispatchUpstream({
        channel: 1,
        kind: "tool",
        generation: 7,
        envelope: {
          v: 1,
          id: "req_1",
          op: "presgen.document.apply",
          payload: {},
          provenance: { logicalSessionId: "ls_1", executionPlane: "local", requestId: "req_1" },
        },
      })
      expect(upstream).toMatchObject({ ok: true, reply: { ok: false, error: { code: "capability_denied" } } })
    } finally {
      await runtime.close()
    }
  })
})

describe("host channel generation fencing", () => {
  test("rejects a response from a generation that was replaced in flight", async () => {
    let authority: HostChannelAuthority | null = { generation: 1, url: "http://127.0.0.1:4096", authorization: BASIC }
    const channel = createHostChannel(
      harness({
        authority: () => authority,
        fetch: async () => {
          authority = { generation: 2, url: "http://127.0.0.1:4096", authorization: BASIC }
          return new Response(JSON.stringify(HEALTH), { headers: { "content-type": "application/json" } })
        },
      }),
    )
    await expectCode(channel.request("runtime.describe"), "stale-generation")
  })

  test("stops honouring operations once the runtime is stopped", async () => {
    const channel = createHostChannel(harness())
    await channel.request("lifecycle.ensureStarted")
    await channel.request("lifecycle.stop")
    await expectCode(channel.request("messages.send", { sessionID: "ses_1" }), "incompatible-runtime")
    expect(channel.status().state).toBe("ready")
  })

  test("lifecycle operations are answered by the host and never proxied", async () => {
    const runtime = await startRuntime(() => ({ body: HEALTH }))
    try {
      const channel = createHostChannel(harness({ url: runtime.url }))
      const before = runtime.seen.length
      expect(await channel.request("lifecycle.status")).toEqual({ state: "ready", generation: 7 })
      expect(await channel.request("lifecycle.restart")).toEqual({ generation: 8 })
      // Only the post-restart refresh touched the runtime, never the lifecycle calls.
      expect(runtime.seen.length).toBe(before + 1)
      expect(runtime.seen.at(-1)?.path).toBe("/global/health")
      expect(channel.generation()).toBe(8)
    } finally {
      await runtime.close()
    }
  })
})

describe("host channel transport over a real loopback runtime", () => {
  test("round-trips the bounded op set and splits the lanes", async () => {
    const runtime = await startRuntime((seen) => {
      if (seen.path.startsWith("/global/health")) return { body: HEALTH }
      if (seen.path === "/global/event/interest") return { body: { updated: true, generation: 3 } }
      if (seen.path.startsWith("/session/ses_1/message")) return { body: [{ id: "msg_1" }] }
      return { body: { ok: true } }
    })
    try {
      const admission = Promise.withResolvers<Response>()
      let admissionEntered = false
      const channel = createHostChannel(
        harness({
          url: runtime.url,
          fetch: (url, init) =>
            url.pathname === "/session/ses_1/prompt_async"
              ? (admissionEntered = true, admission.promise)
              : globalThis.fetch(url, init),
          fetchAdmission: async () => {
            admissionEntered = true
            return admission.promise
          },
        }),
      )
      await channel.refresh()

      const stalled = channel.request("messages.send", { sessionID: "ses_1", parts: [] })
      await Promise.resolve()
      expect(admissionEntered).toBe(true)

      // Urgent work completes while admission is still stalled.
      const urgent = await channel.request("messages.abort", { sessionID: "ses_1" })
      expect(urgent).toEqual({ ok: true })
      expect(await channel.request("events.subscribe", { subscriber: "sub_1" })).toEqual({ updated: true, generation: 3 })
      expect(await channel.request("messages.get", { sessionID: "ses_1", limit: 5 })).toEqual([{ id: "msg_1" }])

      admission.resolve(new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } }))
      await stalled

      const interest = runtime.seen.find((record) => record.path === "/global/event/interest")!
      expect(interest.headers["content-type"]).toBe("application/json")
      expect(JSON.parse(interest.body)).toEqual({ subscriber: "sub_1" })
      const read = runtime.seen.find((record) => record.path.startsWith("/session/ses_1/message"))!
      expect(read.path).toBe("/session/ses_1/message?limit=5")
    } finally {
      await runtime.close()
    }
  })

  test("encodes the host-owned workspace location header instead of the query string", async () => {
    const runtime = await startRuntime((seen) => (seen.path === "/global/health" ? { body: HEALTH } : { body: { ok: true } }))
    try {
      const channel = createHostChannel(harness({ url: runtime.url }))
      await channel.refresh()
      await channel.request("messages.send", {
        sessionID: "ses_1",
        directory: "C:/Users/slooshied/WebstormProjects/demo",
        parts: [],
      })
      const record = runtime.seen.at(-1)!
      expect(record.headers["x-opencode-directory"]).toBe(
        encodeURIComponent("C:/Users/slooshied/WebstormProjects/demo"),
      )
      expect(record.path).toBe("/session/ses_1/prompt_async")
      expect(record.body).not.toContain("WebstormProjects")
    } finally {
      await runtime.close()
    }
  })

  test("forwards the host instance pin and refuses an oversized runtime response", async () => {
    const runtime = await startRuntime((seen) =>
      seen.path === "/global/health"
        ? { body: HEALTH }
        : seen.path.startsWith("/session/ses_1/message")
          ? { body: { blob: "x".repeat(9 * 1024 * 1024) } }
          : { body: { ok: true } },
    )
    try {
      const channel = createHostChannel(harness({ url: runtime.url, instanceID: () => "inst_abc" }))
      await channel.refresh()
      await channel.request("runtime.status")
      expect(runtime.seen.at(-1)?.headers["x-opencode-expect-instance"]).toBe("inst_abc")
      await expectCode(channel.request("messages.get", { sessionID: "ses_1" }), "payload-too-large")
    } finally {
      await runtime.close()
    }
  })

  test("reports an unhealthy runtime as a descriptor failure, never as a usable channel", async () => {
    const runtime = await startRuntime(() => ({ status: 503, body: { healthy: false } }))
    try {
      const channel = createHostChannel(harness({ url: runtime.url }))
      expect(await channel.refresh()).toBeNull()
      expect(channel.describe()).toBeNull()
    } finally {
      await runtime.close()
    }
  })
})