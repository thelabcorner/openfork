import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const directory = "C:/OpenCode/GoalComposerShelf"
const projectID = "proj_goal_composer_shelf"
const sessionID = "ses_goal_composer_shelf"
const goalID = "goal_goal_composer_shelf"
const now = 1_788_750_000_000

const detail = {
  goal: {
    id: goalID,
    projectID,
    title: "Ship Goal Mode",
    objective: "Finish the Goal orchestration surface with durable autonomous continuation and verification.",
    constraints: ["Preserve upstream composer behavior", "Keep the UI dense"],
    status: "active",
    revision: 7,
    auditorPolicy: {},
    time: { created: now - 2_730_000, updated: now - 14_000 },
  },
  criteria: [
    { id: "criterion_1", position: 0, description: "Autonomous turns survive process recovery", status: "passed" },
    {
      id: "criterion_2",
      position: 1,
      description: "The composer remains stable while Goal Mode is active",
      status: "pending",
    },
    { id: "criterion_3", position: 2, description: "Delegated workers inherit Goal context", status: "passed" },
  ],
  steps: [
    {
      id: "step_1",
      position: 0,
      title: "Harden continuation runner",
      description: "Exercise durable reservations end-to-end",
      status: "completed",
      attempts: 1,
      time: { started: now - 1_800_000, completed: now - 1_200_000 },
    },
    {
      id: "step_2",
      position: 1,
      title: "Verify premium shelf UX",
      description: "Inspect the live browser composition",
      status: "active",
      assignedSessionID: sessionID,
      attempts: 1,
      time: { started: now - 300_000 },
    },
  ],
}

const focus = { sessionID, goalID, role: "owner", focusedAt: now - 2_700_000 }

test.use({
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 1,
})

async function json(route: Route, body: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body),
  })
}

async function mockGoals(page: Page) {
  await page.route(`**/session/${sessionID}/goal`, async (route) => {
    if (route.request().method() === "GET") return json(route, { focus, detail })
    return json(route, focus)
  })
  await page.route(`**/goal/${goalID}/evidence`, (route) =>
    json(route, [
      {
        id: "evidence_1",
        goalID,
        criterionID: "criterion_1",
        type: "test",
        sessionID,
        summary: "Provider-backed continuation integration test passed.",
        verdict: "pass",
        createdAt: now - 90_000,
      },
    ]),
  )
  await page.route(`**/goal/${goalID}/audit`, (route) =>
    json(route, [
      { id: "audit_1", goalID, seq: 1, type: "created", actor: "user", payload: {}, createdAt: now - 2_730_000 },
      {
        id: "audit_2",
        goalID,
        seq: 2,
        type: "transitioned",
        actor: "user",
        payload: { to: "active" },
        createdAt: now - 2_700_000,
      },
      {
        id: "audit_3",
        goalID,
        seq: 3,
        type: "audited",
        actor: "auditor",
        payload: {
          decision: "continue",
          rationale: "One acceptance criterion remains pending.",
          progressMade: true,
          continuationPrompt: "Finish the remaining shelf stability criterion and capture verification evidence.",
        },
        createdAt: now - 10_000,
      },
    ]),
  )
  await page.route(`**/goal/${goalID}/focus`, (route) =>
    json(route, [focus, { sessionID: "ses_goal_worker", goalID, role: "worker", focusedAt: now - 900_000 }]),
  )
  await page.route(`**/goal/${goalID}`, (route) => json(route, detail))
}

test("renders the independent Goal shelf without a duplicate execution plan", async ({ page }, testInfo: TestInfo) => {
  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "goal-composer-shelf",
      time: { created: now - 3_000_000, updated: now },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions: [
      {
        id: sessionID,
        slug: "goal-composer-shelf",
        projectID,
        directory,
        title: "Goal composer shelf visual verification",
        version: "dev",
        time: { created: now - 3_000_000, updated: now },
      },
    ],
    pageMessages: () => ({ items: [] }),
  })
  await mockGoals(page)
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("opencode-theme-id", "oc-2")
    localStorage.setItem("opencode-color-scheme", "dark")
  })

  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  const composer = page.locator('[data-component="prompt-input-v2"]')
  const shelf = page.locator('[data-component="goal-composer-shelf"]')
  await expectAppVisible(composer)
  await expect(shelf).toBeVisible()
  await expect(shelf).toContainText(detail.goal.objective)
  await expect(shelf).not.toContainText("3/5")

  // The Goal card is a dock sibling, not a floating pill: it shares the dock
  // column's width with the todo list and the composer it sits above.
  const [composerBox, shelfBox] = await Promise.all([composer.boundingBox(), shelf.boundingBox()])
  if (!composerBox || !shelfBox) throw new Error("Goal shelf/composer bounds unavailable")
  // 42px summary row + the card hairline on each edge.
  expect(shelfBox.height).toBe(44)
  expect(Math.round(shelfBox.x)).toBe(Math.round(composerBox.x))
  expect(Math.round(shelfBox.width)).toBe(Math.round(composerBox.width))
  expect(shelfBox.y + shelfBox.height).toBeLessThanOrEqual(composerBox.y)

  const shelfStyle = await shelf.evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      borderRadius: style.borderRadius,
      background: style.backgroundColor,
      display: style.display,
    }
  })
  expect(parseFloat(shelfStyle.borderRadius)).toBeGreaterThan(0)
  expect(shelfStyle.display).toBe("block")
  expect(shelfStyle.background).not.toBe("rgba(0, 0, 0, 0)")

  await page.screenshot({ path: testInfo.outputPath("goal-shelf-dark.png") })

  await shelf.getByRole("button", { name: "Expand Goal" }).click()
  const panel = shelf.locator('[data-slot="goal-panel"]')
  await expect(panel).toBeVisible()
  await expect(panel.getByRole("button", { name: "Steps", exact: true })).toHaveCount(0)
  await expect(panel).not.toContainText("Verify premium shelf UX")
  await expect(panel).not.toContainText("Harden continuation runner")
  await expect(panel).toContainText("Brief")
  await expect(panel).toContainText("Auditor")
  await expect(panel).toContainText("Inherit worker model")
  await expect(panel).toContainText("One acceptance criterion remains pending.")
  await expect(panel).toContainText("Next cycle")
  await expect(panel).toContainText("Finish the remaining shelf stability criterion and capture verification evidence.")
  await expect(panel.getByRole("button", { name: "Manual" })).toHaveCount(0)

  await page.screenshot({ path: testInfo.outputPath("goal-panel-open-dark.png") })

  // Activity is secondary detail: folded away until it is asked for.
  await expect(panel).not.toContainText("ses_goal_worker")
  await panel.getByRole("button", { name: "Activity" }).click()
  await expect(panel).toContainText("ses_goal_worker")

  const [expandedBox, panelBox, expandedComposerBox] = await Promise.all([shelf.boundingBox(), panel.boundingBox(), composer.boundingBox()])
  if (!expandedBox || !panelBox || !expandedComposerBox) throw new Error("Goal panel bounds unavailable")
  expect(expandedBox.height).toBeGreaterThan(44)
  expect(Math.round(panelBox.width)).toBe(Math.round(shelfBox.width) - 2)
  expect(expandedBox.y + expandedBox.height).toBeLessThanOrEqual(expandedComposerBox.y)
  await page.screenshot({ path: testInfo.outputPath("goal-panel-dark.png") })

  // Collapsing returns the card to the single dense summary row.
  await shelf.getByRole("button", { name: "Collapse Goal" }).click()
  await expect.poll(async () => Math.round((await shelf.boundingBox())?.height ?? 0)).toBe(44)
  await expect(shelf.locator('[data-action="goal-toggle"]')).toHaveAttribute("aria-expanded", "false")
})

test("hydrates and retains the native plan when a focused Goal is paused or auditing", async ({ page }) => {
  test.setTimeout(90_000)
  let status = "paused"
  let todos = [
    { content: "Native plan: inspect the actual outcome", status: "in_progress", priority: "high" },
    { content: "Native plan: capture evidence", status: "pending", priority: "medium" },
  ]
  let todoReads = 0
  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "goal-todo-continuity",
      time: { created: now - 3_000_000, updated: now },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions: [{
      id: sessionID,
      slug: "goal-todo-continuity",
      projectID,
      directory,
      title: "Goal Todo continuity",
      version: "dev",
      time: { created: now - 3_000_000, updated: now },
    }],
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
    todos: (id) => {
      if (id !== sessionID) return []
      todoReads++
      return todos
    },
  })
  await mockGoals(page)
  await page.route(`**/session/${sessionID}/goal`, (route) =>
    json(route, {
      focus,
      detail: { ...detail, goal: { ...detail.goal, status } },
      ...(status === "verifying" ? { automation: { phase: "auditing", auditorSessionID: "ses_goal_auditor" } } : {}),
    }),
  )
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("opencode-theme-id", "oc-2")
    localStorage.setItem("opencode-color-scheme", "dark")
  })
  const composer = page.locator('[data-component="prompt-input-v2"]')
  const shelf = page.locator('[data-component="goal-composer-shelf"]')
  const dock = page.locator('[data-component="session-todo-dock"]')
  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectAppVisible(composer)
  await expect(shelf).toHaveAttribute("data-goal-status", "paused")
  await expect(dock).toHaveCount(1)
  await expect(dock).toBeVisible()
  await expect(dock).toContainText(todos[0]!.content)
  expect(todoReads).toBe(1)
  await shelf.getByRole("button", { name: "Expand Goal" }).click()
  await expect(shelf.locator('[data-action="goal-toggle"]')).toHaveAttribute("aria-expanded", "true")
  await expect(dock).toHaveCount(1)
  await expect(shelf).not.toContainText(todos[0]!.content)
  const toggle = dock.locator('[data-action="session-todo-toggle-button"]')
  const collapsed = await toggle.getAttribute("data-collapsed")
  await toggle.click()
  await expect(toggle).toHaveAttribute("data-collapsed", collapsed === "true" ? "false" : "true")
  await expect(shelf.locator('[data-action="goal-toggle"]')).toHaveAttribute("aria-expanded", "true")
  expect(todoReads).toBe(1)

  // A settled worker with a fully checked-off plan can still be independently
  // auditing. Cold recovery must retain that plan without completing the Goal.
  status = "verifying"
  todos = todos.map((todo) => ({ ...todo, status: "completed" }))
  await page.reload()
  await expectAppVisible(composer)
  await expect(shelf).toHaveAttribute("data-goal-status", "verifying")
  await expect(dock).toHaveCount(1)
  await expect(dock).toContainText(todos[0]!.content)
  expect(todoReads).toBe(2)
})

test("places the inactive Goal entrypoint between add and agent as an icon-only control", async ({ page }) => {
  const models = Object.fromEntries(
    Array.from({ length: 24 }, (_, index) => {
      const id = `goal-auditor-${index + 1}`
      return [
        id,
        {
          id,
          name: `Goal Auditor ${index + 1}`,
          cost: { input: 1, output: 2, cache: { read: 0.1, write: 1.25 } },
          limit: { context: 200_000 },
        },
      ]
    }),
  )
  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "goal-composer-launcher",
      time: { created: now - 3_000_000, updated: now },
      sandboxes: [],
    },
    provider: {
      all: [{ id: "opencode", name: "OpenCode", models }],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "goal-auditor-1" },
    },
    sessions: [
      {
        id: sessionID,
        slug: "goal-composer-launcher",
        projectID,
        directory,
        title: "Goal launcher placement verification",
        version: "dev",
        time: { created: now - 3_000_000, updated: now },
      },
    ],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(`**/session/${sessionID}/goal`, (route) => json(route, null))
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("opencode-theme-id", "oc-2")
    localStorage.setItem("opencode-color-scheme", "dark")
  })

  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  const composer = page.locator('[data-component="prompt-input-v2"]')
  await expectAppVisible(composer)

  const add = composer.getByRole("button", { name: "Add images and files" })
  const launcher = composer.getByRole("button", { name: "Goal", exact: true })
  const menu = composer.getByRole("button", { name: "Goal setup" })
  const agent = composer.getByRole("button", { name: "Choose agent" })
  await expect(launcher).toBeVisible()
  await expect(menu).toBeVisible()
  await expect(launcher).toHaveText("")
  await expect(menu).toHaveText("")
  await expect(page.locator('[data-component="goal-composer-shelf"]')).toHaveCount(0)

  const [addBox, launcherBox, menuBox, agentBox] = await Promise.all([
    add.boundingBox(),
    launcher.boundingBox(),
    menu.boundingBox(),
    agent.boundingBox(),
  ])
  if (!addBox || !launcherBox || !menuBox || !agentBox) throw new Error("Composer control bounds unavailable")
  expect(Math.round(launcherBox.width)).toBe(Math.round(addBox.width))
  expect(Math.round(launcherBox.height)).toBe(Math.round(addBox.height))
  expect(addBox.x + addBox.width).toBeLessThanOrEqual(launcherBox.x)
  expect(launcherBox.x + launcherBox.width).toBeLessThanOrEqual(menuBox.x)
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(agentBox.x)

  await launcher.click()
  await expect(launcher).toHaveAttribute("aria-pressed", "true")
  await expect(launcher).toHaveAttribute("data-goal-armed", "true")
  await expect(page.locator('[data-component="popover-content"]').filter({ hasText: "Goal Mode" })).toHaveCount(0)

  await launcher.click()
  await expect(launcher).toHaveAttribute("aria-pressed", "false")

  // Reproduce the effective layout width/height seen under high desktop zoom.
  // Goal creation must remain a bounded surface with an internal scroll region,
  // rather than clipping fields/footer or pushing content outside the viewport.
  await page.setViewportSize({ width: 460, height: 440 })
  await menu.click()
  const chooser = page.locator('[data-component="popover-content"]').filter({ hasText: "Goal Mode" })
  await expect(chooser).toBeVisible()

  // Its nested model selector used to be forced downward from a near-bottom
  // trigger, rendering a large catalog below the viewport.
  await chooser.getByRole("button", { name: "New Goal" }).click()
  const creation = page.locator("[data-goal-create-surface]")
  await expect(creation).toBeVisible()
  const creationBox = await creation.boundingBox()
  if (!creationBox) throw new Error("Goal creation popover bounds unavailable")
  const compactViewport = page.viewportSize()
  if (!compactViewport) throw new Error("Compact viewport unavailable")
  expect(creationBox.x).toBeGreaterThanOrEqual(8)
  expect(creationBox.y).toBeGreaterThanOrEqual(8)
  expect(creationBox.x + creationBox.width).toBeLessThanOrEqual(compactViewport.width - 8)
  expect(creationBox.y + creationBox.height).toBeLessThanOrEqual(compactViewport.height - 8)
  expect(await creation.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  const createScroll = creation.locator("[data-goal-create-scroll]")
  await expect(createScroll).toBeVisible()
  expect(await createScroll.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  const objectivePlaceholder = creation.getByPlaceholder("What should OpenFork accomplish?")
  await expect(objectivePlaceholder).toBeVisible()
  expect(
    await objectivePlaceholder.evaluate((element) => Number.parseFloat(getComputedStyle(element, "::placeholder").opacity)),
  ).toBeLessThanOrEqual(0.4)

  const auditor = page.locator('[data-action="goal-create-auditor-model"]')
  await expect(auditor).toBeVisible()
  await auditor.click()
  const modelMenu = page.locator('[data-component="menu-v2-content"]').filter({ hasText: "Goal Auditor 1" }).first()
  await expect(modelMenu).toBeVisible()
  const modelMenuBox = await modelMenu.boundingBox()
  if (!modelMenuBox) throw new Error("Goal auditor model menu bounds unavailable")
  expect(modelMenuBox.x).toBeGreaterThanOrEqual(8)
  expect(modelMenuBox.y).toBeGreaterThanOrEqual(8)
  expect(modelMenuBox.x + modelMenuBox.width).toBeLessThanOrEqual(compactViewport.width - 8)
  expect(modelMenuBox.y + modelMenuBox.height).toBeLessThanOrEqual(compactViewport.height - 8)
})
