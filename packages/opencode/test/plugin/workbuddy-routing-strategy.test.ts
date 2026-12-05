import { afterEach, expect, test } from "bun:test"
import { createServer, type Server } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkBuddyPlugin, setTestAccountStore, setTestBackend } from "@/plugin/workbuddy"
import { AccountVault, stableAccountIdentity, type Credential } from "@/plugin/workbuddy-accounts"
import { OpencodeProviderRoute } from "@opencode-ai/core/plugin/provider/opencode-provider-route"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  setTestBackend(undefined)
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type RoutedRequest = {
  account: string
  strategy: string | undefined
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-routing-strategy-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const vault = new AccountVault(root)
  const saved = ["A", "B"].map(
    (tag): Credential =>
      vault.save({
        path: join(root, `source-${tag}.json`),
        accessToken: `ACCESS_${tag}`,
        refreshToken: `REFRESH_${tag}`,
        domain: "www.workbuddy.ai",
        uid: `routing-strategy-${tag}`,
        enterpriseId: "",
        expiresAt: Date.now() + 60_000,
        nickname: `${tag.toLowerCase()}@example.com`,
        enrollmentEpoch: `routing-strategy-epoch-${tag}`,
      }),
  )
  setTestAccountStore(root)

  const hits: RoutedRequest[] = []
  const server: Server = createServer((req, res) => {
    if (req.url?.startsWith("/v2/chat/completions")) {
      hits.push({
        account: String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""),
        strategy: typeof req.headers["x-workbuddy-routing-strategy"] === "string"
          ? req.headers["x-workbuddy-routing-strategy"]
          : undefined,
      })
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("fake WorkBuddy backend did not bind")
  setTestBackend(`http://127.0.0.1:${address.port}`)

  const hooks = await WorkBuddyPlugin({ serverUrl: new URL("http://127.0.0.1:1") } as never)
  cleanups.push(() => hooks.dispose?.())
  const models = await hooks.provider!.models!({ id: "workbuddy", models: {} } as never, {})
  const model = models["hy4-preview"]
  if (!model) throw new Error("hy4-preview missing from passive WorkBuddy catalog")

  const accounts = saved
    .map((credential) => ({ id: stableAccountIdentity(credential), token: credential.accessToken }))
    .sort((left, right) => left.id.localeCompare(right.id))

  const request = async (input: {
    session: string
    strategy?: "adaptive" | "round-robin"
    modelID?: string
    modelHeaders?: Record<string, string>
  }) => {
    const response = await fetch(`${model.api.url}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...model.headers,
        ...input.modelHeaders,
        "x-opencode-session": input.session,
        "x-opencode-request": `main:${crypto.randomUUID()}`,
        ...(input.strategy ? { "x-workbuddy-routing-strategy": input.strategy } : {}),
      },
      body: JSON.stringify({
        model: input.modelID ?? "hy4-preview",
        stream: true,
        messages: [
          { role: "system", content: "Test" },
          { role: "user", content: "OK" },
        ],
      }),
      signal: AbortSignal.timeout(8_000),
    })
    await response.text()
    return response
  }

  return { hooks, models, model, accounts, hits, request }
}

test("shared routing maps WorkBuddy strategies while unrelated providers stay untouched", () => {
  expect(
    OpencodeProviderRoute.routingMode("workbuddy", { kind: "strategy", strategy: "round-robin" }),
  ).toBe("round-robin")
  expect(OpencodeProviderRoute.routingMode("workbuddy", { kind: "strategy" })).toBe("concentrate")
  expect(
    OpencodeProviderRoute.routingMode("anthropic", { kind: "strategy", strategy: "round-robin" }),
  ).toBe("concentrate")
  expect(OpencodeProviderRoute.freeRoutePreference("workbuddy", { kind: "strategy" })).toBe("account-first")
  expect(OpencodeProviderRoute.freeRoutePreference("opencode-go", { kind: "strategy" })).toBe("account-first")
  expect(OpencodeProviderRoute.freeRoutePreference("anthropic", { kind: "strategy" })).toBe(
    "public-first-for-free",
  )
})

test("execution honors Round Robin across fresh sessions and keeps each Session sticky", async () => {
  const fixture = await setup()
  const [firstAccount, secondAccount] = fixture.accounts
  if (!firstAccount || !secondAccount) throw new Error("two accounts were not enrolled")

  const first = await fixture.request({ session: "ses-rr-a", strategy: "round-robin" })
  const second = await fixture.request({ session: "ses-rr-b", strategy: "round-robin" })
  const repeat = await fixture.request({ session: "ses-rr-a", strategy: "round-robin" })

  expect(first.status).toBe(200)
  expect(second.status).toBe(200)
  expect(repeat.status).toBe(200)
  expect(fixture.hits.map((hit) => hit.account)).toEqual([
    firstAccount.token,
    secondAccount.token,
    firstAccount.token,
  ])
  // Round Robin is an internal OpenFork routing hint. It must never leak to
  // the upstream Tencent request; the observed rotation is the execution proof.
  expect(fixture.hits.every((hit) => hit.strategy === undefined)).toBe(true)
})

test("an explicit WorkBuddy account pin wins over a strategy and never becomes a strategy", async () => {
  const fixture = await setup()
  const [firstAccount, secondAccount] = fixture.accounts
  if (!firstAccount || !secondAccount) throw new Error("two accounts were not enrolled")
  const pinnedModel = fixture.models[`hy4-preview@${secondAccount.id}`]
  if (!pinnedModel) throw new Error("account-qualified WorkBuddy model missing")

  const pinned = await fixture.request({
    session: "ses-pin",
    strategy: "round-robin",
    modelID: pinnedModel.id,
    modelHeaders: pinnedModel.headers,
  })
  // A bare follow-up without a strategy keeps the explicit pin.
  const sticky = await fixture.request({ session: "ses-pin" })
  // The pin updated the cursor, so the next fresh Session rotates after it,
  // proving the pin did not silently pin the strategy itself.
  const nextSession = await fixture.request({ session: "ses-next", strategy: "round-robin" })

  expect(pinned.status).toBe(200)
  expect(sticky.status).toBe(200)
  expect(nextSession.status).toBe(200)
  expect(fixture.hits.map((hit) => hit.account)).toEqual([
    secondAccount.token,
    secondAccount.token,
    firstAccount.token,
  ])
})

test("chat.headers projects a persisted WorkBuddy strategy for the loopback transport", async () => {
  const fixture = await setup()
  const output: { headers: Record<string, string> } = { headers: {} }
  await fixture.hooks["chat.headers"]!(
    {
      sessionID: "ses-header",
      agent: "build",
      model: fixture.model as never,
      provider: {} as never,
      message: {
        model: { routeIntent: { kind: "strategy", strategy: "round-robin" } },
      } as never,
    },
    output,
  )
  expect(output.headers["x-workbuddy-routing-strategy"]).toBe("round-robin")

  const adaptive: { headers: Record<string, string> } = { headers: {} }
  await fixture.hooks["chat.headers"]!(
    {
      sessionID: "ses-header",
      agent: "build",
      model: fixture.model as never,
      provider: {} as never,
      message: {
        model: { routeIntent: { kind: "strategy" } },
      } as never,
    },
    adaptive,
  )
  expect(adaptive.headers["x-workbuddy-routing-strategy"]).toBe("adaptive")

  const pinned: { headers: Record<string, string> } = { headers: {} }
  await fixture.hooks["chat.headers"]!(
    {
      sessionID: "ses-header",
      agent: "build",
      model: fixture.model as never,
      provider: {} as never,
      message: {
        model: { routeIntent: { kind: "account", accountID: "wb-account", pin: "hard" } },
      } as never,
    },
    pinned,
  )
  expect(pinned.headers["x-workbuddy-routing-strategy"]).toBeUndefined()
})
