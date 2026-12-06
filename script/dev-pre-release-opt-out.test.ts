import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const workflow = readFileSync(resolve(root, ".github/workflows/dev-pre-release.yml"), "utf8")
const ci = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")

const notes = workflow.split("\n  notes:\n")[1]?.split("\n  build-cli:\n")[0] ?? ""
const cli = workflow.split("\n  build-cli:\n")[1]?.split("\n  build-desktop:\n")[0] ?? ""
const desktop = workflow.split("\n  build-desktop:\n")[1]?.split("\n  release:\n")[0] ?? ""
const publish = workflow.split("\n  release:\n")[1] ?? ""

test("an explicit release opt-out gates draft creation but not manual dispatch", () => {
  expect(notes).toMatch(
    /if: >-\s*\n\s*github\.event_name != 'push' \|\|\s*\n\s*!contains\(github\.event\.head_commit\.message, '\[skip release\]'\)/,
  )
  expect(workflow).toContain("workflow_dispatch:")
  expect(workflow).toMatch(/push:\s*\n\s*branches: \[main\]/)
})

test("all release jobs require the gated notes producer and CI remains independent", () => {
  expect(cli).toMatch(/needs: notes/)
  expect(desktop).toMatch(/needs: notes/)
  expect(publish).toContain("needs: [notes, build-cli, build-desktop]")
  expect(publish).toContain("needs.build-cli.result == 'success'")
  expect(ci).toMatch(/push:\s*\n\s*branches: \[main\]/)
  expect(ci).not.toContain("[skip release]")
})
