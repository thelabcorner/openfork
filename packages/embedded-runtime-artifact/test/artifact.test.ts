import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"

import { buildEmbeddedRuntimeArtifact, inferRuntimeFileRole } from "../src/build"
import { EmbeddedRuntimeArtifactError, type EmbeddedRuntimeArtifactErrorCode } from "../src/errors"
import { EMBEDDED_RUNTIME_MANIFEST_FILE, parseEmbeddedRuntimeManifest } from "../src/manifest"
import { resolveHostTarget } from "../src/platform"
import { verifyEmbeddedRuntimeArtifact } from "../src/verify"
import {
  ACP_CAPABILITIES,
  ACP_EXECUTABLE_PATH,
  HOST_TARGET,
  makeTempDir,
  manifestFor,
  removeDir,
  writeFixtureFiles,
  writeManifest,
} from "./fixtures"

const temps: string[] = []
async function tempRoot(): Promise<string> {
  const dir = await makeTempDir("dr10-verify-")
  temps.push(dir)
  return dir
}

afterEach(async () => {
  while (temps.length > 0) await removeDir(temps.pop()!)
})

async function expectVerifyCode(run: () => Promise<unknown>, code: EmbeddedRuntimeArtifactErrorCode) {
  let thrown: unknown
  try {
    await run()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(EmbeddedRuntimeArtifactError)
  expect((thrown as EmbeddedRuntimeArtifactError).code).toBe(code)
}

async function stageValidArtifact() {
  const root = await tempRoot()
  const files = await writeFixtureFiles(root)
  const manifest = manifestFor(files)
  await writeManifest(root, manifest)
  return { root, manifest }
}

/** Create a plausible ACP runtime tree plus its sources. */
async function acpSources() {
  const dir = await tempRoot()
  const executable = path.posix.join(dir, "openfork.exe")
  const wasm = path.posix.join(dir, "tree-sitter.wasm")
  const native = path.posix.join(dir, "conpty.node")
  const watcher = path.posix.join(dir, "watcher.node")
  await mkdir(dir, { recursive: true })
  await writeFile(executable, "MZ fake acp executable\n", "utf8")
  await writeFile(wasm, "\0asm-fixture", "utf8")
  await writeFile(native, "native-fixture", "utf8")
  await writeFile(watcher, "watcher-fixture", "utf8")
  return { executable, wasm, native, watcher }
}

describe("verifyEmbeddedRuntimeArtifact — happy path", () => {
  test("verifies a staged artifact and resolves the ACP command", async () => {
    const { root, manifest } = await stageValidArtifact()
    const result = await verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET })
    expect(result.manifest.launch.command).toBe(manifest.launch.command)
    expect(result.verifiedFiles).toBe(5)
    expect(result.commandAbsolutePath).toBe(path.posix.join(root, ACP_EXECUTABLE_PATH))
    expect(result.verifiedBytes).toBe(
      manifest.files.reduce((total, file) => total + file.sizeBytes, 0),
    )
  })

  test("verifies an artifact produced by buildEmbeddedRuntimeArtifact", async () => {
    const src = await acpSources()
    const outDir = path.posix.join(await tempRoot(), "openfork-runtime")
    const built = await buildEmbeddedRuntimeArtifact({
      outDir,
      target: HOST_TARGET,
      runtime: { runtimeBuild: "build-1", runtimeVersion: "1.18.34", channel: "dev" },
      capabilities: ACP_CAPABILITIES,
      executable: { from: src.executable, to: ACP_EXECUTABLE_PATH },
      files: [
        { from: src.wasm, to: "wasm/tree-sitter.wasm" },
        { from: src.native, to: "native/node-pty/prebuilds/win32-x64/conpty.node" },
        { from: src.watcher, to: "native/watcher/watcher.node" },
      ],
    })
    expect(built.launch).toEqual({
      command: ACP_EXECUTABLE_PATH,
      args: ["acp"],
      transport: "stdio",
      framing: "ndjson-json-rpc",
      protocolVersion: 1,
    })

    const verified = await verifyEmbeddedRuntimeArtifact(outDir, { host: HOST_TARGET })
    expect(verified.manifest.contentSha256).toBe(built.contentSha256)
    expect(verified.manifest.commandSha256).toBe(built.commandSha256)
    expect(verified.verifiedFiles).toBe(4)
    const roles = new Set(verified.manifest.files.map((file) => file.role))
    expect(roles.has("wasm")).toBe(true)
    expect(roles.has("native")).toBe(true)
    expect(roles.has("executable")).toBe(true)
  })
})

describe("verifyEmbeddedRuntimeArtifact — fail-closed on tree drift", () => {
  test("rejects tampered bytes", async () => {
    const { root } = await stageValidArtifact()
    await writeFile(path.posix.join(root, "native/watcher/watcher.node"), "tampered-longer\n", "utf8")
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "file-size-mismatch")
  })

  test("rejects tampered bytes that preserve length", async () => {
    const { root } = await stageValidArtifact()
    const target = path.posix.join(root, "native/watcher/watcher.node")
    const original = await Bun.file(target).text()
    await writeFile(target, original.replace("watcher", "WATCHER"), "utf8")
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "file-digest-mismatch")
  })

  test("rejects a tampered ACP executable", async () => {
    const { root } = await stageValidArtifact()
    const target = path.posix.join(root, ACP_EXECUTABLE_PATH)
    const original = await Bun.file(target).arrayBuffer()
    const mutated = Buffer.from(original)
    mutated[0] = mutated[0]! ^ 0xff
    await writeFile(target, mutated)
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "file-digest-mismatch")
  })

  test("rejects a missing declared file", async () => {
    const { root } = await stageValidArtifact()
    await rm(path.posix.join(root, "native/watcher/watcher.node"))
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "missing-file")
  })

  test("rejects a missing ACP executable", async () => {
    const { root } = await stageValidArtifact()
    await rm(path.posix.join(root, ACP_EXECUTABLE_PATH))
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "missing-file")
  })

  test("rejects an undeclared extra file", async () => {
    const { root } = await stageValidArtifact()
    await writeFile(path.posix.join(root, "bin/smuggled.wasm"), "\0asm-smuggled", "utf8")
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "undeclared-file")
  })

  test("tolerates an explicitly allowed undeclared file", async () => {
    const { root } = await stageValidArtifact()
    await writeFile(path.posix.join(root, "STAGE.json"), "{}\n", "utf8")
    const result = await verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET, allowUndeclared: ["STAGE.json"] })
    expect(result.verifiedFiles).toBe(5)
  })

  test("rejects a missing manifest", async () => {
    const root = await tempRoot()
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "missing-file")
  })

  test("rejects a manifest that is not valid JSON", async () => {
    const { root } = await stageValidArtifact()
    await writeFile(path.posix.join(root, EMBEDDED_RUNTIME_MANIFEST_FILE), "{ not json", "utf8")
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "manifest-invalid")
  })

  test("rejects an artifact built for another platform", async () => {
    const { root, manifest } = await stageValidArtifact()
    const other = structuredClone(manifest)
    other.target = { platform: "linux", arch: "x64" }
    await writeManifest(root, other)
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "platform-mismatch")
  })

  test("rejects an artifact built for another architecture", async () => {
    const { root, manifest } = await stageValidArtifact()
    const other = structuredClone(manifest)
    other.target = { platform: "win32", arch: "arm64" }
    await writeManifest(root, other)
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "platform-mismatch")
  })

  test("rejects a manifest edited to claim a different command digest", async () => {
    const { root, manifest } = await stageValidArtifact()
    const tampered = structuredClone(manifest)
    tampered.commandSha256 = "3".repeat(64)
    await writeManifest(root, tampered)
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "launch-mismatch")
  })

  test("rejects a manifest file list extended without updating contentSha256", async () => {
    const { root, manifest } = await stageValidArtifact()
    const extended = structuredClone(manifest)
    const extra = { path: "native/other.node", sizeBytes: 4, sha256: "4".repeat(64), role: "native" as const }
    extended.files = [...extended.files, extra].sort((left, right) => (left.path < right.path ? -1 : 1))
    await writeManifest(root, extended)
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "content-digest-mismatch")
  })

  test("rejects a traversing manifestFile override", async () => {
    const { root } = await stageValidArtifact()
    await expectVerifyCode(
      () => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET, manifestFile: "../escape.json" }),
      "unsafe-path",
    )
  })

  test("rejects a symbolic link inside the artifact", async () => {
    const { root } = await stageValidArtifact()
    const link = path.posix.join(root, "bin/link.exe")
    try {
      await symlink(path.posix.join(root, ACP_EXECUTABLE_PATH), link)
    } catch (error) {
      console.warn(`skipped symlink case: ${(error as Error).message}`)
      return
    }
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "unsupported-entry")
  })
})

describe("resolveHostTarget", () => {
  test("maps the current host to a supported target", () => {
    const target = resolveHostTarget(process.platform, process.arch)
    expect(["darwin", "linux", "win32"]).toContain(target.platform)
    expect(["x64", "arm64"]).toContain(target.arch)
  })

  test("rejects an unsupported host platform", () => {
    expect(() => resolveHostTarget("sunos", "x64")).toThrow(EmbeddedRuntimeArtifactError)
  })

  test("rejects an unsupported host architecture", () => {
    expect(() => resolveHostTarget("win32", "ia32")).toThrow(EmbeddedRuntimeArtifactError)
  })
})

describe("buildEmbeddedRuntimeArtifact — fail-closed construction", () => {
  test("refuses to build into a non-empty directory and preserves its content", async () => {
    const src = await acpSources()
    const outDir = await tempRoot()
    await writeFile(path.posix.join(outDir, "existing.txt"), "keep me", "utf8")
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: ACP_CAPABILITIES,
          executable: { from: src.executable, to: ACP_EXECUTABLE_PATH },
        }),
      "manifest-invalid",
    )
    expect(await Bun.file(path.posix.join(outDir, "existing.txt")).text()).toBe("keep me")
  })

  test("rejects two sources targeting the same artifact path", async () => {
    const src = await acpSources()
    const outDir = path.posix.join(await tempRoot(), "out")
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: ACP_CAPABILITIES,
          executable: { from: src.executable, to: "bin/openfork.exe" },
          files: [{ from: src.wasm, to: "bin/openfork.exe" }],
        }),
      "manifest-invalid",
    )
  })

  test("rejects a command destination reserved for the manifest", async () => {
    const src = await acpSources()
    const outDir = path.posix.join(await tempRoot(), "out")
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: ACP_CAPABILITIES,
          executable: { from: src.executable, to: EMBEDDED_RUNTIME_MANIFEST_FILE },
        }),
      "manifest-invalid",
    )
  })

  test("refuses to let a files entry claim the executable role", async () => {
    const src = await acpSources()
    const outDir = path.posix.join(await tempRoot(), "out")
    // A stray .exe in the payload must not be able to become the launch command.
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: ACP_CAPABILITIES,
          executable: { from: src.executable, to: ACP_EXECUTABLE_PATH },
          files: [{ from: src.watcher, to: "bin/other.exe", role: "executable" }],
        }),
      "launch-mismatch",
    )
  })

  test("rejects a missing required source", async () => {
    const src = await acpSources()
    const outDir = path.posix.join(await tempRoot(), "out")
    const absent = path.posix.join(await tempRoot(), "absent.wasm")
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: ACP_CAPABILITIES,
          executable: { from: src.executable, to: ACP_EXECUTABLE_PATH },
          files: [{ from: absent, to: "wasm/absent.wasm" }],
        }),
      "missing-file",
    )
  })

  test("rejects a missing ACP executable", async () => {
    const outDir = path.posix.join(await tempRoot(), "out")
    const absent = path.posix.join(await tempRoot(), "absent.exe")
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: ACP_CAPABILITIES,
          executable: { from: absent, to: ACP_EXECUTABLE_PATH },
        }),
      "missing-file",
    )
  })

  test("skips a missing optional source", async () => {
    const src = await acpSources()
    const outDir = path.posix.join(await tempRoot(), "out")
    const absent = path.posix.join(await tempRoot(), "absent.wasm")
    const manifest = await buildEmbeddedRuntimeArtifact({
      outDir,
      target: HOST_TARGET,
      runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
      capabilities: ACP_CAPABILITIES,
      executable: { from: src.executable, to: ACP_EXECUTABLE_PATH },
      files: [{ from: absent, to: "wasm/absent.wasm", required: false }],
    })
    expect(manifest.files.map((file) => file.path)).toEqual([ACP_EXECUTABLE_PATH])
  })

  test("writes the manifest last, so the built tree verifies immediately", async () => {
    const src = await acpSources()
    const outDir = path.posix.join(await tempRoot(), "out")
    await buildEmbeddedRuntimeArtifact({
      outDir,
      target: HOST_TARGET,
      runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
      capabilities: ACP_CAPABILITIES,
      executable: { from: src.executable, to: ACP_EXECUTABLE_PATH },
    })
    const raw = await Bun.file(path.posix.join(outDir, EMBEDDED_RUNTIME_MANIFEST_FILE)).json()
    expect(() => parseEmbeddedRuntimeManifest(raw)).not.toThrow()
  })
})

describe("inferRuntimeFileRole", () => {
  test("classifies wasm and native binaries separately", () => {
    expect(inferRuntimeFileRole("wasm/tree-sitter.wasm")).toBe("wasm")
    expect(inferRuntimeFileRole("native/pty.node")).toBe("native")
  })

  test("classifies Windows native payload shipped by path", () => {
    expect(inferRuntimeFileRole("native/node-pty/prebuilds/win32-x64/conpty.dll")).toBe("native")
    expect(inferRuntimeFileRole("native/node-pty/prebuilds/win32-x64/OpenConsole.exe")).toBe("native")
  })

  test("never infers the executable role, so a stray exe cannot claim launch", () => {
    expect(inferRuntimeFileRole("bin/openfork.exe")).not.toBe("executable")
  })

  test("falls back to asset", () => {
    expect(inferRuntimeFileRole("licenses/NOTICE.txt")).toBe("asset")
  })
})