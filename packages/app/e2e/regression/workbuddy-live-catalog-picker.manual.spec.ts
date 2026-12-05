import { expect, test } from "@playwright/test"

/**
 * Manual live GUI gate, deliberately opt-in: the test contacts an isolated,
 * already-running *current-source* OpenFork sidecar. It does not mock provider
 * responses, submit a prompt, initiate OAuth, or mutate model credentials.
 *
 * Run with WORKBUDDY_LIVE_GUI=1 and PLAYWRIGHT_SERVER_PORT pointing to the
 * isolated sidecar. This never targets the user's running desktop sidecar by
 * default and never belongs to the normal offline CI test set.
 */
test.use({ screenshot: "off", video: "off", trace: "off" })
test.skip(process.env.WORKBUDDY_LIVE_GUI !== "1", "Manual live WorkBuddy GUI gate only")
test.skip(!process.env.WORKBUDDY_LIVE_WORKTREE, "Provide an existing registered WorkBuddy smoke workspace")

test("live OpenFork frontend shows refreshed WorkBuddy model roster on isolated sidecar", async ({ page }) => {
  const directory = process.env.WORKBUDDY_LIVE_WORKTREE!
  await page.addInitScript((worktree) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    // This is an isolated Playwright browser profile, not the user's desktop
    // profile. Seed an already-registered project; never add or mutate one.
    localStorage.setItem("opencode.global.dat:server", JSON.stringify({
      projects: { local: [{ worktree, expanded: true }] },
      lastProject: { local: worktree },
    }))
  }, directory)
  await page.goto("/")
  const projects = page.locator('[data-component="home-project-row"]')
  await expect(projects.first()).toBeVisible({ timeout: 30_000 })
  const repo = projects.filter({ hasText: /opencode|OpenFork/i }).first()
  await expect(repo).toBeVisible({ timeout: 20_000 })
  await repo.click()

  const start = page.locator('[data-action="home-new-session"]')
  await expect(start).toBeVisible({ timeout: 20_000 })
  await start.click()
  const picker = page.locator('[data-action="prompt-model"]')
  await expect(picker).toBeVisible({ timeout: 20_000 })
  const rect = await picker.boundingBox()
  if (!rect) throw new Error("Model control was not laid out")
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
  await page.mouse.down()
  const search = page.locator("input[data-model-selector-search]")
  try {
    await expect(search).toBeVisible()
  } finally {
    await page.mouse.up()
  }
  await search.fill("Hy4 Free")
  await expect(page.locator('[data-option-key="workbuddy:hy4free"]')).toBeVisible({ timeout: 25_000 })
  await expect(page.locator('[data-option-key="workbuddy:hy4-preview"]')).toHaveCount(0)
  await search.fill("GPT-6 Astra")
  await expect(page.locator('[data-option-key="workbuddy:gpt-6-astra"]')).toBeVisible({ timeout: 15_000 })
  // No click into a model row: opening/searching the picker is read-only
  // and does not persist a new model selection in the user's environment.
})
