import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const workflow = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")
const rootConfig = readFileSync(resolve(root, "bunfig.toml"), "utf8")
const appConfig = readFileSync(resolve(root, "packages/app/bunfig.toml"), "utf8")

test("CI App utilities run within the package's actual Bun test root", () => {
  expect(rootConfig).toContain('root = "./do-not-run-tests-from-root"')
  expect(appConfig).toContain('root = "./src"')
  expect(workflow).toContain("      - name: App utility tests\n        working-directory: packages/app\n")
  expect(workflow).toContain("bun test src/utils/limits-format.test.ts src/utils/limits-format-contract.test.ts")
  expect(workflow).not.toContain("bun test packages/app/test/utils")
})

test("CI retains both original usage-window and provider-tier tests", () => {
  const contract = resolve(root, "packages/app/src/utils/limits-format-contract.test.ts")
  const lastGood = resolve(root, "packages/app/src/utils/limits-format.test.ts")
  expect(existsSync(contract)).toBe(true)
  expect(existsSync(lastGood)).toBe(true)
  const content = readFileSync(contract, "utf8")
  expect(content).toContain('from "./limits-format"')
  expect(content).toContain('describe("tier gate"')
  expect(content).toContain('test("tone and color mapping"')
  expect(content).toContain('test("fork windows map onto normalized usage windows"')
})
