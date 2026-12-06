import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const workflow = readFileSync(resolve(import.meta.dir, "../.github/workflows/ci.yml"), "utf8")

test("homelab CI leaves bounded time for all gates after semantic lint", () => {
  const match = workflow.match(/^[ \t]*timeout-minutes:\s*(\d+)/m)
  expect(match).not.toBeNull()
  const minutes = Number(match?.[1])
  expect(minutes).toBeGreaterThanOrEqual(60)
  expect(minutes).toBeLessThanOrEqual(75)
  expect(workflow).toContain("cancel-in-progress: true")
  for (const step of ["Lint", "Typecheck", "Desktop worktree-store packaging tests",
    "App utility tests", "Shared model-select tests", "Mobile tests"]) {
    expect(workflow).toContain("- name: " + step)
  }
})
