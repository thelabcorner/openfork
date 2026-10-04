import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"

import { buildEmbeddedRuntimeArtifact, inferRuntimeFileRole } from "../src/build"
import { EmbeddedRuntimeArtifactError, type EmbeddedRuntimeArtifactErrorCode } from "../src/errors"
import {
  EMBEDDED_RUNTIME_MANIFEST_FILE,
  type EmbeddedRuntimeManifest,
  parseEmbeddedRuntimeManifest,
} from "../src/manifest"
import { resolveHostTarget } from "../src/platform"
import { verifyEmbeddedRuntimeArtifact } from "../src/verify"
import {
  DEFAULT_CAPABILITIES,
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

async function stageValidArtifact(): Promise<{ root: string; manifest: EmbeddedRuntimeManifest }> {
  const root = await tempRoot()
  const files = await writeFixtureFiles(root)
  const manifest = manifestFor(files)
  await writeManifest(root, manifest)
  return { root, manifest }
}

describe("verifyEmbeddedRuntimeArtifact — happy path", () => {
  test("verifies a staged artifact and resolves the entrypoint", async () => {
    const { root, manifest } = await stageValidArtifact()
    const result = await verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET })
    expect(result.manifest.entrypoint).toBe(manifest.entrypoint)
    expect(result.verifiedFiles).toBe(5)
    expect(result.entrypointAbsolutePath).toBe(path.posix.join(root, "sidecar/sidecar.js"))
    expect(result.verifiedBytes).toBe(
      manifest.files.reduce((total, file) => total + file.sizeBytes, 0),
    )
  })

  test("verifies an artifact produced by buildEmbeddedRuntimeArtifact", async () => {
    const sources = await tempRoot()
    const entrypoint = path.posix.join(sources, "sidecar.js")
    const server = path.posix.join(sources, "node.js")
    const worker = path.posix.join(sources, "compress-worker.js")
    const wasm = path.posix.join(sources, "tree-sitter.wasm")
    const native = path.posix.join(sources, "pty.node")
    await writeFile(entrypoint, "// sidecar\n", "utf8")
    await writeFile(server, "// server\n", "utf8")
    await writeFile(worker, "// worker\n", "utf8")
    await writeFile(wasm, "\0asm-fixture", "utf8")
    await writeFile(native, "native-fixture", "utf8")

    const outDir = path.posix.join(await tempRoot(), "openfork-runtime")
    const built = await buildEmbeddedRuntimeArtifact({
      outDir,
      target: HOST_TARGET,
      runtime: { runtimeBuild: "build-1", runtimeVersion: "1.18.34", channel: "dev" },
      capabilities: DEFAULT_CAPABILITIES,
      entrypoint: { from: entrypoint, to: "sidecar/sidecar.js" },
      serverBundle: { from: server, to: "server/node.js" },
      files: [
        { from: worker, to: "server/compress-worker.js" },
        { from: wasm, to: "wasm/tree-sitter.wasm" },
        { from: native, to: "native/pty.node" },
      ],
    })

    const verified = await verifyEmbeddedRuntimeArtifact(outDir, { host: HOST_TARGET })
    expect(verified.manifest.contentSha256).toBe(built.contentSha256)
    expect(verified.manifest.entrypointSha256).toBe(built.entrypointSha256)
    expect(verified.verifiedFiles).toBe(5)
    const roles = new Set(verified.manifest.files.map((file) => file.role))
    expect(roles.has("wasm")).toBe(true)
    expect(roles.has("native")).toBe(true)
  })
})

describe("verifyEmbeddedRuntimeArtifact — fail-closed on tree drift", () => {
  test("rejects tampered file bytes", async () => {
    const { root } = await stageValidArtifact()
    await writeFile(path.posix.join(root, "server/node.js"), "// tampered\n", "utf8")
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "file-size-mismatch")
  })

  test("rejects tampered bytes that preserve length", async () => {
    const { root } = await stageValidArtifact()
    const target = path.posix.join(root, "server/node.js")
    const original = await Bun.file(target).text()
    await writeFile(target, original.replace("server", "SERVER"), "utf8")
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "file-digest-mismatch")
  })

  test("rejects a missing declared file", async () => {
    const { root } = await stageValidArtifact()
    await rm(path.posix.join(root, "native/pty.node"))
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "missing-file")
  })

  test("rejects an undeclared extra file", async () => {
    const { root } = await stageValidArtifact()
    await writeFile(path.posix.join(root, "sidecar/extra.js"), "// smuggled\n", "utf8")
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "undeclared-file")
  })

  test("tolerates an explicitly allowed undeclared file", async () => {
    const { root } = await stageValidArtifact()
    await writeFile(path.posix.join(root, "STAGE.json"), "{}\n", "utf8")
    const result = await verifyEmbeddedRuntimeArtifact(root, {
      host: HOST_TARGET,
      allowUndeclared: ["STAGE.json"],
    })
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

  test("rejects a manifest edited to claim a different entrypoint digest", async () => {
    const { root, manifest } = await stageValidArtifact()
    const tampered = structuredClone(manifest)
    tampered.entrypointSha256 = "3".repeat(64)
    await writeManifest(root, tampered)
    await expectVerifyCode(() => verifyEmbeddedRuntimeArtifact(root, { host: HOST_TARGET }), "entrypoint-mismatch")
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
    const link = path.posix.join(root, "sidecar/link.js")
    try {
      await symlink(path.posix.join(root, "sidecar/sidecar.js"), link)
    } catch (error) {
      // Creating symlinks on Windows needs Developer Mode or elevation. Report the
      // skip rather than pretending the negative case was exercised.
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
  async function sources(): Promise<{ entrypoint: string; server: string }> {
    const dir = await tempRoot()
    const entrypoint = path.posix.join(dir, "sidecar.js")
    const server = path.posix.join(dir, "node.js")
    await mkdir(dir, { recursive: true })
    await writeFile(entrypoint, "// sidecar\n", "utf8")
    await writeFile(server, "// server\n", "utf8")
    return { entrypoint, server }
  }

  test("refuses to build into a non-empty directory", async () => {
    const src = await sources()
    const outDir = await tempRoot()
    await writeFile(path.posix.join(outDir, "existing.txt"), "keep me", "utf8")
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: DEFAULT_CAPABILITIES,
          entrypoint: { from: src.entrypoint, to: "sidecar/sidecar.js" },
          serverBundle: { from: src.server, to: "server/node.js" },
        }),
      "manifest-invalid",
    )
    // The pre-existing content must survive: the builder never clears a directory.
    expect(await Bun.file(path.posix.join(outDir, "existing.txt")).text()).toBe("keep me")
  })

  test("rejects two sources targeting the same artifact path", async () => {
    const src = await sources()
    const outDir = path.posix.join(await tempRoot(), "out")
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: DEFAULT_CAPABILITIES,
          entrypoint: { from: src.entrypoint, to: "sidecar/sidecar.js" },
          serverBundle: { from: src.server, to: "sidecar/sidecar.js" },
        }),
      "manifest-invalid",
    )
  })

  test("rejects an entrypoint destination reserved for the manifest", async () => {
    const src = await sources()
    const outDir = path.posix.join(await tempRoot(), "out")
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: DEFAULT_CAPABILITIES,
          entrypoint: { from: src.entrypoint, to: EMBEDDED_RUNTIME_MANIFEST_FILE },
        }),
      "manifest-invalid",
    )
  })

  test("rejects a missing required source", async () => {
    const src = await sources()
    const outDir = path.posix.join(await tempRoot(), "out")
    const absent = path.posix.join(await tempRoot(), "absent.wasm")
    await expectVerifyCode(
      () =>
        buildEmbeddedRuntimeArtifact({
          outDir,
          target: HOST_TARGET,
          runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
          capabilities: DEFAULT_CAPABILITIES,
          entrypoint: { from: src.entrypoint, to: "sidecar/sidecar.js" },
          files: [{ from: absent, to: "wasm/absent.wasm" }],
        }),
      "missing-file",
    )
  })

  test("skips a missing optional source", async () => {
    const src = await sources()
    const outDir = path.posix.join(await tempRoot(), "out")
    const absent = path.posix.join(await tempRoot(), "absent.wasm")
    const manifest = await buildEmbeddedRuntimeArtifact({
      outDir,
      target: HOST_TARGET,
      runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
      capabilities: DEFAULT_CAPABILITIES,
      entrypoint: { from: src.entrypoint, to: "sidecar/sidecar.js" },
      files: [{ from: absent, to: "wasm/absent.wasm", required: false }],
    })
    expect(manifest.files.map((file) => file.path)).toEqual(["sidecar/sidecar.js"])
  })

  test("writes the manifest last, so the built tree verifies immediately", async () => {
    const src = await sources()
    const outDir = path.posix.join(await tempRoot(), "out")
    await buildEmbeddedRuntimeArtifact({
      outDir,
      target: HOST_TARGET,
      runtime: { runtimeBuild: "b", runtimeVersion: "1.18.34", channel: "dev" },
      capabilities: DEFAULT_CAPABILITIES,
      entrypoint: { from: src.entrypoint, to: "sidecar/sidecar.js" },
      serverBundle: { from: src.server, to: "server/node.js" },
    })
    const raw = await Bun.file(path.posix.join(outDir, EMBEDDED_RUNTIME_MANIFEST_FILE)).json()
    expect(() => parseEmbeddedRuntimeManifest(raw)).not.toThrow()
  })
})

describe("inferRuntimeFileRole", () => {
  test("classifies wasm and native binaries separately", () => {
    expect(inferRuntimeFileRole("wasm/tree-sitter-3jzf13jk.wasm")).toBe("wasm")
    expect(inferRuntimeFileRole("native/build/Release/pty.node")).toBe("native")
  })

  test("classifies worker bundles", () => {
    expect(inferRuntimeFileRole("server/compress-worker.js")).toBe("worker")
    expect(inferRuntimeFileRole("server/decompress-worker.mjs")).toBe("worker")
  })

  test("falls back to asset", () => {
    expect(inferRuntimeFileRole("licenses/NOTICE.txt")).toBe("asset")
  })
})