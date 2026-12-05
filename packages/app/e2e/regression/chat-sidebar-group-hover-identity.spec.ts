import { expect, test, type Route } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"

const worktree = "C:/OpenCode/GroupHoverIdentity"
const projectID = "project_group_hover_identity"
const now = 1_796_200_000_000

const sessions = Array.from({ length: 4 }, (_, index) => ({
  id: `ses_group_hover_${index}`,
  slug: `group-hover-${index}`,
  projectID,
  directory: worktree,
  title: `Individual session ${index}`,
  version: "dev",
  time: { created: now - index * 1000, updated: now - index * 1000 },
}))

const groups = [
  { id: "grp_hover_first", name: "First cumulative group" },
  { id: "grp_hover_second", name: "Second cumulative group" },
].map((group, index) => ({
  ...group,
  kind: "user",
  position: index,
  time: { created: now, updated: now },
}))

const details = groups.map((group, index) => ({
  group,
  sessions: sessions.slice(index * 2, index * 2 + 2).map((session, position) => ({
    ...session,
    position,
    locked: false,
    origin: "user",
    timeAdded: now,
  })),
}))

const json = (route: Route, body: unknown) =>
  route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(body),
    headers: { "access-control-allow-origin": "*" },
  })

test("cluster hover has group identity while member hover retains session identity", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 760 })
  await mockOpenCodeServer(page, {
    directory: worktree,
    project: {
      id: projectID,
      worktree,
      vcs: "git",
      name: "group-hover",
      time: { created: now - 100_000, updated: now },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions,
    pageMessages: () => ({ items: [] }),
    strictBackendPort: true,
  })
  await page.route("**/global/session/roots**", (route) => json(route, sessions))
  await page.route("**/session-group**", async (route) => {
    if (route.request().method() !== "GET") return route.fallback()
    const path = new URL(route.request().url()).pathname
    if (path.endsWith("/session-group/details")) return json(route, details)
    if (path.endsWith("/session-group")) return json(route, groups)
    const detail = details.find((entry) => path.endsWith(`/session-group/${entry.group.id}`))
    if (detail) return json(route, detail)
    return route.fallback()
  })
  await page.addInitScript(({ directory, server }) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("opencode.settings.dat:defaultServerUrl", server)
    localStorage.setItem("opencode.global.dat:server", JSON.stringify({
      projects: { [server]: [{ worktree: directory, expanded: true }] },
      lastProject: { [server]: directory },
      list: [server],
    }))
  }, {
    directory: worktree,
    server: `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`,
  })

  await page.goto("/")
  const toggle = page.locator('button[aria-controls="chat-sidebar-pane"]')
  await expect(toggle).toBeVisible()
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click()
  const sidebar = page.locator("#chat-sidebar-pane")
  await expect(sidebar).toBeVisible()
  const projectsView = sidebar.getByRole("button", { name: "Projects" })
  await projectsView.click()
  await expect(projectsView).toHaveAttribute("aria-pressed", "true")

  const first = sidebar.locator(`[data-slot="cluster-head"][data-cluster-id="${groups[0]!.id}"]`)
  const second = sidebar.locator(`[data-slot="cluster-head"][data-cluster-id="${groups[1]!.id}"]`)
  await expect(first).toBeVisible()
  await expect(second).toBeVisible()

  const historyRequests: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (/\/session\/[^/]+\/message(?:\/|$)/.test(path)) historyRequests.push(path)
  })
  const tooltip = page.locator("[data-chat-sidebar-shared-tooltip]")
  const preview = tooltip.locator('[data-component="session-preview-card"]')
  const title = preview.locator('[data-slot="head-title"]')

  await first.hover()
  await expect(title).toHaveText(groups[0]!.name)
  await expect(preview).toHaveAttribute("data-preview-total", "2")

  await second.hover()
  await expect(title).toHaveText(groups[1]!.name)
  await expect(preview).toHaveAttribute("data-preview-total", "2")
  await expect(tooltip).toHaveCount(1)

  await page.mouse.move(0, 0)
  await expect(tooltip).toHaveCount(0)
  if (await first.getAttribute("aria-expanded") !== "true") await first.click()
  await expect(first).toHaveAttribute("aria-expanded", "true")
  const member = sidebar.locator(`[data-chat-tooltip-session="${sessions[0]!.id}"]`)
  await expect(member).toBeVisible()
  await member.hover()
  await expect(title).toHaveText(sessions[0]!.title)
  await expect(tooltip).toHaveAttribute("data-session-id", sessions[0]!.id)
  expect(historyRequests).toEqual([])
})
