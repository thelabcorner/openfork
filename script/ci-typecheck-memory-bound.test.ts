import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const workflow = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")
const turbo = JSON.parse(readFileSync(resolve(root, "turbo.json"), "utf8")) as {
  tasks: { typecheck: { passThroughEnv: string[] } }
  globalPassThroughEnv: string[]
}

test("hosted Typecheck retains all projects and bounds Go memory/process concurrency", () => {
  expect(workflow).toContain("      - name: Typecheck\n        env:\n")
  expect(workflow).toContain("GOMAXPROCS: '2'")
  expect(workflow).toContain("GOMEMLIMIT: '1536MiB'")
  expect(workflow).toContain("run: bun turbo typecheck --concurrency=1")
  expect(workflow).not.toContain("typecheck --filter=")
  expect(workflow).not.toContain("continue-on-error")
})

test("Turbo strict-mode forwards only the explicit Go limiter variables", () => {
  expect(turbo.tasks.typecheck.passThroughEnv).toEqual(["GOMAXPROCS", "GOMEMLIMIT"])
  expect(turbo.globalPassThroughEnv).not.toContain("*")
  expect(workflow).toContain("timeout-minutes: 60")
  for (const name of ["Desktop worktree-store packaging tests", "App utility tests",
    "Shared model-select tests", "Mobile tests"]) {
    expect(workflow).toContain("- name: " + name)
  }
})
