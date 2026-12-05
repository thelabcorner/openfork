import { base64Encode } from "@opencode-ai/core/util/encode"
import { expect, test, type Page } from "@playwright/test"
import { currentSession, mockOpenCodeServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const directory = "C:/OpenCode/SubagentNavigation"
const projectID = "proj_subagent_navigation"
const parentID = "ses_subagent_parent"
const childID = "ses_subagent_child"
const grandchildID = "ses_subagent_grandchild"
const parentTitle = "Parent session"
const childTitle = "Subagent child session"
const grandchildTitle = "Nested subagent session"
// Child session pages derive their heading from the task part that spawned them.
const taskDescription = "Inspect child navigation"
const childPrompt = "Inspect the child navigation flow and report what you find."

type EventPayload = { directory: string; payload: Record<string, unknown> }

test.use({ viewport: { width: 1440, height: 900 } })

test("navigates to a subagent child session missing from the session list", async ({ page }) => {
  await setup(page)
  await openChildFromParent(page)

  await expectSessionTitle(page, taskDescription)
  await expect(page.getByRole("heading", { name: parentTitle })).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/server/.+/session/${childID}$`))

  const parentTab = titlebarTab(page, parentID)
  const childTab = titlebarTab(page, childID)
  await expect(parentTab).toHaveCount(1)
  await expect(childTab).toHaveCount(1)
  await expect(parentTab).toHaveAttribute("data-active", "false")
  await expect(childTab).toHaveAttribute("data-active", "true")
  await expect(page.locator("[data-titlebar-tab-slot]:visible")).toHaveCount(2)
  await expect.poll(() => persistedSessionIDs(page)).toEqual([parentID, childID])

  await parentTab.getByRole("link").click()
  await expect(page).toHaveURL(new RegExp(`/server/.+/session/${parentID}$`))
  await expect(parentTab).toHaveAttribute("data-active", "true")
  await childTab.getByRole("link").click()
  await expect(page).toHaveURL(new RegExp(`/server/.+/session/${childID}$`))
  await expect(childTab).toHaveAttribute("data-active", "true")
  await expect(page.locator("[data-titlebar-tab-slot]:visible")).toHaveCount(2)
  await expect.poll(() => persistedSessionIDs(page)).toEqual([parentID, childID])
})

test("opens a cold subagent link in its own tab without manufacturing an ancestor tab", async ({ page }) => {
  await setup(page, undefined, false, [])
  await page.goto(sessionHref(childID))

  await expect(page).toHaveURL(new RegExp(`/server/.+/session/${childID}$`))
  await expect(titlebarTab(page, childID)).toHaveAttribute("data-active", "true")
  await expect(titlebarTab(page, parentID)).toHaveCount(0)
  await expect(page.locator("[data-titlebar-tab-slot]:visible")).toHaveCount(1)
  await expect.poll(() => persistedSessionIDs(page)).toEqual([childID])
})

test("opens a nested subagent in its exact tab instead of its parent or root tab", async ({ page }) => {
  await setup(page, undefined, false, [])
  await page.goto(sessionHref(grandchildID))

  await expect(page).toHaveURL(new RegExp(`/server/.+/session/${grandchildID}$`))
  await expect(titlebarTab(page, grandchildID)).toHaveAttribute("data-active", "true")
  await expect(titlebarTab(page, childID)).toHaveCount(0)
  await expect(titlebarTab(page, parentID)).toHaveCount(0)
  await expect(page.locator("[data-titlebar-tab-slot]:visible")).toHaveCount(1)
  await expect.poll(() => persistedSessionIDs(page)).toEqual([grandchildID])
})

test("renders the delegated subagent host prompt in the child timeline", async ({ page }) => {
  await setup(page, undefined, true)
  await openChildFromParent(page)

  await expect(page.getByText(childPrompt, { exact: true })).toBeVisible()
})

test("an ordinary promptable @explore child gets a real composer in its existing tab", async ({ page }) => {
  await setup(page, undefined, false, [parentID], { humanInterjection: true, agent: "explore" })
  const requests: Record<string, unknown>[] = []
  await page.route("**/session/*/prompt_async**", async (route) => {
    if (
      route.request().method() !== "POST" ||
      new URL(route.request().url()).pathname !== `/session/${childID}/prompt_async`
    ) return route.fallback()
    requests.push(route.request().postDataJSON())
    return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } })
  })
  await openChildFromParent(page)

  const editor = page.locator('[data-component="prompt-input"][contenteditable="true"]')
  await expect(editor).toBeVisible()
  await expect(page.getByText("Subagent sessions cannot be prompted.")).toHaveCount(0)
  await editor.fill("Continue examining the same delegated task")
  await expect(editor).toContainText("Continue examining the same delegated task")
  await expect(titlebarTab(page, childID)).toHaveAttribute("data-active", "true")
  await page.locator('[data-action="prompt-submit"]').click()
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0]).toMatchObject({
    agent: "explore",
    parts: [{ type: "text", text: "Continue examining the same delegated task" }],
  })
  await expect(titlebarTab(page, childID)).toHaveAttribute("data-active", "true")
})

test("a protected special-agent child retains the read-only composer fence", async ({ page }) => {
  await setup(page, undefined, false, [parentID], { humanInterjection: false, agent: "dreamer" })
  await openChildFromParent(page)

  await expect(page.getByText("Subagent sessions cannot be prompted.")).toBeVisible()
  await expect(page.locator('[data-component="prompt-input"][contenteditable="true"]')).toHaveCount(0)
})

test("shows the not found fallback when the viewed session is deleted", async ({ page }) => {
  const events: EventPayload[] = []
  await setup(page, () => events.splice(0, 1))
  await openChildFromParent(page)
  await expectSessionTitle(page, taskDescription)

  events.push({
    directory,
    payload: { type: "session.deleted", properties: { info: childSession() } },
  })

  await expect(page.getByText("This session cannot be found")).toBeVisible()
  await expect(page.getByRole("button", { name: "Close Tab", exact: true })).toBeVisible()
  await expect(page.getByRole("heading", { name: taskDescription })).toHaveCount(0)
})

async function setup(
  page: Page,
  events?: () => EventPayload[],
  includeChildPrompt = false,
  initialSessionIDs: readonly string[] = [parentID],
  childProperties?: Record<string, unknown>,
) {
  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "subagent-navigation",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: {
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: {
            "claude-opus-4-6": { id: "claude-opus-4-6", name: "Claude Opus 4.6", limit: { context: 200_000 } },
          },
        },
      ],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "claude-opus-4-6" },
    },
    sessions: [session(parentID, parentTitle, 1700000000000), childSession(childProperties), grandchildSession()],
    pageMessages: (sessionID) => ({
      items:
        sessionID === parentID
          ? parentMessages()
          : includeChildPrompt && sessionID === childID
            ? childMessages()
            : [],
    }),
    events,
    eventRetry: events ? 16 : undefined,
  })
  // The child session resolves by ID but is absent from the session list,
  // matching a subagent session that has not been loaded into the list cache yet.
  await page.route(
    (url) => url.pathname === "/api/session" && url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({
          data: [currentSession(session(parentID, parentTitle, 1700000000000))],
          cursor: {},
        }),
      }),
  )
  await configurePage(page, initialSessionIDs)
}

async function openChildFromParent(page: Page) {
  await page.goto(sessionHref(parentID))
  await expectSessionTitle(page, parentTitle)

  const card = page.locator(`a[href="${sessionHref(childID)}"]`)
  await expect(card).toBeVisible()
  await card.click()

  await expect(page).toHaveURL(new RegExp(`/server/.+/session/${childID}$`), { timeout: 15_000 })
}

function session(id: string, title: string, created: number, extra?: Record<string, unknown>) {
  return {
    id,
    slug: id,
    projectID,
    directory,
    title,
    version: "dev",
    time: { created, updated: created },
    ...extra,
  }
}

function childSession(extra?: Record<string, unknown>) {
  return session(childID, childTitle, 1700000001000, { parentID, ...extra })
}

function grandchildSession() {
  return session(grandchildID, grandchildTitle, 1700000002000, { parentID: childID })
}

function parentMessages() {
  const userID = "msg_user_0001"
  const assistantID = "msg_assistant_0001"
  return [
    {
      info: {
        id: userID,
        sessionID: parentID,
        role: "user",
        time: { created: 1700000000000 },
        agent: "build",
        model: { providerID: "opencode", modelID: "claude-opus-4-6" },
      },
      parts: [
        {
          id: "prt_user_text_0001",
          sessionID: parentID,
          messageID: userID,
          type: "text",
          text: "Delegate work to a subagent",
        },
      ],
    },
    {
      info: {
        id: assistantID,
        sessionID: parentID,
        role: "assistant",
        time: { created: 1700000001000, completed: 1700000002000 },
        parentID: userID,
        modelID: "claude-opus-4-6",
        providerID: "opencode",
        mode: "build",
        agent: "build",
        path: { cwd: directory, root: directory },
        cost: 0.01,
        tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
      },
      parts: [
        {
          id: "prt_tool_task_0001",
          sessionID: parentID,
          messageID: assistantID,
          type: "tool",
          callID: "call_task_0001",
          tool: "task",
          state: {
            status: "completed",
            input: { description: taskDescription, subagent_type: "explore" },
            output: "Subagent finished",
            title: taskDescription,
            metadata: { sessionId: childID },
            time: { start: 1700000001000, end: 1700000002000 },
          },
        },
      ],
    },
  ]
}

function childMessages() {
  const promptID = "msg_child_prompt_0001"
  return [
    {
      info: {
        id: promptID,
        sessionID: childID,
        role: "user",
        time: { created: 1700000001000 },
        agent: "explore",
        model: { providerID: "opencode", modelID: "claude-opus-4-6" },
        provenance: { owner: "host", source: "host.prompt" },
      },
      parts: [
        {
          id: "prt_child_prompt_text_0001",
          sessionID: childID,
          messageID: promptID,
          type: "text",
          text: childPrompt,
          synthetic: true,
        },
      ],
    },
  ]
}

async function configurePage(page: Page, sessionIDs: readonly string[]) {
  const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
  await page.addInitScript(
    ({ directory, server, sessionIDs }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify(sessionIDs.map((sessionId) => ({ type: "session", server, sessionId }))),
      )
    },
    { directory, server, sessionIDs },
  )
}

function titlebarTab(page: Page, sessionID: string) {
  return page.locator(`[data-titlebar-tab-slot]:visible:has(a[href="${sessionHref(sessionID)}"])`)
}

async function persistedSessionIDs(page: Page) {
  return page.evaluate(() => {
    const tabs: unknown = JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs") ?? "[]")
    if (!Array.isArray(tabs)) return []
    return tabs.flatMap((tab: unknown) => {
      if (!tab || typeof tab !== "object" || !("type" in tab) || !("sessionId" in tab)) return []
      return tab.type === "session" && typeof tab.sessionId === "string" ? [tab.sessionId] : []
    })
  })
}

function sessionHref(sessionID: string) {
  const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
  return `/server/${base64Encode(server)}/session/${sessionID}`
}
