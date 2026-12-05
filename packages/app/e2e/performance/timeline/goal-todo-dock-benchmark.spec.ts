import type { Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../../utils/mock-server"
import { expectSessionTitle } from "../../utils/waits"
import { benchmark, expect, withBenchmarkPage } from "../benchmark"

const directory = "C:/OpenCode/GoalTodoBenchmark"
const projectID = "proj_goal_todo_benchmark"
const ids = ["ses_todo_bench_a", "ses_todo_bench_b"] as const
const titles = ["Todo benchmark A", "Todo benchmark B"] as const
const plans = ids.map((id) => [
  { content: `Inspect ${id}`, status: "completed", priority: "high" },
  { content: `Execute ${id}`, status: "in_progress", priority: "high" },
  { content: `Verify ${id}`, status: "pending", priority: "medium" },
])
const backend = () => `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const href = (id: string) => `/server/${base64Encode(backend())}/session/${id}`
const dock = '[data-component="session-todo-dock"]'

async function trial(page: Page) {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const events: { directory: string; payload: Record<string, unknown> }[] = []
  const statuses: Record<string, { type: "busy" | "idle" }> = {}
  const stored: Record<string, typeof plans[number]> = {}
  const reads: Record<string, number> = {}
  await mockOpenCodeServer(page, {
    directory,
    project: { id: projectID, worktree: directory, vcs: "git", name: "Goal Todo benchmark", time: { created: 1700000000000, updated: 1700000000000 }, sandboxes: [] },
    provider: { all: [], connected: [], default: {} },
    sessions: ids.map((id, i) => ({ id, slug: id, projectID, directory, title: titles[i], version: "dev", time: { created: 1700000000000 + i, updated: 1700000000000 + i } })),
    pageMessages: () => ({ items: [] }),
    strictBackendPort: true,
    persistentEvents: true,
    eventRetry: 16,
    events: () => events.splice(0),
    sessionStatus: () => statuses,
    todos: (id) => {
      reads[id] = (reads[id] ?? 0) + 1
      return stored[id] ?? []
    },
  })
  await page.addInitScript(({ directory, backend, ids, dirBase64 }) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    // Production web entry registers location.origin, not the dev backend.
    // Select and register the fixture's distinct backend explicitly.
    localStorage.setItem("opencode.settings.dat:defaultServerUrl", backend)
    localStorage.setItem("opencode.global.dat:server", JSON.stringify({ list: [backend], projects: { [backend]: [{ worktree: directory, expanded: true }] }, lastProject: { [backend]: directory }, recentlyClosed: {} }))
    localStorage.setItem("opencode.window.browser.dat:tabs", JSON.stringify(ids.map((sessionId) => ({ type: "session", server: backend, dirBase64, sessionId }))))
  }, { directory, backend: backend(), ids, dirBase64: base64Encode(directory) })
  await page.goto(href(ids[0]))
  try {
    await expectSessionTitle(page, titles[0])
  } catch (error) {
    console.error("Todo benchmark startup", JSON.stringify({ errors, body: (await page.locator("body").innerText()).slice(0, 2000) }))
    throw error
  }
  await expect(page.locator(dock)).toHaveCount(0)

  // Both Sessions are simultaneously working. Deliver complete native snapshots
  // through the authoritative event stream, not through timeline hydration.
  for (const id of ids) {
    statuses[id] = { type: "busy" }
    events.push({ directory, payload: { type: "session.status", properties: { sessionID: id, status: statuses[id] } } })
  }
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible()
  const openStart = performance.now()
  for (const [index, id] of ids.entries()) {
    stored[id] = plans[index]!
    events.push({ directory, payload: { type: "todo.updated", properties: { sessionID: id, todos: stored[id] } } })
  }
  await waitForPlan(page, ids[0])
  const openMs = performance.now() - openStart

  const switches: number[] = []
  for (const index of [1, 0, 1, 0]) {
    const id = ids[index]!
    const tab = page.locator(`[data-slot="titlebar-tabs"] a[href="${href(id)}"]`).first()
    await expect(tab).toBeVisible()
    const start = performance.now()
    await tab.click()
    await waitForPlan(page, id)
    switches.push(performance.now() - start)
    await expectSessionTitle(page, titles[index]!)
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible()
    await expect(page.locator(dock)).toHaveCount(1)
    await expect(page.locator(dock)).not.toContainText(`Execute ${ids[1 - index]}`)
  }
  return { openMs, switches, todoReads: ids.map((id) => reads[id] ?? 0) }
}

async function waitForPlan(page: Page, id: string) {
  await page.waitForFunction(({ dock, text }) => {
    const node = document.querySelector<HTMLElement>(dock)
    return !!node && node.getBoundingClientRect().height > 0 && node.textContent?.includes(text)
  }, { dock, text: `Execute ${id}` })
}

const summary = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  return { min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) }
}

benchmark("native Todo dock event-to-render and navigation with two working Sessions", async ({ browser, report }, testInfo) => {
  benchmark.setTimeout(180_000)
  const results: Awaited<ReturnType<typeof trial>>[] = []
  for (let run = 0; run < 5; run++) {
    results.push(await withBenchmarkPage(browser, `native-todo-dock-${run}`, trial, testInfo))
  }
  report({
    results,
    openMs: summary(results.map((result) => result.openMs)),
    switchMs: summary(results.flatMap((result) => result.switches)),
    todoReads: results.map((result) => result.todoReads),
  }, { variant: process.env.GOAL_TODO_BENCH_VARIANT ?? "candidate", simultaneousWorkingSessions: 2 })
})
