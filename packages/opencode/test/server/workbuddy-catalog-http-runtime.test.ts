import { afterEach, expect, test } from "bun:test"
import { Server } from "@/server/server"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

test("HTTP runtime demands an explicit directory and returns a typed WorkBuddy refresh envelope", async () => {
  await using tmp = await tmpdir({ config: { formatter: false, lsp: false } })
  const base = "http://test/provider/workbuddy/catalog/refresh"

  const missing = await Server.Default().app.fetch(new Request(base, { method: "POST" }))
  expect(missing.status).toBe(400)

  const relative = await Server.Default().app.fetch(new Request(base + "?directory=relative", { method: "POST" }))
  expect(relative.status).toBe(400)

  const response = await Server.Default().app.fetch(new Request(
    base + "?directory=" + encodeURIComponent(tmp.path),
    { method: "POST" },
  ))
  expect(response.status).toBe(200)
  const body = (await response.json()) as Record<string, unknown>
  expect(body.providerID).toBe("workbuddy")
  expect(typeof body.status).toBe("string")
  expect(["unavailable", "fresh", "cached", "failed", "retry-after"]).toContain(body.status as string)
  expect(typeof body.modelCount).toBe("number")
  const diagnostics = body.diagnostics as Record<string, unknown>
  expect(typeof diagnostics.checkedAccounts).toBe("number")
  expect(typeof diagnostics.cachedEnterpriseAccounts).toBe("number")
  expect(diagnostics.global).toBeDefined()
  expect(diagnostics.enterprise).toBeDefined()
  // No source credentials or remote payload are part of the public envelope.
  expect(JSON.stringify(body)).not.toContain("accessToken")
  expect(JSON.stringify(body)).not.toContain("refreshToken")

  const unrelated = await Server.Default().app.fetch(new Request(
    "http://test/provider/anthropic/catalog/refresh?directory=" + encodeURIComponent(tmp.path),
    { method: "POST" },
  ))
  expect(unrelated.status).toBe(200)
  expect(await unrelated.json()).toMatchObject({
    providerID: "anthropic", status: "unavailable", modelCount: 0,
  })
})
