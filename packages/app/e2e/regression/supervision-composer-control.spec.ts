import { expect, test, type Route } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const directory = "C:/OpenCode/SupervisionComposer"
const projectID = "proj_supervision_composer"
const sessionID = "ses_supervision_composer"
const reviewer = { providerID: "opencode-go", modelID: "test-reviewer" }
const now = 1_788_750_000_000

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({
    status,
    contentType: "application/json",
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "*",
    },
    body: JSON.stringify(body),
  })

test.use({ viewport: { width: 1280, height: 800 } })

test("composer supervision remains compact and recovers an existing pairing without replaying controls", async ({ page }) => {
  let pair = {
    supervisionID: "sup_existing",
    workerSessionID: sessionID,
    epoch: 1,
    enabled: false,
    revision: 4,
    objectiveRevision: 1,
    auditorSessionID: null as string | null,
    createdAt: now - 1000,
    updatedAt: now,
  }
  let phase = "disabled"
  let blocked: string | null = null
  let reads = 0
  let enables = 0
  const controls: { action: string; body: Record<string, unknown> }[] = []
  const status = () => ({
    workerSessionID: sessionID,
    enabled: pair.enabled,
    phase,
    capabilities: {
      observe: false, softSteer: false, hardSteer: false, enforce: false, completionReview: false,
    },
    latestDisposition: null,
    coverage: null,
    blocked,
    cursor: null,
    pair,
  })

  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: projectID, worktree: directory, vcs: "git", name: "supervision-composer",
      time: { created: now - 1000, updated: now }, sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions: [{
      id: sessionID, slug: "supervision-composer", projectID, directory,
      title: "Existing supervised session", version: "dev",
      time: { created: now - 1000, updated: now },
    }],
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })

  await page.route(`**/session/${sessionID}/supervision**`, async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === "OPTIONS") return json(route, {})
    if (request.method() === "GET" && path.endsWith("/supervision")) {
      reads++
      return json(route, status())
    }
    if (request.method() !== "POST") return route.fallback()
    const action = path.split("/").at(-1)!
    const body = request.postDataJSON() as Record<string, unknown>
    controls.push({ action, body })
    if (body.expectedRevision !== pair.revision)
      return json(route, { message: "Supervision revision is stale" }, 409)

    if (action === "enable") {
      enables++
      if (enables === 1) return json(route, { message: "Supervision revision is stale" }, 409)
      pair = { ...pair, enabled: true, epoch: pair.epoch + 1, revision: pair.revision + 1, updatedAt: pair.updatedAt + 1 }
      // The first durable enable is successful even though child setup is not.
      phase = enables === 2 ? "degraded" : "paused"
      blocked = enables === 2 ? "auditor_not_provisioned" : "focused_goal_active"
    } else if (action === "repair") {
      pair = { ...pair, auditorSessionID: "ses_supervision_auditor", revision: pair.revision + 1, updatedAt: pair.updatedAt + 1 }
      phase = "unknown"
      blocked = null
    } else if (action === "disable") {
      pair = { ...pair, enabled: false, revision: pair.revision + 1, updatedAt: pair.updatedAt + 1 }
      phase = "disabled"
      blocked = null
    } else return route.fallback()
    return json(route, pair)
  })

  await page.addInitScript((model) => {
    localStorage.setItem("settings.v3", JSON.stringify({
      general: { newLayoutDesigns: true, continuousSupervision: { model } },
    }))
    localStorage.setItem("opencode-theme-id", "oc-2")
    localStorage.setItem("opencode-color-scheme", "dark")
  }, reviewer)

  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  const composer = page.locator('[data-component="prompt-input-v2"]')
  const control = composer.locator('[data-component="supervision-composer-control"]')
  const launcher = control.locator("[data-supervision-launcher]")
  const goal = composer.locator("[data-goal-launcher]")
  const menu = page.locator('[data-component="supervision-control-menu"]')
  const error = menu.locator('[data-component="supervision-control-error"]')
  const refresh = menu.locator("[data-supervision-refresh]")
  const retrySetup = menu.getByRole("button", { name: "Retry reviewer setup" })

  await expectAppVisible(composer)
  await expect(control).toHaveAttribute("data-supervision-phase", "disabled")
  await expect(launcher).toHaveAttribute("aria-pressed", "false")
  await expect(goal).toBeVisible()
  await expect(page.locator('[data-component="supervision-composer-shelf"]')).toHaveCount(0)
  await expect(menu).not.toBeVisible()
  const [goalBox, controlBox, composerBox] = await Promise.all([goal.boundingBox(), launcher.boundingBox(), composer.boundingBox()])
  if (!goalBox || !controlBox || !composerBox) throw new Error("Composer toolbar geometry unavailable")
  expect(Math.abs(goalBox.y + goalBox.height / 2 - controlBox.y - controlBox.height / 2)).toBeLessThan(4)
  expect(controlBox.x).toBeGreaterThan(goalBox.x)
  expect(controlBox.x - goalBox.x - goalBox.width).toBeLessThan(48)

  // The first attempt fails at the transport boundary. It must not pretend
  // to be enabled or show a completion-review confirmation error.
  await launcher.click()
  await expect(menu).toBeVisible()
  await expect(error).toContainText("HTTP 409")
  await expect(launcher).toHaveAttribute("aria-pressed", "false")
  await expect(error).toContainText("The server rejected an outdated or conflicting revision")
  await expect(error).toContainText("no automatic retry was made")
  await expect(refresh).toBeEnabled()
  expect(controls.map(x => x.action)).toEqual(["enable"])

  // Opening details must not grow the editor or hide recovery while disabled.
  await expect.poll(async () => Math.round((await composer.boundingBox())?.height ?? 0)).toBe(Math.round(composerBox.height))
  const beforeRefresh = reads
  await refresh.click()
  await expect(error).toHaveCount(0)
  await expect.poll(() => reads).toBeGreaterThan(beforeRefresh)
  expect(controls.map(x => x.action)).toEqual(["enable"])

  await menu.locator('[data-action="supervision-toggle"]').click()
  await expect(launcher).toHaveAttribute("aria-pressed", "true")
  await expect(control).toHaveAttribute("data-supervision-phase", "degraded")
  await expect(retrySetup).toBeVisible()
  expect(controls[1]).toMatchObject({
    action: "enable",
    body: {
      expectedRevision: 4,
      policy: { tier: "guidance", model: reviewer, allowCrossRoute: false },
      consent: { experimentalOptIn: true, dataSharing: false },
    },
  })

  await retrySetup.click()
  await expect(control).toHaveAttribute("data-supervision-phase", "unknown")
  await expect(retrySetup).toHaveCount(0)
  expect(controls[2]).toEqual({ action: "repair", body: { expectedRevision: 5 } })

  await menu.locator('[data-action="supervision-toggle"]').click()
  await expect(launcher).toHaveAttribute("aria-pressed", "false")
  await expect(control).toHaveAttribute("data-supervision-phase", "disabled")
  await expect(refresh).toBeEnabled()

  await menu.locator('[data-action="supervision-toggle"]').click()
  await expect(launcher).toHaveAttribute("aria-pressed", "true")
  await expect(control).toHaveAttribute("data-supervision-phase", "paused")
  await expect(menu.locator("[data-supervision-menu-status]")).toHaveText("Supervisor on standby")
  await expect(retrySetup).toHaveCount(0)
  expect(controls.map(x => [x.action, x.body.expectedRevision])).toEqual([
    ["enable", 4], ["enable", 4], ["repair", 5], ["disable", 6], ["enable", 7],
  ])
  expect(pair.auditorSessionID).toBe("ses_supervision_auditor")
})
