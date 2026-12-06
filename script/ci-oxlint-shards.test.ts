import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { codeInputs, lintArguments, lintProject, lintShards, shardSize } from "./ci-oxlint-shards"

const root = resolve(import.meta.dir, "..")
const workflow = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")
const oxlint = readFileSync(resolve(root, ".oxlintrc.json"), "utf8")

test("Git-owned code paths are sorted and deduplicated without losing whitespace", () => {
  const names = ["packages/a/src/a.ts", "space name/file.tsx", "README.md",
    "packages/a/src/a.ts", "b.mjs", "c.cts", "d.cjs", "e.mts", "f.js",
    "g.jsx", "custom/with;semicolon.ts"]
  expect(codeInputs(names.join("\0") + "\0")).toEqual([
    "b.mjs", "c.cts", "custom/with;semicolon.ts", "d.cjs", "e.mts",
    "f.js", "g.jsx", "packages/a/src/a.ts", "space name/file.tsx",
  ])
})

test("shards cover each source file exactly once", () => {
  const files = Array.from({ length: 259 }, (_, i) => "packages/a/src/" + i + ".ts")
  const chunks = lintShards(files)
  expect(shardSize).toBe(128)
  expect(chunks.map((x) => x.length)).toEqual([128, 128, 3])
  expect(chunks.flat()).toEqual(files)
  expect(() => lintShards(files, 0)).toThrow()
})

test("each subprocess retains root type-aware config and warnings", () => {
  expect(lintArguments(["a file.ts", "b.tsx"])).toEqual(["oxlint", "--threads=1", "a file.ts", "b.tsx"])
  expect(oxlint).toContain('"typeAware": true')
  expect(oxlint).toContain('"typescript/no-floating-promises": "warn"')
  expect(workflow).toContain("bun script/ci-oxlint-shards.ts || status=$?")
  expect(workflow).toContain("GOMAXPROCS: '1'")
  expect(workflow).toContain("GOMEMLIMIT: '1536MiB'")
  expect(workflow).toContain('exit "$status"')
})


test("shards do not mix distinct TypeScript project graphs", () => {
  expect(lintProject("packages/app/src/index.ts")).toBe("packages/app")
  expect(lintProject("packages/app/e2e/utils/mock-server.ts")).toBe("packages/app/e2e")
  expect(lintProject("packages/core/src/index.ts")).toBe("packages/core")
  const files = ["packages/core/src/one.ts", "packages/app/src/a.ts",
    "packages/core/src/two.ts", "packages/app/e2e/a.ts"]
  const groups = lintShards(files, 2, (file) => file.startsWith("packages/core/") ? "core" : file.startsWith("packages/app/e2e/") ? "app-e2e" : "app")
  expect(groups).toEqual([["packages/core/src/one.ts", "packages/core/src/two.ts"],
    ["packages/app/src/a.ts"], ["packages/app/e2e/a.ts"]])
  expect(groups.flat()).toEqual(files.filter((x) => x.includes("core")).concat(files.filter((x) => x.includes("app") && !x.includes("e2e")),files.filter((x) => x.includes("e2e"))))
})


test("actual Git-owned code corpus is partitioned without skips or duplication", () => {
  const git = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  expect(git.status).toBe(0)
  const expected = codeInputs(git.stdout)
  const partitions = lintShards(expected)
  const actual = partitions.flat()
  expect(expected.length).toBeGreaterThan(6000)
  expect(actual.length).toBe(expected.length)
  expect([...actual].sort()).toEqual(expected)
  expect(new Set(actual).size).toBe(expected.length)
  expect(partitions.every((group) => group.length > 0 && group.length <= shardSize)).toBe(true)
  expect(partitions.every((group) => group.every((file) => lintProject(file) === lintProject(group[0]!)))).toBe(true)
})
