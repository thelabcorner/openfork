import { expect, test } from "bun:test"
import { setTimeout as sleep } from "node:timers/promises"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Effect, Layer } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { McpAuth } from "../../src/mcp/auth"
import { McpOAuthPendingProvider, McpOAuthProvider } from "../../src/mcp/oauth-provider"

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

test("MCP Google OAuth requests offline access without overriding an explicit access_type", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const redirects: string[] = []
  const provider = new McpOAuthProvider(
    "google-mcp",
    "https://mcp.example/mcp",
    {},
    {
      onRedirect: async (url) => {
        redirects.push(url.toString())
      },
    },
    auth,
  )
  await provider.redirectToAuthorization(new URL("https://accounts.google.com/o/oauth2/v2/auth?scope=docs.read"))
  await provider.redirectToAuthorization(new URL("https://accounts.google.com/o/oauth2/v2/auth?access_type=online"))
  await provider.redirectToAuthorization(new URL("https://login.example/authorize?scope=files.read"))
  expect(new URL(redirects[0]!).searchParams.get("access_type")).toBe("offline")
  expect(new URL(redirects[1]!).searchParams.get("access_type")).toBe("online")
  expect(new URL(redirects[2]!).searchParams.has("access_type")).toBe(false)
  await expect(provider.redirectToAuthorization(new URL("file:///etc/passwd"))).rejects.toThrow(/http and https/)
})

test("MCP OAuth retains requested grant scope when a token or refresh response omits scope", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "scope-mcp"
  const url = "https://mcp.example/mcp"
  const provider = new McpOAuthProvider(name, url, { scope: "fallback.scope" }, { onRedirect: async () => {} }, auth)
  await provider.redirectToAuthorization(new URL("https://login.example/authorize?scope=files.read%20files.write"))
  await provider.saveTokens({ access_token: "first", refresh_token: "rt-first", token_type: "Bearer" })
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.scope).toBe("files.read files.write")
  expect((await provider.tokens())?.scope).toBe("files.read files.write")
  await provider.saveTokens({ access_token: "second", refresh_token: "rt-second", token_type: "Bearer" })
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.scope).toBe("files.read files.write")

  // A newly connected transport has no interactive-request context; it must
  // preserve the persisted grant even when its runtime config is different.
  const refreshed = new McpOAuthProvider(name, url, { scope: "new.config.scope" }, { onRedirect: async () => {} }, auth)
  expect((await refreshed.tokens())?.scope).toBe("files.read files.write")
  await refreshed.saveTokens({ access_token: "third", refresh_token: "rt-third", token_type: "Bearer" })
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.scope).toBe("files.read files.write")
  await refreshed.tokens()
  await refreshed.saveTokens({ access_token: "fourth", token_type: "Bearer", scope: "files.read" })
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.scope).toBe("files.read")
})

test("MCP OAuth does not restore requested scope after a server explicitly grants less", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const provider = new McpOAuthProvider(
    "reduced-scope-mcp",
    "https://mcp.example/mcp",
    { scope: "files.read files.write" },
    { onRedirect: async () => {} },
    auth,
  )
  await provider.redirectToAuthorization(new URL("https://login.example/authorize?scope=files.read%20files.write"))
  await provider.saveTokens({ access_token: "initial", token_type: "Bearer", scope: "files.read" })
  await provider.tokens()
  await provider.saveTokens({ access_token: "refreshed", token_type: "Bearer" })
  expect((await Effect.runPromise(auth.get("reduced-scope-mcp")))?.tokens?.scope).toBe("files.read")
})

test("pending MCP authorization retains the requested scope until tokens are committed", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const provider = new McpOAuthPendingProvider(
    "pending-scope-mcp",
    "https://mcp.example/mcp",
    { scope: "config.scope" },
    { onRedirect: async () => {} },
    auth,
  )
  await provider.redirectToAuthorization(new URL("https://login.example/authorize?scope=requested.scope"))
  await provider.saveTokens({ access_token: "pending", token_type: "Bearer" })
  await provider.commit()
  expect((await Effect.runPromise(auth.get("pending-scope-mcp")))?.tokens?.scope).toBe("requested.scope")
})

test("an obsolete MCP OAuth provider cannot invalidate a different URL's current credentials", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "reconfigured-mcp"
  const previousURL = "https://old.example/mcp"
  const currentURL = "https://new.example/mcp"
  const stale = new McpOAuthProvider(name, previousURL, {}, { onRedirect: async () => {} }, auth)

  for (const kind of ["all", "tokens", "client"] as const) {
    await Effect.runPromise(
      auth.set(
        name,
        {
          tokens: { accessToken: "new-only", refreshToken: "new-refresh" },
          clientInfo: { clientId: "new-client" },
          oauthState: "new-state",
        },
        currentURL,
      ),
    )
    await stale.invalidateCredentials(kind)
    expect(await Effect.runPromise(auth.get(name))).toEqual({
      tokens: { accessToken: "new-only", refreshToken: "new-refresh" },
      clientInfo: { clientId: "new-client" },
      oauthState: "new-state",
      serverUrl: currentURL,
    })
  }
})

test("a stale same-URL OAuth refresh cannot overwrite or invalidate a newer token generation", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "same-url-rotating"
  const url = "https://auth.example/mcp?tenant=one"
  await Effect.runPromise(
    auth.set(
      name,
      {
        tokens: { accessToken: "at-old", refreshToken: "rt-old" },
        clientInfo: { clientId: "registered" },
      },
      url,
    ),
  )
  const first = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  const second = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  expect((await first.tokens())?.access_token).toBe("at-old")
  expect((await second.tokens())?.access_token).toBe("at-old")
  await first.saveTokens({ access_token: "at-new", refresh_token: "rt-new", token_type: "Bearer" })
  await expect(
    second.saveTokens({ access_token: "at-stale", refresh_token: "rt-stale", token_type: "Bearer" }),
  ).rejects.toThrow(/MCP.*token changed/)
  await second.invalidateCredentials("tokens")
  await second.invalidateCredentials("all")
  const entry = await Effect.runPromise(auth.get(name))
  expect(entry?.tokens).toMatchObject({ accessToken: "at-new", refreshToken: "rt-new" })
  expect(entry?.clientInfo?.clientId).toBe("registered")
  expect(entry?.serverUrl).toBe(url)
})

test("a stale same-URL dynamic client registration cannot replace or invalidate a newer registration", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "same-url-dynamic"
  const url = "https://auth.example/mcp"
  await Effect.runPromise(auth.set(name, { clientInfo: { clientId: "client-old" } }, url))
  const first = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  const second = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  expect((await first.clientInformation())?.client_id).toBe("client-old")
  expect((await second.clientInformation())?.client_id).toBe("client-old")
  await first.saveClientInformation({ client_id: "client-new", redirect_uris: [] })
  await expect(second.saveClientInformation({ client_id: "client-stale", redirect_uris: [] })).rejects.toThrow(
    /MCP.*registration changed/,
  )
  await second.invalidateCredentials("client")
  expect((await Effect.runPromise(auth.get(name)))?.clientInfo?.clientId).toBe("client-new")
})

test("two same-transport refresh completions from one observed credential cannot each overwrite the token", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "overlapping-transport"
  const url = "https://auth.example/mcp"
  await Effect.runPromise(auth.set(name, { tokens: { accessToken: "old-at", refreshToken: "old-rt" } }, url))
  const provider = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  await provider.tokens()
  await provider.tokens()
  await provider.saveTokens({ access_token: "new-at", refresh_token: "new-rt", token_type: "Bearer" })
  await expect(
    provider.saveTokens({
      access_token: "late-stale-at",
      refresh_token: "late-stale-rt",
      token_type: "Bearer",
    }),
  ).rejects.toThrow(/MCP.*token changed/)
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.accessToken).toBe("new-at")
})

test("same access token with a rotated refresh secret is still a different MCP OAuth generation", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "rotated-refresh-only"
  const url = "https://auth.example/mcp"
  await Effect.runPromise(auth.set(name, { tokens: { accessToken: "same-at", refreshToken: "rt-old" } }, url))
  const old = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  const current = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  await old.tokens()
  await current.tokens()
  await current.saveTokens({ access_token: "same-at", refresh_token: "rt-new", token_type: "Bearer" })
  await expect(
    old.saveTokens({ access_token: "same-at", refresh_token: "rt-stale", token_type: "Bearer" }),
  ).rejects.toThrow(/MCP.*token changed/)
  await old.invalidateCredentials("tokens")
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.refreshToken).toBe("rt-new")
})

test("same client ID with a rotated client secret is a different MCP registration generation", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "rotated-client-secret"
  const url = "https://auth.example/mcp"
  await Effect.runPromise(auth.set(name, { clientInfo: { clientId: "same-id", clientSecret: "cs-old" } }, url))
  const old = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  const current = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  await old.clientInformation()
  await current.clientInformation()
  await current.saveClientInformation({ client_id: "same-id", client_secret: "cs-new", redirect_uris: [] })
  await expect(
    old.saveClientInformation({ client_id: "same-id", client_secret: "cs-stale", redirect_uris: [] }),
  ).rejects.toThrow(/MCP.*registration changed/)
  await old.invalidateCredentials("client")
  expect((await Effect.runPromise(auth.get(name)))?.clientInfo?.clientSecret).toBe("cs-new")
})

test("two file-locked MCP auth service instances cannot both commit refreshes from the same generation", async () => {
  const file = authFile()
  const first = await Effect.runPromise(authService(file.fsLayer))
  const second = await Effect.runPromise(authService(file.fsLayer))
  const name = "cross-instance-rotation"
  const url = "https://mcp.example/mcp?selected=one"
  const expected = { accessToken: "before", refreshToken: "r-before" }
  await Effect.runPromise(first.set(name, { tokens: { ...expected } }, url))
  const [a, b] = await Promise.all([
    Effect.runPromise(first.updateTokensForUrl(name, { accessToken: "a", refreshToken: "r-a" }, url, expected)),
    Effect.runPromise(second.updateTokensForUrl(name, { accessToken: "b", refreshToken: "r-b" }, url, expected)),
  ])
  expect([a, b].sort()).toEqual(["saved", "stale"])
  const result = await Effect.runPromise(first.get(name))
  expect(result?.tokens).toEqual(
    a === "saved" ? { accessToken: "a", refreshToken: "r-a" } : { accessToken: "b", refreshToken: "r-b" },
  )
  expect(() => JSON.parse(file.raw())).not.toThrow()
})

test("an unobserved live MCP provider cannot seize existing credentials but may bootstrap an empty slot", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "unobserved-provider"
  const url = "https://mcp.example/mcp"
  const provider = new McpOAuthProvider(name, url, {}, { onRedirect: async () => {} }, auth)
  await Effect.runPromise(
    auth.set(
      name,
      {
        tokens: { accessToken: "prior-access", refreshToken: "prior-refresh" },
        clientInfo: { clientId: "prior-client" },
      },
      url,
    ),
  )
  await expect(provider.saveTokens({ access_token: "stale", token_type: "Bearer" })).rejects.toThrow(
    /MCP.*token changed/,
  )
  await expect(provider.saveClientInformation({ client_id: "stale-client", redirect_uris: [] })).rejects.toThrow(
    /MCP.*registration changed/,
  )
  await provider.invalidateCredentials("all")
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.accessToken).toBe("prior-access")
  await Effect.runPromise(auth.remove(name))
  await provider.saveTokens({ access_token: "fresh", token_type: "Bearer" })
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.accessToken).toBe("fresh")
})

test("a stale MCP OAuth transport cannot overwrite a newly rebound server's token or client registration", async () => {
  const file = authFile()
  const auth = await Effect.runPromise(authService(file.fsLayer))
  const name = "rebound-mcp"
  const previousURL = "https://old.example/mcp"
  const currentURL = "https://new.example/mcp"
  await Effect.runPromise(
    auth.set(
      name,
      {
        tokens: { accessToken: "new-only", refreshToken: "new-refresh" },
        clientInfo: { clientId: "new-client" },
      },
      currentURL,
    ),
  )
  const stale = new McpOAuthProvider(name, previousURL, {}, { onRedirect: async () => {} }, auth)
  await expect(stale.saveTokens({ access_token: "old-only", token_type: "Bearer" })).rejects.toThrow(
    /MCP.*server URL changed/,
  )
  await expect(stale.saveClientInformation({ client_id: "old-client", redirect_uris: [] })).rejects.toThrow(
    /MCP.*server URL changed/,
  )
  expect((await Effect.runPromise(auth.get(name)))?.tokens?.accessToken).toBe("new-only")
  expect((await Effect.runPromise(auth.get(name)))?.clientInfo?.clientId).toBe("new-client")
  expect((await Effect.runPromise(auth.get(name)))?.serverUrl).toBe(currentURL)

  const current = new McpOAuthProvider(name, currentURL, {}, { onRedirect: async () => {} }, auth)
  expect((await current.tokens())?.access_token).toBe("new-only")
  expect((await current.clientInformation())?.client_id).toBe("new-client")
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
  await provider.tokens()
  await provider.clientInformation()
  await provider.invalidateCredentials("tokens")
  expect(await Effect.runPromise(auth.get(name))).toEqual({
    clientInfo: { clientId: "valid-client" },
    oauthState: "valid-state",
    serverUrl: url,
  })

  await Effect.runPromise(auth.set(name, initial(), url))
  await provider.tokens()
  await provider.clientInformation()
  await provider.invalidateCredentials("client")
  expect(await Effect.runPromise(auth.get(name))).toEqual({
    tokens: { accessToken: "valid-token" },
    oauthState: "valid-state",
    serverUrl: url,
  })

  await Effect.runPromise(auth.set(name, initial(), url))
  await provider.tokens()
  await provider.clientInformation()
  await provider.invalidateCredentials("all")
  expect(await Effect.runPromise(auth.get(name))).toBeUndefined()

  await Effect.runPromise(auth.set(name, initial(), url))
  const differentQuery = new McpOAuthProvider(
    name,
    "https://mcp.example/mcp?account=two",
    {},
    { onRedirect: async () => {} },
    auth,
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
