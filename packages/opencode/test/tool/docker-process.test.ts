import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Exit } from "effect"
import type { AppProcess } from "@opencode-ai/core/process"
import { DockerProcess } from "@/docker/process"
import { tmpdir } from "../fixture/fixture"

describe("Docker exact executable resolution", () => {
  test("uses explicit absolute PATH entries, never cwd or relative search", async () => {
    await using tmp = await tmpdir()
    const workspace = path.join(tmp.path, "workspace")
    const nested = path.join(workspace, "bin")
    const host = path.join(tmp.path, "host bin")
    const absent = path.join(tmp.path, "absent")
    const name = process.platform === "win32" ? "docker.exe" : "docker"
    await Promise.all([nested, host].map(dir => fs.mkdir(dir, { recursive: true })))
    const candidates = [workspace, nested, host].map(dir => path.join(dir, name))
    for (const candidate of candidates) {
      // These inert fixture files are never executed.
      await fs.writeFile(candidate, "fixture")
      if (process.platform !== "win32") await fs.chmod(candidate, 0o755)
    }
    const search = [".", "bin", workspace, nested, absent, host].join(path.delimiter)
    expect(await DockerProcess.resolveDockerExecutable({ PATH: search }, workspace)).toBe(await fs.realpath(candidates[2]!))
    expect(await DockerProcess.resolveDockerExecutable({ Path: host }, workspace)).toBe(await fs.realpath(candidates[2]!))
    expect(await DockerProcess.resolveDockerExecutable({ PATH: [".", "", "bin", workspace, nested].join(path.delimiter) }, workspace)).toBeUndefined()
    expect(await DockerProcess.resolveDockerExecutable({}, workspace)).toBeUndefined()
    expect(await DockerProcess.resolveDockerExecutable({ PATH: host }, absent)).toBeUndefined()
    // A nested workdir cannot turn sibling executable files in the approved
    // root into trusted host executables.
    expect(await DockerProcess.resolveDockerExecutable({ PATH: workspace }, nested, workspace)).toBeUndefined()
    expect(await DockerProcess.resolveDockerExecutable({ PATH: host }, nested, workspace)).toBe(await fs.realpath(candidates[2]!))
    expect(await DockerProcess.resolveDockerExecutable({ PATH: host }, host, workspace)).toBeUndefined()
    if (process.platform !== "win32") {
      await fs.chmod(candidates[2]!, 0o644)
      expect(await DockerProcess.resolveDockerExecutable({ PATH: host }, workspace)).toBeUndefined()
    }
  })

  test("does not accept a PATH directory alias resolving into the selected workspace", async () => {
    await using tmp = await tmpdir()
    const workspace = path.join(tmp.path, "workspace")
    const nested = path.join(workspace, "bin")
    const alias = path.join(tmp.path, "alias")
    await fs.mkdir(nested, { recursive: true })
    const binary = path.join(nested, process.platform === "win32" ? "docker.exe" : "docker")
    await fs.writeFile(binary, "fixture")
    if (process.platform !== "win32") await fs.chmod(binary, 0o755)
    await fs.symlink(nested, alias, process.platform === "win32" ? "junction" : "dir")
    expect(await DockerProcess.resolveDockerExecutable({ PATH: alias }, workspace)).toBeUndefined()
  })

  test("rejects a cancelled operation and a noncanonical executable before spawning", async () => {
    let called = false
    const app = { run: () => { called = true; throw new Error("must not spawn") } } as unknown as AppProcess.Interface
    const controller = new AbortController()
    controller.abort()
    const cancelled = await Effect.runPromiseExit(DockerProcess.run(app, {
      argv: ["docker", "version"], cwd: process.cwd(), timeoutMs: 1000, signal: controller.signal,
    }))
    const wrongExecutable = await Effect.runPromiseExit(DockerProcess.run(app, {
      argv: ["not-docker", "version"], cwd: process.cwd(), timeoutMs: 1000,
    }))
    expect(Exit.isFailure(cancelled)).toBe(true)
    expect(Exit.isFailure(wrongExecutable)).toBe(true)
    expect(called).toBe(false)
  })
})
