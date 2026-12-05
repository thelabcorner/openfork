import { expect, test } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const directory = "C:/OpenCode/WorkBuddyCatalogPickerE2E"
const model = (id: string, name: string) => ({
  id,
  name,
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 200_000, output: 16_384 },
  capabilities: {
    attachment: false,
    toolcall: true,
    reasoning: false,
    input: { text: true, image: false, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
  },
})

const workload = {
  inputTokens: 1_200, cacheReadTokens: 54_000, cacheWriteTokens: 800,
  outputTokens: 1_100, reasoningTokens: 500, contextTokens: 56_000,
  generationTokens: 1_600, totalTokens: 57_600,
}
const forkGeneralUsage = {
  source: "personal-general",
  fingerprint: "general-v1:workbuddy-catalog-e2e",
  fallback: workload,
  typical: workload,
  corpus: [],
  evidence: { observations: 0, requestEffectiveSamples: 0, sessionEffectiveSamples: 0 },
  models: [],
}
const forkCapacity = {
  providerID: "workbuddy",
  priorStatus: "ok",
  priorFetchedAt: 0,
  routed: [],
  accounts: [],
  providers: [],
  generalUsage: forkGeneralUsage,
}

const updatedModels = {
  hy4free: model("hy4free", "Hy4 Free"),
  hy3: model("hy3", "Hy3 Free"),
  "deepseek-v4.1-flash-sg": model("deepseek-v4.1-flash-sg", "DeepSeek V4.1 Flash"),
  "gpt-6-astra": model("gpt-6-astra", "GPT-6 Astra"),
  "gpt-6-sol": model("gpt-6-sol", "GPT-6 Sol"),
  "gpt-6-luna": model("gpt-6-luna", "GPT-6 Luna"),
  "gpt-6.1-sol": model("gpt-6.1-sol", "GPT-6.1 Sol"),
}

async function setup(
  page: import("@playwright/test").Page,
  status: "fresh" | "degraded" = "fresh",
  accountVariants = false,
) {
  const liveModels = {
    ...updatedModels,
    ...(accountVariants ? {
      "hy4free@wb-fixture-a": model("hy4free@wb-fixture-a", "Hy4 Free (Fixture A)"),
      "hy4free@wb-fixture-b": model("hy4free@wb-fixture-b", "Hy4 Free (Fixture B)"),
    } : {}),
  }
  let refreshed = false
  let refreshes = 0
  let providerReads = 0
  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: "proj_workbuddy_picker_e2e",
      worktree: directory,
      vcs: "git",
      name: "WorkBuddyCatalogPickerE2E",
      time: { created: 1_700_000_000_000, updated: 1_700_000_000_000 },
      sandboxes: [],
    },
    provider: () => {
      providerReads++
      return {
        all: [{
          id: "workbuddy",
          name: "WorkBuddy",
          models: refreshed ? liveModels : { "hy4-preview": model("hy4-preview", "Old Hy4 Preview") },
        }],
        connected: ["workbuddy"],
        default: { providerID: "workbuddy", modelID: "hy4-preview" },
      }
    },
    sessions: [],
    pageMessages: () => ({ items: [] }),
    forkGeneralUsage,
    forkCapacity,
    fileList: (path) => path ? [] : [{
      name: "WorkBuddyCatalogPickerE2E", path: "WorkBuddyCatalogPickerE2E",
      absolute: directory, type: "directory", ignored: false,
    }],
    findFiles: () => ["WorkBuddyCatalogPickerE2E"],
  })
  await page.route("**/provider/workbuddy/catalog/refresh**", async (route) => {
    const request = route.request()
    expect(request.method()).toBe("POST")
    const url = new URL(request.url())
    expect(url.searchParams.get("directory")?.replace(/\\/g, "/")).toBe(directory)
    refreshes++
    refreshed = true
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        providerID: "workbuddy",
        status,
        modelCount: Object.keys(liveModels).length,
        lastSuccessAt: Date.now(),
        rates: {
          hy4free: accountVariants
            ? { credits: 0, creditsFree: false, creditsLabel: "" } // conflicting account rates: neutral means unknown
            : { credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionLabel: "Free now" },
          ...(accountVariants ? {
            "hy4free@wb-fixture-a": { credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionLabel: "Free now" },
            "hy4free@wb-fixture-b": { credits: 0.29, creditsFree: false, creditsLabel: "x0.29" },
          } : {}),
          hy3: { credits: 0, creditsFree: true, creditsLabel: "x0.00" },
          "deepseek-v4.1-flash-sg": { credits: 0.11, creditsFree: false, creditsLabel: "x0.11" },
          "gpt-6-astra": { credits: 6.67, creditsFree: false, creditsLabel: "x6.67" },
        },
        diagnostics: {
          checkedAccounts: 1, lastCheckedAt: Date.now(),
          global: { "http-2xx": 1 },
          enterprise: { [status === "degraded" ? "http-5xx" : "not-applicable"]: 1 },
          cachedEnterpriseAccounts: status === "degraded" ? 1 : 0,
        },
      }),
    })
  })
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("opencode.global.dat:server", JSON.stringify({ projects: { local: [] } }))
  })
  await page.goto("/")
  const addProject = page.locator('[data-action="home-add-project-row"]')
  await expectAppVisible(addProject)
  await addProject.click()
  await page.locator("[data-directory-path]").click()
  await page.locator('[data-action="home-new-session"]').click()
  const picker = page.locator('[data-action="prompt-model"]')
  await expectAppVisible(picker)
  return {
    picker,
    calls: () => refreshes,
    providerReads: () => providerReads,
  }
}

async function openPicker(page: import("@playwright/test").Page, picker: import("@playwright/test").Locator) {
  const box = await picker.boundingBox()
  if (!box) throw new Error("Model picker control is not laid out")
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  // The Kobalte menu opens on pointerdown. Park the release over the search
  // input so the gesture cannot click through the newly portalled menu.
  await page.mouse.down()
  const search = page.locator("input[data-model-selector-search]")
  try {
    await expect(search).toBeVisible()
    const target = await search.boundingBox()
    if (target) await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2)
  } finally {
    await page.mouse.up()
  }
  return search
}

test("WorkBuddy picker revalidates on open, replaces stale roster and selects a current model", async ({ page }) => {
  const fixture = await setup(page)
  const search = await openPicker(page, fixture.picker)
  const hy4free = page.locator('[data-option-key="workbuddy:hy4free"]')
  await expect(hy4free).toBeVisible()
  await expect(page.locator('[data-option-key="workbuddy:hy4-preview"]')).toHaveCount(0)
  expect(fixture.calls()).toBeGreaterThanOrEqual(1)
  expect(fixture.providerReads()).toBeGreaterThanOrEqual(2)
  await search.fill("Astra")
  await expect(page.locator('[data-option-key="workbuddy:gpt-6-astra"]')).toBeVisible()
  await search.fill("")
  await hy4free.click()
  await expect(fixture.picker).toContainText("Hy4 Free")
  await expect(search).toHaveCount(0)
  // A selected model stays available without another catalog request.
  expect(fixture.calls()).toBe(1)
})


test("account-variant WorkBuddy submenu pins exact account without treating conflicting neutral rates as free", async ({ page }) => {
  const fixture = await setup(page, "fresh", true)
  const search = await openPicker(page, fixture.picker)
  await search.fill("Hy4 Free")
  const row = page.locator('[data-option-key="workbuddy:hy4free"]')
  await expect(row).toBeVisible()
  // Per-account pricing conflicts are not evidence the automatic route is
  // globally free, even if one credential offers the promotion.
  await expect(row).not.toContainText("Free now")
  await row.press("Enter")
  const submenu = page.locator("[data-model-selector-submenu]")
  await expect(submenu).toBeVisible()
  await expect(submenu.locator('[data-slot="pick-row"][aria-label="Fixture A"]')).toBeVisible()
  const paid = submenu.locator('[data-slot="pick-row"][aria-label="Fixture B"]')
  await expect(paid).toBeVisible()
  await paid.click()
  // A concrete account must survive the close/unmount lifecycle and become
  // the execution model, not simply dismiss the submenu without committing.
  await expect(fixture.picker).toContainText("Hy4 Free (Fixture B)")
  await expect(search).toHaveCount(0)

  // Recent groups use a different navigation key than regular catalog rows.
  // Look up the semantic menu item rather than assuming a stale nav key.
  await openPicker(page, fixture.picker)
  const reopened = page.getByRole("menuitem", { name: /Hy4 Free, 2 accounts/ }).first()
  await expect(reopened).toBeVisible()
  await reopened.press("Enter")
  // A recent search result may itself be a qualified variant. Group selection
  // must stay lit even if the visible row isn't the canonical bare model.
  await expect(reopened).toHaveAttribute("data-selected-model", "")
  await expect(page.locator('[data-model-selector-submenu] [data-slot="pick-row"][aria-label="Fixture B"][data-selected]')).toBeVisible()
})

test("partial upstream outage retains current models and communicates degraded freshness", async ({ page }) => {
  const fixture = await setup(page, "degraded")
  await openPicker(page, fixture.picker)
  await expect(page.locator('[data-option-key="workbuddy:hy4free"]')).toBeVisible()
  await expect(page.getByRole("status").filter({ hasText: "WorkBuddy catalog partly refreshed" })).toBeVisible()
  expect(fixture.calls()).toBe(1)
})
