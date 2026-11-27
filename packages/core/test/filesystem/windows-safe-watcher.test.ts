import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ignoredWindowsEvent, makeWindowsSafeWatcher } from "../../src/filesystem/windows-safe-watcher"

describe("Windows safe watcher", () => {
  test("preserves native ignore and protected path boundaries in JavaScript", () => {
    const root = path.resolve("C:/projects/example")
    const filename = path.join("src", "widget.ts")
    expect(ignoredWindowsEvent(root, filename, ["node_modules", "**/*.log"])).toBe(false)
    expect(ignoredWindowsEvent(root, path.join("node_modules", "pkg", "index.js"), ["node_modules"])).toBe(true)
    expect(ignoredWindowsEvent(root, path.join("src", "build.log"), ["**/*.log"])).toBe(true)
    expect(ignoredWindowsEvent(root, path.join("out", "private.txt"), [path.join(root, "out")])).toBe(true)
    expect(ignoredWindowsEvent(root, path.join("out-other", "public.txt"), [path.join(root, "out")])).toBe(false)
    expect(ignoredWindowsEvent(root, ".." + path.sep + "outside.txt", [])).toBe(true)
    expect(ignoredWindowsEvent(root, path.join("src", "deep", "trace.log"), ["**/*.log"])).toBe(true)
    expect(
      ignoredWindowsEvent(root, path.join("nested", "long-" + "x".repeat(280) + ".ts"), ["**/*.log"]),
    ).toBe(false)
  })

  const windowsTest = process.platform === "win32" ? test : test.skip
  windowsTest("delivers filesystem notifications without loading Parcel native watcher", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "openfork-safe-watch-"))
    const file = path.join(root, "src", "changed.ts")
    let unsubscribe: (() => Promise<void>) | undefined
    try {
      await mkdir(path.dirname(file))
      let resolve!: () => void
      const changed = new Promise<void>((done) => (resolve = done))
      const subscription = await makeWindowsSafeWatcher().subscribe(root, (_error, updates) => {
        if (updates.some((update) => update.path === file)) resolve()
      })
      unsubscribe = () => subscription.unsubscribe()
      await writeFile(file, "one")
      await Promise.race([
        changed,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("watcher did not deliver a file change")), 3000)),
      ])
      await unsubscribe()
      await unsubscribe()
    } finally {
      await unsubscribe?.()
      await rm(root, { recursive: true, force: true })
    }
  })
})