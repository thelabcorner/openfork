import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const ci = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")
const oxlint = readFileSync(resolve(root, ".oxlintrc.json"), "utf8")

test("CI retains type-aware lint across all inputs with bounded workers", () => {
  const lint = ci.split("\n      - name: Lint\n")[1]?.split("\n      - name: Typecheck\n")[0] ?? ""
  expect(lint).toContain("GOMAXPROCS: '1'")
  expect(lint).toContain("bun script/ci-oxlint-shards.ts")
  expect(lint).not.toContain("continue-on-error")
  expect(lint).not.toContain("--no-type-aware")
  expect(lint).toContain('exit "$status"')
  expect(oxlint).toContain('"typeAware": true')
  expect(oxlint).toContain('"typescript/no-floating-promises": "warn"')
})

test("CI preserves OOM evidence and propagates the lint exit status", () => {
  const lint = ci.split("\n      - name: Lint\n")[1]?.split("\n      - name: Typecheck\n")[0] ?? ""
  expect(lint).toContain("/sys/fs/cgroup/memory.events")
  expect(lint).toContain('before_oom="$(awk')
  expect(lint).toContain('after_oom="$(awk')
  expect(lint).toContain("status=0")
  expect(lint).toContain("|| status=$?")
  expect(lint).toContain('exit "$status"')
})
