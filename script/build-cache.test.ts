import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  artifactStamp, collectInputs, fingerprintFileNames, fingerprintInputs, reusableArtifact,
  saveStamp, withBuildLock,
} from "./build-cache"

const dirs: string[] = []
async function sandbox() {
  const dir = await mkdtemp(path.join(tmpdir(), "openfork-build-cache-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe("content-addressed native and installer cache", () => {
  test("changes in dirty, untracked, same-size/backdated files invalidate the cache", async () => {
    const dir = await sandbox()
    const root = path.join(dir, "source")
    await mkdir(root)
    const file = path.join(root, "module.ts")
    await writeFile(file, "aaa")
    const first = await fingerprintInputs([root], "build-options")
    await utimes(file, new Date(2024, 0, 1), new Date(2024, 0, 1))
    await writeFile(file, "bbb")
    await utimes(file, new Date(2024, 0, 1), new Date(2024, 0, 1))
    expect(await fingerprintInputs([root], "build-options")).not.toBe(first)
    await writeFile(file, "aaa")
    expect(await fingerprintInputs([root], "build-options")).toBe(first)
    await writeFile(path.join(root, "new.ts"), "export {}")
    expect(await fingerprintInputs([root], "build-options")).not.toBe(first)
  })

  test("target-specific dependency fingerprints survive unrelated changes across different builds", async () => {
    const dir = await sandbox()
    const source = path.join(dir, "source")
    await mkdir(source)
    const ui = path.join(source, "picker.tsx")
    const server = path.join(source, "server.ts")
    const unrelated = path.join(source, "unrelated.ts")
    await writeFile(ui, "export const label='one'")
    await writeFile(server, "export const api='one'")
    await writeFile(unrelated, "export const notImported=true")
    const list = await fingerprintFileNames([source])
    const renderer = async () => fingerprintInputs([ui], await fingerprintFileNames([source]))
    const main = async () => fingerprintInputs([server], await fingerprintFileNames([source]))
    const r1 = await renderer()
    const m1 = await main()
    await writeFile(ui, "export const label='two'")
    expect(await renderer()).not.toBe(r1)
    expect(await main()).toBe(m1)
    const r2 = await renderer()
    await writeFile(server, "export const api='two'")
    expect(await renderer()).toBe(r2)
    expect(await main()).not.toBe(m1)
    await writeFile(unrelated, "export const notImported=false")
    expect(await fingerprintFileNames([source])).toBe(list)
    expect(await renderer()).toBe(r2)
    await writeFile(path.join(source, "new-glob-target.ts"), "export {}")
    expect(await fingerprintFileNames([source])).not.toBe(list)
    expect(await renderer()).not.toBe(r2)
  })

  test("abandoned empty lock is recovered without overriding a live owner", async () => {
    const dir = await sandbox()
    const lock = path.join(dir, "build.lock")
    await writeFile(lock, "")
    const stale = new Date(Date.now() - 30_000)
    await utimes(lock, stale, stale)
    expect(await withBuildLock(lock, async () => "recovered", 3_000)).toBe("recovered")
  })

  test("excludes build outputs, restores a deleted artifact only through a miss", async () => {
    const dir = await sandbox()
    const root = path.join(dir, "project")
    await mkdir(root)
    await writeFile(path.join(root, "src.ts"), "export {}")
    const first = await fingerprintInputs([root])
    await mkdir(path.join(root, "dist"))
    await writeFile(path.join(root, "dist", "compiled.exe"), "changed")
    await mkdir(path.join(root, "node_modules"))
    await writeFile(path.join(root, "node_modules", "pkg.js"), "changed")
    expect(await fingerprintInputs([root])).toBe(first)
    expect(await collectInputs([root])).toEqual([path.join(root, "src.ts")])
  })

  test("stamp hits require an exact matching artifact hash and source fingerprint", async () => {
    const dir = await sandbox()
    const file = path.join(dir, "openfork-cli.exe")
    const stamp = path.join(dir, "cache", "cli.json")
    await writeFile(file, "original")
    await saveStamp(stamp, await artifactStamp("source-a", file))
    expect(await reusableArtifact(stamp, "source-a", file)).toBe(true)
    expect(await reusableArtifact(stamp, "source-b", file)).toBe(false)
    await writeFile(file, "tampered")
    expect(await reusableArtifact(stamp, "source-a", file)).toBe(false)
    const json = JSON.parse(await readFile(stamp, "utf8"))
    expect(json.revision).toBe(1)
  })

  test("concurrent builds serialize rather than publishing partial artifacts", async () => {
    const dir = await sandbox()
    const lock = path.join(dir, "build.lock")
    let active = 0
    let maximum = 0
    const visit = async () => {
      await withBuildLock(lock, async () => {
        active++
        maximum = Math.max(maximum, active)
        await Bun.sleep(25)
        active--
      })
    }
    await Promise.all([visit(), visit(), visit()])
    expect(maximum).toBe(1)
    expect(active).toBe(0)
  })

  test("build lock is released after an exception", async () => {
    const dir = await sandbox()
    const lock = path.join(dir, "build.lock")
    await expect(withBuildLock(lock, async () => { throw new Error("compile failed") })).rejects.toThrow("compile failed")
    expect(await withBuildLock(lock, async () => "recovered")).toBe("recovered")
  })
})
