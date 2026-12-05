import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { nodeProcessPort } from "../../src/claude/process"

const testWindows = process.platform === "win32" ? test : test.skip

describe("Claude process port", () => {
  testWindows("runs a Windows .cmd shim through cmd.exe without double-quoting its command", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "openfork-claude-cmd-"))
    const marker = path.join(dir, "marker.txt")
    const shim = path.join(dir, "fixture.cmd")
    writeFileSync(shim, `@echo off\r\necho ok>"${marker}"\r\nexit /b 0\r\n`)
    try {
      const result = await nodeProcessPort.exec(shim, ["auth", "logout"], {
        env: process.env,
        timeoutMs: 10_000,
      })
      expect(result.code).toBe(0)
      expect(result.stderr).not.toContain("is not recognized")
      expect(existsSync(marker)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
