import { base64Encode } from "@opencode-ai/core/util/encode"
import { expect, test, type Page, type Route } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const directory = "C:/OpenCode/RevisionNavigation"
const projectID = "proj_revision_navigation"
const sessions = [
  { id: "ses_revision_a", title: "Revision session A" },
  { id: "ses_revision_b", title: "Revision session B" },
]
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const href = (id: string) => `/server/${base64Encode(server)}/session/${id}`
const key = (id: string) => `session:${id}`
const headers = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
}
const json = (route: Route, value: unknown) => route.fulfill({ json: value, headers })
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
type RevisionRequest = {
  prompt: string
  sessionID: string
  operationID: string
  target: { kind: "prompt"; key: string; sourceFingerprint: string }
}

test.use({ viewport: { width: 1440, height: 900 } })

test("revises two sessions independently and recovers the original completed draft after tab navigation", async ({ page }) => {
  const calls: RevisionRequest[] = []
  const cancellations: unknown[] = []
  const gates = new Map(sessions.map(({ id }) => [id, gate()]))
  const running = new Map<string, RevisionRequest>()
  const artifacts = new Map<string, Record<string, unknown>>()
  const consumed: string[] = []
  await mockOpenCodeServer(page, {
    directory,
    project: { id: projectID, worktree: directory, vcs: "git", name: "revision-navigation",
      time: { created: 1700000000000, updated: 1700000000000 }, sandboxes: [] },
    provider: {
      all: [{ id: "opencode", name: "OpenCode", models: {
        "claude-opus-4-6": { id: "claude-opus-4-6", name: "Claude Opus 4.6", limit: { context: 200_000 } },
      } }],
      connected: ["opencode"], default: { providerID: "opencode", modelID: "claude-opus-4-6" },
    },
    sessions: sessions.map(({ id, title }, index) => ({
      id, title, slug: id, directory, projectID, version: "dev",
      time: { created: 1700000000000 + index, updated: 1700000000000 + index },
    })),
    pageMessages: () => ({ items: [] }),
    persistentEvents: true, strictBackendPort: true,
  })
  await page.route((url) => url.origin === server && (url.pathname.startsWith("/prompt/revise") ||
    url.pathname.startsWith("/revision-draft/")), async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers })
    if (url.pathname === "/prompt/revise" && request.method() === "POST") {
      const body = request.postDataJSON() as RevisionRequest
      calls.push(body)
      running.set(body.target.key, body)
      await gates.get(body.sessionID)!.promise
      const artifact = {
        id: `artifact-${body.sessionID}`, directory, kind: "prompt", purpose: "prompt",
        key: body.target.key, sourceFingerprint: body.target.sourceFingerprint,
        prompt: `Revised ${body.prompt}`, references: [], timeCreated: Date.now(),
      }
      artifacts.set(body.target.key, artifact)
      running.delete(body.target.key)
      return json(route, { type: "revision", prompt: artifact.prompt, references: [], tools: [], rounds: 1, artifactID: artifact.id })
    }
    if (url.pathname === "/prompt/revise/run") {
      const body = running.get(url.searchParams.get("key") ?? "")
      return json(route, body ? { state: "running", sourceFingerprint: body.target.sourceFingerprint, operationID: body.operationID, startedAt: 1 } : null)
    }
    if (url.pathname === "/prompt/revise/progress") return json(route, {
      operationID: url.searchParams.get("operationID"), percent: 42, updatedAt: 1,
    })
    if (url.pathname === "/prompt/revise/cancel") {
      cancellations.push(request.postDataJSON())
      return json(route, true)
    }
    if (url.pathname === "/revision-draft/recover")
      return json(route, artifacts.get(request.postDataJSON().key) ?? null)
    if (url.pathname === "/revision-draft/consume") {
      const id = request.postDataJSON().id as string
      consumed.push(id)
      for (const [target, artifact] of artifacts) if (artifact.id === id) artifacts.delete(target)
      return route.fulfill({ status: 204, headers })
    }
    return route.fallback()
  })
  await page.addInitScript(({ directory, server, dirBase64, ids }) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("opencode.global.dat:server", JSON.stringify({
      projects: { local: [{ worktree: directory, expanded: true }] },
      lastProject: { local: directory },
    }))
    localStorage.setItem("opencode.window.browser.dat:tabs", JSON.stringify(
      ids.map((sessionId) => ({ type: "session", server, dirBase64, sessionId })),
    ))
  }, { directory, server, dirBase64: base64Encode(directory), ids: sessions.map(({ id }) => id) })
  const editor = page.locator('[data-component="prompt-input"][contenteditable="true"]')
  const revise = page.getByRole("button", { name: "Revise prompt", exact: true })
  const stop = page.getByRole("button", { name: "Cancel revision", exact: true })
  const navigate = async (session: typeof sessions[number]) => {
    const tab = page.locator(`[data-slot="titlebar-tabs"] a[href="${href(session.id)}"]`)
    await expect(tab).toHaveCount(1)
    await tab.click()
    await expect(page).toHaveURL(new RegExp(`/session/${session.id}$`))
    await expectSessionTitle(page, session.title)
    await expect(editor).toBeVisible()
  }
  try {
    await page.goto(href(sessions[0]!.id))
    await expectSessionTitle(page, sessions[0]!.title)
    await editor.fill("source A")
    await expect(revise).toBeEnabled()
    await revise.click()
    await expect.poll(() => calls.map((call) => call.target.key)).toEqual([key(sessions[0]!.id)])
    await expect(stop).toBeVisible()

    await navigate(sessions[1]!)
    await editor.fill("source B")
    await expect(revise).toBeEnabled()
    await revise.click()
    await expect.poll(() => calls.map((call) => call.target.key)).toEqual(sessions.map(({ id }) => key(id)))
    await expect(stop).toBeVisible()

    await navigate(sessions[0]!)
    await expect(editor).toHaveText("source A")
    await expect(stop).toBeVisible()
    await navigate(sessions[1]!)
    await expect(editor).toHaveText("source B")
    gates.get(sessions[0]!.id)!.resolve()
    await expect.poll(() => artifacts.has(key(sessions[0]!.id))).toBe(true)
    await expect(editor).toHaveText("source B")
    gates.get(sessions[1]!.id)!.resolve()
    await expect(editor).toHaveText("Revised source B")
    await expect.poll(() => consumed).toContain(`artifact-${sessions[1]!.id}`)
    await navigate(sessions[0]!)
    await expect(editor).toHaveText("Revised source A")
    await expect.poll(() => consumed).toContain(`artifact-${sessions[0]!.id}`)
    expect(cancellations).toEqual([])
    expect(calls.map((call) => call.prompt)).toEqual(["source A", "source B"])
    await navigate(sessions[1]!)
    await expect(editor).toHaveText("Revised source B")
  } finally {
    for (const pending of gates.values()) pending.resolve()
  }
})
