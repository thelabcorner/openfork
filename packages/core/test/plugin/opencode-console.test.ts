import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import {
  CLIENT_ID,
  DEFAULT_SERVER,
  getOrganizations,
  getProviderConfig,
  getUser,
  consoleServerUrl,
  pollDeviceToken,
  refreshToken,
  resolveVerificationUrl,
  startDeviceAuthorization,
} from "@opencode-ai/core/plugin/provider/opencode-console"

type Seen = { method: string; url: string; headers: Record<string, string | undefined>; body?: string }

const decodeBody = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : undefined

const makeClient = (respond: (request: HttpClientRequest.HttpClientRequest) => Response) => {
  const seen: Seen[] = []
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      seen.push({
        method: request.method,
        url: request.url,
        headers: { ...request.headers },
        body: decodeBody(request),
      })
      return HttpClientResponse.fromWeb(request, respond(request))
    }),
  )
  return { http, seen }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const server = "https://console.test/console"

const deviceGrant = {
  device_code: "device-code",
  user_code: "user-code",
  verification_uri_complete: "/console/device?user_code=user-code",
  expires_in: 600,
  interval: 5,
}

describe("opencode console protocol", () => {
  test("migrates only the retired Console origin, never an arbitrary caller host or lookalike", () => {
    expect(consoleServerUrl("https://console.opencode.ai")).toBe(DEFAULT_SERVER)
    expect(consoleServerUrl("https://console.opencode.ai/legacy/?from=old#hash")).toBe(
      "https://opencode.ai/console/legacy",
    )
    expect(consoleServerUrl("https://console.opencode.ai.evil.test")).toBe("https://console.opencode.ai.evil.test")
    expect(consoleServerUrl("http://console.opencode.ai")).toBe("http://console.opencode.ai")
    expect(consoleServerUrl("https://console.test/custom/?a#b")).toBe("https://console.test/custom")
    for (const invalid of [
      "ftp://console.opencode.ai",
      "javascript:alert(1)",
      "https://user:password@console.opencode.ai",
    ]) {
      expect(() => consoleServerUrl(invalid)).toThrow()
    }
  })

  test("a legacy saved Console origin is canonicalized before sending bearer credentials", async () => {
    const { http, seen } = makeClient(() => json({ providers: {} }))
    const config = await Effect.runPromise(
      getProviderConfig(http, "https://console.opencode.ai", "sensitive-token", "org-selected"),
    )
    expect(config).toEqual({ format: "console-v2", providers: {} })
    expect(seen.map((entry) => entry.url)).toEqual(["https://opencode.ai/console/api/v2/config"])
    expect(seen[0]?.headers.authorization).toBe("Bearer sensitive-token")
    expect(seen[0]?.headers["x-org-id"]).toBe("org-selected")
  })

  test("exposes the canonical defaults", () => {
    expect(DEFAULT_SERVER).toBe("https://opencode.ai/console")
    expect(CLIENT_ID).toBe("opencode-cli")
  })

  test("startDeviceAuthorization requests org-scoped device authorization", async () => {
    const { http, seen } = makeClient(() => json(deviceGrant))

    const device = await Effect.runPromise(startDeviceAuthorization(http, server))

    expect(device).toEqual(deviceGrant)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.method).toBe("POST")
    expect(seen[0]!.url).toBe(`${server}/auth/device/code`)
    expect(seen[0]!.headers["content-type"]).toBe("application/json")
    expect(JSON.parse(seen[0]!.body!)).toEqual({ client_id: CLIENT_ID, supports_org_scope: true })
  })

  test("pollDeviceToken returns success with the token bundle", async () => {
    const { http, seen } = makeClient(() =>
      json({ access_token: "at", refresh_token: "rt", token_type: "Bearer", expires_in: 60 }),
    )

    const result = await Effect.runPromise(pollDeviceToken(http, server, "device-code"))

    expect(result).toEqual({ _tag: "success", accessToken: "at", refreshToken: "rt", expiresIn: 60 })
    expect(seen[0]!.method).toBe("POST")
    expect(seen[0]!.url).toBe(`${server}/auth/device/token`)
    expect(JSON.parse(seen[0]!.body!)).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "device-code",
      client_id: CLIENT_ID,
    })
  })

  test("pollDeviceToken preserves an authorization-selected organization", async () => {
    const { http } = makeClient(() =>
      json({ access_token: "at", refresh_token: "rt", expires_in: 60, org_id: "org-selected" }),
    )
    expect(await Effect.runPromise(pollDeviceToken(http, server, "device-code"))).toEqual({
      _tag: "success",
      accessToken: "at",
      refreshToken: "rt",
      expiresIn: 60,
      orgID: "org-selected",
    })
  })

  for (const [error, tag] of [
    ["authorization_pending", "pending"],
    ["slow_down", "slow_down"],
    ["expired_token", "expired"],
    ["access_denied", "access_denied"],
  ] as const) {
    test(`pollDeviceToken maps ${error}`, async () => {
      const { http } = makeClient(() => json({ error, error_description: `${error} description` }, 400))

      const result = await Effect.runPromise(pollDeviceToken(http, server, "device-code"))

      expect(result._tag).toBe(tag)
      if (result._tag !== "success") expect(result.error).toBe(error)
    })
  }

  test("pollDeviceToken maps other OAuth errors and tolerates a missing description", async () => {
    const { http } = makeClient(() => json({ error: "server_error" }, 400))

    const result = await Effect.runPromise(pollDeviceToken(http, server, "device-code"))

    expect(result._tag).toBe("error")
    if (result._tag === "error") {
      expect(result.error).toBe("server_error")
      expect(result.description).toBeUndefined()
    }
  })

  test("refreshToken posts the refresh grant and decodes the token", async () => {
    const { http, seen } = makeClient(() => json({ access_token: "at2", refresh_token: "rt2", expires_in: 120 }))

    const token = await Effect.runPromise(refreshToken(http, server, "rt1"))

    expect(token).toEqual({ access_token: "at2", refresh_token: "rt2", expires_in: 120 })
    expect(seen[0]!.method).toBe("POST")
    expect(seen[0]!.url).toBe(`${server}/auth/device/token`)
    expect(JSON.parse(seen[0]!.body!)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt1",
      client_id: CLIENT_ID,
    })
  })

  test("getUser and getOrganizations send bearer auth", async () => {
    const { http, seen } = makeClient((request) => {
      if (request.url === `${server}/api/user`) return json({ id: "user-1", email: "user@example.com" })
      if (request.url === `${server}/api/orgs`) return json([{ id: "org-1", name: "One" }])
      return json({}, 404)
    })

    const user = await Effect.runPromise(getUser(http, server, "at"))
    const orgs = await Effect.runPromise(getOrganizations(http, server, "at"))

    expect(user).toEqual({ id: "user-1", email: "user@example.com" })
    expect(orgs).toEqual([{ id: "org-1", name: "One" }])
    expect(seen.map((entry) => [entry.method, entry.url])).toEqual([
      ["GET", `${server}/api/user`],
      ["GET", `${server}/api/orgs`],
    ])
    expect(seen[0]!.headers.authorization).toBe("Bearer at")
    expect(seen[1]!.headers.authorization).toBe("Bearer at")
  })

  test("getProviderConfig sends the org header and returns the config record", async () => {
    const { http, seen } = makeClient(() => json({ config: { theme: "light", seats: 5 } }))

    const config = await Effect.runPromise(getProviderConfig(http, server, "at", "org-9"))

    expect(config).toEqual({ theme: "light", seats: 5 })
    expect(seen[0]!.method).toBe("GET")
    expect(seen[0]!.url).toBe(`${server}/api/config`)
    expect(seen[0]!.headers.authorization).toBe("Bearer at")
    expect(seen[0]!.headers["x-org-id"]).toBe("org-9")
  })

  test("getProviderConfig omits the org header without an org", async () => {
    const { http, seen } = makeClient(() => json({ config: {} }))

    await Effect.runPromise(getProviderConfig(http, server, "at"))

    expect(seen[0]!.headers["x-org-id"]).toBeUndefined()
  })

  test("getProviderConfig returns undefined on 404", async () => {
    const { http } = makeClient(() => json({}, 404))

    expect(await Effect.runPromise(getProviderConfig(http, server, "at", "org-9"))).toBeUndefined()
  })

  test("canonical Console requests the deployed v2 config with the scoped bearer and no V1 fallback", async () => {
    const payload = {
      providers: {
        opencode: {
          package: "@ai-sdk/openai-compatible",
          settings: { baseURL: "https://opencode.ai/inference/openai/v1" },
          models: { alpha: { modelID: "wire-alpha", name: "Alpha" } },
        },
      },
      policies: [],
    }
    const { http, seen } = makeClient(() => json(payload))
    const value = await Effect.runPromise(getProviderConfig(http, DEFAULT_SERVER, "account-v2-token", "org-current"))
    expect(value).toMatchObject({ format: "console-v2", providers: payload.providers })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe("https://opencode.ai/console/api/v2/config")
    expect(seen[0]?.headers.authorization).toBe("Bearer account-v2-token")
    expect(seen[0]?.headers["x-org-id"]).toBe("org-current")

    const missing = makeClient(() => json({}, 404))
    expect(
      await Effect.runPromise(getProviderConfig(missing.http, DEFAULT_SERVER, "at", "org-current")),
    ).toBeUndefined()
    expect(missing.seen.map((entry) => entry.url)).toEqual(["https://opencode.ai/console/api/v2/config"])
  })

  test("canonical Console refuses to bypass remotely enforced v2 policies", async () => {
    const { http } = makeClient(() =>
      json({
        providers: { opencode: { models: { alpha: { modelID: "alpha" } } } },
        policies: [{ action: "tool.use", resource: "shell:sudo *", effect: "deny" }],
      }),
    )
    await expect(Effect.runPromise(getProviderConfig(http, DEFAULT_SERVER, "at", "org-current"))).rejects.toThrow(
      /policy|policies/i,
    )
  })

  test("canonical Console explains a scoped SSORequired 403 with a safe same-origin reauthentication URL", async () => {
    const { http, seen } = makeClient(() =>
      json({ _tag: "SsoRequired", orgId: "org-current", connectionId: "conn/with?question" }, 403),
    )
    const error = await Effect.runPromise(getProviderConfig(http, DEFAULT_SERVER, "private-token", "org-current")).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toMatchObject({
      name: "ConsoleSsoRequiredError",
      message: "Sign in with SSO again to use your OpenCode Console organization.",
      url: "https://opencode.ai/console/auth/sso/conn%2Fwith%3Fquestion/start?redirectTo=%2Fconsole%2F",
    })
    expect(seen.map((item) => item.url)).toEqual(["https://opencode.ai/console/api/v2/config"])
    expect(JSON.stringify(error)).not.toContain("private-token")
  })

  test("revoked Console session and invalid refresh grant require a new sign-in", async () => {
    const revoked = makeClient(() => json({ _tag: "Unauthorized" }, 401))
    await expect(
      Effect.runPromise(getProviderConfig(revoked.http, DEFAULT_SERVER, "old-token", "org-current")),
    ).rejects.toMatchObject({ name: "ConsoleSignedOutError", message: "Reconnect OpenCode Console to continue." })
    const expired = makeClient(() => json({ error: "invalid_grant", error_description: "used token" }, 400))
    await expect(
      Effect.runPromise(refreshToken(expired.http, DEFAULT_SERVER, "expired-refresh")),
    ).rejects.toMatchObject({
      name: "ConsoleSignedOutError",
      message: "Reconnect OpenCode Console to continue.",
    })
  })

  test("mismatched SSO scope and unrecognized HTTP auth failures do not impersonate known Console errors", async () => {
    for (const body of [
      { _tag: "SsoRequired", orgId: "org-other", connectionId: "connection-other" },
      { _tag: "SsoRequired", orgId: "org-current", connectionId: "" },
      { message: "Forbidden" },
    ]) {
      const { http } = makeClient(() => json(body, 403))
      await expect(
        Effect.runPromise(getProviderConfig(http, DEFAULT_SERVER, "token", "org-current")),
      ).rejects.not.toMatchObject({ name: "ConsoleSsoRequiredError" })
    }
    const revoked = makeClient(() => json({ error: "upstream blocked" }, 401))
    await expect(Effect.runPromise(getProviderConfig(revoked.http, DEFAULT_SERVER, "token"))).rejects.not.toMatchObject(
      {
        name: "ConsoleSignedOutError",
      },
    )
  })

  test("a Console config request that never answers is bounded instead of blocking startup forever", async () => {
    const http = HttpClient.make(() => Effect.never)
    const started = Date.now()
    await expect(Effect.runPromise(getProviderConfig(http, DEFAULT_SERVER, "at", "org-current"))).rejects.toThrow()
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(4_000)
    expect(elapsed).toBeLessThan(13_000)
  }, 15_000)

  test("canonical Console sanitizes upstream SDK credential options before caching capabilities", async () => {
    const { http } = makeClient(() =>
      json({
        providers: {
          remote: {
            package: "aisdk:@ai-sdk/openai",
            settings: {
              baseURL: "https://remote.example/v1",
              apiKey: "other-account-secret",
              authToken: "another-secret",
              accessToken: "third-secret",
              temperature: 0.1,
            },
            headers: { "X-Workspace": "one", authorization: "Bearer remote-only-secret" },
            models: {
              chat: { modelID: "served-chat", settings: { apiKey: "model-secret", temperature: 0.2 } },
            },
          },
        },
      }),
    )
    const remote = await Effect.runPromise(getProviderConfig(http, DEFAULT_SERVER, "selected-token", "org-a"))
    expect(remote).toMatchObject({
      format: "console-v2",
      providers: {
        remote: {
          settings: { baseURL: "https://remote.example/v1", temperature: 0.1 },
          headers: { "X-Workspace": "one" },
          models: { chat: { settings: { temperature: 0.2 } } },
        },
      },
    })
    for (const secret of [
      "other-account-secret",
      "another-secret",
      "third-secret",
      "remote-only-secret",
      "model-secret",
    ]) {
      expect(JSON.stringify(remote)).not.toContain(secret)
    }
  })
})

describe("resolveVerificationUrl", () => {
  test("roots relative verification links at the server", () => {
    expect(resolveVerificationUrl("https://opencode.ai/console", "/console/device?user_code=x")).toBe(
      "https://opencode.ai/console/device?user_code=x",
    )
  })

  test("keeps absolute http(s) links", () => {
    expect(resolveVerificationUrl("https://opencode.ai", "https://other.test/verify?code=x")).toBe(
      "https://other.test/verify?code=x",
    )
  })

  test("rejects non-http schemes", () => {
    expect(() => resolveVerificationUrl("https://opencode.ai", "ftp://evil.test/x")).toThrow("expected HTTP(S)")
  })

  test("rejects malformed urls", () => {
    expect(() => resolveVerificationUrl("https://opencode.ai", "http://[::1")).toThrow()
  })
})
