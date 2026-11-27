import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { manifest, validateBachTool } from "./build-bach-preview"

const temp: string[] = []
const initialEnv = {
  file: process.env.OPENFORK_BACH_EXE,
  digest: process.env.OPENFORK_BACH_SHA256,
}
async function scratch() {
  const dir = await mkdtemp(path.join(tmpdir(), "openfork-bach-preview-test-"))
  temp.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of temp.splice(0)) await rm(dir, { recursive: true, force: true })
  if (initialEnv.file === undefined) delete process.env.OPENFORK_BACH_EXE
  else process.env.OPENFORK_BACH_EXE = initialEnv.file
  if (initialEnv.digest === undefined) delete process.env.OPENFORK_BACH_SHA256
  else process.env.OPENFORK_BACH_SHA256 = initialEnv.digest
})

describe("Bach Dev installer input verification", () => {
  test("bundled native node_modules paths are included in the payload fingerprint", async () => {
    const dir = await scratch()
    const moduleDir = path.join(dir, "resources", "app.asar.unpacked", "node_modules", "native")
    await mkdir(moduleDir, { recursive: true })
    const binary = path.join(moduleDir, "pty.node")
    await writeFile(binary, "native version 1")
    const previous = await manifest(dir)
    expect(previous.files).toBe(1)
    expect(previous.bytes).toBe(16)
    await writeFile(binary, "native version 2")
    const changed = await manifest(dir)
    expect(changed.files).toBe(1)
    expect(changed.bytes).toBe(previous.bytes)
    expect(changed.sha256).not.toBe(previous.sha256)
    await writeFile(binary, "native version 1")
    expect((await manifest(dir)).sha256).toBe(previous.sha256)
  })

  test("missing executable fails before any packaging command", async () => {
    process.env.OPENFORK_BACH_EXE = path.join(await scratch(), "not-installed.exe")
    await expect(validateBachTool()).rejects.toThrow("Pinned Bach not found")
  })

  test("unapproved binaries and malformed expected digests fail closed", async () => {
    const dir = await scratch()
    const executable = path.join(dir, "bach.exe")
    await writeFile(executable, "not the pinned executable")
    process.env.OPENFORK_BACH_EXE = executable
    process.env.OPENFORK_BACH_SHA256 = "z".repeat(64)
    await expect(validateBachTool()).rejects.toThrow("must be a SHA-256")
    process.env.OPENFORK_BACH_SHA256 = "0".repeat(64)
    await expect(validateBachTool()).rejects.toThrow("checksum mismatch")
  })
})
