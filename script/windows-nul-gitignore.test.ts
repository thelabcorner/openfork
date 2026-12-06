import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"

// Git must not enumerate the reserved Win32 NUL device alias as a Core source
// file. Turbo's filesystem hasher fails with ERROR_INVALID_FUNCTION otherwise.
test("Windows NUL alias is ignored without hiding normal Core source", () => {
  const repo = resolve(import.meta.dir, "..")
  const ignored = spawnSync(
    "git",
    ["check-ignore", "-v", "--no-index", "--", "packages/core/NUL"],
    { cwd: repo, encoding: "utf8" },
  )
  expect(ignored.status).toBe(0)
  expect(ignored.stdout).toContain("/packages/core/NUL")

  const normal = spawnSync(
    "git",
    ["check-ignore", "-q", "--no-index", "--", "packages/core/src/event.ts"],
    { cwd: repo, encoding: "utf8" },
  )
  expect(normal.status).toBe(1)
})
