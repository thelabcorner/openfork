import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import which from "which"
import { windowsGitNativeCandidate } from "../../src/windows-git-native-executable"

const windows = process.platform === "win32"
const envPath = () => {
  const entries = Object.entries(process.env).filter(([key]) => key.toLowerCase() === "path")
  return entries.length === 1 ? entries[0]![1] : undefined
}

describe("asynchronous native Windows git.exe resolver", () => {
  test("only matches the literal git command on Windows, never generic shims or shells", async () => {
    expect(windowsGitNativeCandidate("node", {}, "win32")).toBeUndefined()
    expect(windowsGitNativeCandidate("GIT", {}, "win32")).toBeUndefined()
    expect(windowsGitNativeCandidate("git.cmd", {}, "win32")).toBeUndefined()
    expect(windowsGitNativeCandidate("git", { shell: true }, "win32")).toBeUndefined()
    expect(windowsGitNativeCandidate("git", {}, "linux")).toBeUndefined()
  })

  test("resolves an existing native git.exe and coalesces identical lookups", async () => {
    if (!windows) return
    const pathValue = envPath()
    if (!pathValue) throw new Error("Windows test requires one effective PATH")
    const opts = { env: process.env }
    const pending = windowsGitNativeCandidate("git", opts)
    const again = windowsGitNativeCandidate("git", opts)
    expect(pending).toBeDefined()
    expect(again).toBe(pending)
    const selected = await pending
    const original = which.sync("git", { path: pathValue, nothrow: true })
    expect(selected?.toLowerCase()).toBe(original?.toLowerCase())
    expect(selected).toMatch(/\.exe$/i)
    expect((await fs.stat(selected!)).isFile()).toBe(true)
  })

  test("preserves a PATH-first cmd shim and never substitutes a later git.exe", async () => {
    if (!windows) return
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openfork-git-shim-"))
    try {
      await fs.writeFile(path.join(dir, "git.cmd"), "@echo off\r\necho path-first-cmd\r\n")
      const current = envPath()
      if (!current) throw new Error("missing PATH")
      const pathValue = [dir, current].join(path.win32.delimiter)
      const original = which.sync("git", { path: pathValue, nothrow: true })
      expect(original?.toLowerCase()).toContain("git.cmd")
      const found = await windowsGitNativeCandidate("git", {
        env: { Path: pathValue, PATHEXT: process.env.PATHEXT },
      })
      expect(found).toBeUndefined()
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("rejects ambiguous PATH, cwd-dependent PATH and changed PATHEXT", async () => {
    if (!windows) return
    const current = envPath()
    if (!current) throw new Error("missing PATH")
    expect(windowsGitNativeCandidate("git", {
      env: { Path: current, PATH: current },
    })).toBeUndefined()
    expect(windowsGitNativeCandidate("git", {
      env: { Path: ".;" + current },
    })).toBeUndefined()
    expect(windowsGitNativeCandidate("git", {
      env: { Path: current, PATHEXT: ".CMD;.EXE" },
    })).toBeUndefined()
    expect(windowsGitNativeCandidate("git", {
      cwd: "./another-directory",
      env: { Path: current },
    })).toBeUndefined()
  })

  test("fails open to cross-spawn for an unavailable executable without mutating cwd", async () => {
    if (!windows) return
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openfork-git-absent-"))
    try {
      const originalCwd = process.cwd()
      expect(await windowsGitNativeCandidate("git", { env: { Path: dir } })).toBeUndefined()
      expect(process.cwd()).toBe(originalCwd)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
