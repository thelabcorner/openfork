import { expect, test } from "bun:test"
import { setTimeout as sleep } from "node:timers/promises"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Effect, Layer } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { McpAuth } from "../../src/mcp/auth"
import { McpOAuthProvider } from "../../src/mcp/oauth-provider"

function authFile() {
  let raw = ""
  let activeWrites = 0
  let sawOverlap = false

  const fsLayer = Layer.effect(
    FSUtil.Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service

      return FSUtil.Service.of({
        ...fs,
        readJson: (file) =>
          file.endsWith("mcp-auth.json")
            ? Effect.try({
                try: () => {
                  if (!raw) throw new Error("mcp-auth.json missing")
                  return JSON.parse(raw)
                },
                catch: (cause) => new FSUtil.FileSystemError({ method: "readJson", cause }),
              })
            : fs.readJson(file),
        writeJson: (file, value, mode) =>
          file.endsWith("mcp-auth.json")
            ? Effect.promise(async () => {
                activeWrites++
                sawOverlap = sawOverlap || activeWrites > 1
                raw = ""
                await sleep(10)
                const next = JSON.stringify(value, null, 2)
                raw = sawOverlap ? `${next}\n}` : next
                activeWrites--
              })
            : fs.writeJson(file, value, mode),
      })
    }),
  ).pipe(Layer.provide(AppNodeBuilder.build(FSUtil.node)))

  return { fsLayer, raw: () => raw }
}

function authService(fsLayer: Layer.Layer<FSUtil.Service>) {
  return McpAuth.Service.use((auth) => Effect.succeed(auth)).pipe(
    Effect.provide(AppNodeBuilder.build(McpAuth.node, [[FSUtil.node, fsLayer]])),
  )
}

test("an obsolete MCP OAuth provider cannot invalidate a different URL's current credentials", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "reconfigured-mcp"
  const previousURL = "https://old.example/mcp"
  const currentURL = "https://new.example/mcp"
  const stale = new McpOAuthProvider(name, previousURL, {}, { onRedirect: async () => {} }, auth)

  for (const kind of ["all", "tokens", "client"] as const) {
    await Effect.runPromise(auth.set(name, {
      tokens: { accessToken: "new-only", refreshToken: "new-refresh" },
      clientInfo: { clientId: "new-client" },
      oauthState: "new-state",
    }, currentURL))
    await stale.invalidateCredentials(kind)
    expect(await Effect.runPromise(auth.get(name))).toEqual({
      tokens: { accessToken: "new-only", refreshToken: "new-refresh" },
      clientInfo: { clientId: "new-client" },
      oauthState: "new-state",
      serverUrl: currentURL,
    })
  }
})

test("a stale MCP OAuth transport cannot overwrite a newly rebound server's token or client registration", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "rebound-mcp"
  const previousURL = "https://old.example/mcp"
  const currentURL = "https://new.example/mcp"
  await Effect.runPromise(auth.set(name, {
    tokens: { accessToken: "new-only", refreshToken: "new-refresh" },
    clientInfo: { clientId: "new-client" },
  }, currentURL))
  const stale = new McpOAuthProvider(name, previousURL, {}, { onRedirect: async () => {} }, auth)
  await expect(stale.saveTokens({ access_token: "old-only", token_type: "Bearer" })).rejects.toThrow(/MCP.*server URL changed/)
  await expect(stale.saveClientInformation({ client_id: "old-client", redirect_uris: [] })).rejects.toThrow(/MCP.*server URL changed/)
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.accessToken).toBe("new-only")
  expect((await Effect.runPromise(auth.get(name)))?.clientInfo?.clientId).toBe("new-client")
  expect((await Effect.runPromise(auth.get(name)))?.serverUrl).toBe(currentURL)

  const current = new McpOAuthProvider(name, currentURL, {}, { onRedirect: async () => {} }, auth)
  await current.saveTokens({ access_token: "rotated-token", token_type: "Bearer", refresh_token: "rotated-refresh" })
  await current.saveClientInformation({ client_id: "rotated-client", redirect_uris: [] })
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.accessToken).toBe("rotated-token")
  expect((await Effect.runPromise(auth.get(name)))?.clientInfo?.clientId).toBe("rotated-client")
})

test("MCP OAuth invalidation keeps other credential fields and is limited to its bound URL", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "connected-mcp"
  const url = "https://mcp.example/mcp?account=one"
  const provider = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  const initial = () => ({
    tokens: { accessToken: "valid-token" },
    clientInfo: { clientId: "valid-client" },
    oauthState: "valid-state",
  })

  await Effect.runPromise(auth.set(name, initial(), url))
  await provider.invalidateCredentials("tokens")
  expect(await Effect.runPromise(auth.get(name))).toEqual({
    clientInfo: { clientId: "valid-client" }, oauthState: "valid-state", serverUrl: url,
  })

  await Effect.runPromise(auth.set(name, initial(), url))
  await provider.invalidateCredentials("client")
  expect(await Effect.runPromise(auth.get(name))).toEqual({
    tokens: { accessToken: "valid-token" }, oauthState: "valid-state", serverUrl: url,
  })

  await Effect.runPromise(auth.set(name, initial(), url))
  await provider.invalidateCredentials("all")
  expect(await Effect.runPromise(auth.get(name))).toBeUndefined()

  await Effect.runPromise(auth.set(name, initial(), url))
  const differentQuery = new McpOAuthProvider(
    name, "https://mcp.example/mcp?account=two", {}, { onRedirect: async () => {} }, auth,
  )
  await differentQuery.invalidateCredentials("all")
  expect((await Effect.runPromise(auth.get(name)))?.serverUrl).toBe(url)
})

test("serializes concurrent auth file updates across service instances", async () => {
  const file = authFile()

  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* authService(file.fsLayer)
      const second = yield* authService(file.fsLayer)

      yield* Effect.all(
        [
          first.updateTokens("posthog", { accessToken: "access-token" }, "https://mcp.posthog.com/mcp"),
          second.updateClientInfo("posthog", { clientId: "client-id" }, "https://mcp.posthog.com/mcp"),
        ],
        { concurrency: "unbounded" },
      )

      const entry = yield* first.get("posthog")
      expect(entry?.tokens?.accessToken).toBe("access-token")
      expect(entry?.clientInfo?.clientId).toBe("client-id")
      expect(entry?.serverUrl).toBe("https://mcp.posthog.com/mcp")
      expect(() => JSON.parse(file.raw())).not.toThrow()
    }),
  )
})
