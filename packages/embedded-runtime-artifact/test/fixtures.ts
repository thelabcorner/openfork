import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { canonicalContentDigest, sha256Hex } from "../src/digest"
import {
  EMBEDDED_RUNTIME_ACP_ARGS,
  EMBEDDED_RUNTIME_ACP_PROTOCOL_VERSION,
  EMBEDDED_RUNTIME_ARTIFACT_KIND,
  EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM,
  EMBEDDED_RUNTIME_MANIFEST_FILE,
  EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
  type EmbeddedRuntimeCapability,
  type EmbeddedRuntimeFileRole,
  type EmbeddedRuntimeManifest,
  type EmbeddedRuntimeManifestFile,
} from "../src/manifest"
import type { EmbeddedRuntimeTarget } from "../src/platform"

export const HOST_TARGET: EmbeddedRuntimeTarget = { platform: "win32", arch: "x64" }

/**
 * Capabilities a real `opencode acp` child advertised at `initialize`, recorded
 * from an executed handshake rather than invented.
 */
export const ACP_CAPABILITIES: readonly EmbeddedRuntimeCapability[] = [
  "acp.mcp.http",
  "acp.mcp.sse",
  "acp.prompt.embedded-context",
  "acp.prompt.image",
  "acp.session.close",
  "acp.session.fork",
  "acp.session.list",
  "acp.session.load",
]

export interface FixtureFile {
  path: string
  content: string
  role: EmbeddedRuntimeFileRole
}

export const ACP_EXECUTABLE_PATH = "bin/openfork.exe"

export const DEFAULT_FIXTURE_FILES: FixtureFile[] = [
  { path: ACP_EXECUTABLE_PATH, content: "MZ fake acp executable\n", role: "executable" },
  { path: "wasm/tree-sitter.wasm", content: "\0asmfixture", role: "wasm" },
  { path: "native/node-pty/prebuilds/win32-x64/conpty.node", content: "native-fixture", role: "native" },
  { path: "native/watcher/watcher.node", content: "watcher-fixture", role: "native" },
  { path: "licenses/THIRD_PARTY_NOTICES.txt", content: "notices\n", role: "license" },
]

export async function makeTempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix))
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

/** Materialize fixture files onto disk, returning their measured size/digest. */
export async function writeFixtureFiles(
  root: string,
  files: readonly FixtureFile[] = DEFAULT_FIXTURE_FILES,
): Promise<EmbeddedRuntimeManifestFile[]> {
  const measured: EmbeddedRuntimeManifestFile[] = []
  for (const file of files) {
    const absolute = path.posix.join(root, file.path)
    await mkdir(path.posix.dirname(absolute), { recursive: true })
    await writeFile(absolute, file.content, "utf8")
    const bytes = await readFile(absolute)
    measured.push({ path: file.path, sizeBytes: bytes.byteLength, sha256: sha256Hex(bytes), role: file.role })
  }
  measured.sort((left, right) => Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")))
  return measured
}

/**
 * Build a schema-valid ACP runtime manifest for `files`.
 *
 * `contentSha256` is computed with the production canonical digest so a test
 * that perturbs one field is asserting about that field, not tripping over an
 * unrelated digest mismatch first.
 */
export function manifestFor(
  files: readonly EmbeddedRuntimeManifestFile[],
  overrides: Partial<EmbeddedRuntimeManifest> = {},
): EmbeddedRuntimeManifest {
  const sorted = [...files].sort((left, right) =>
    Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")),
  )
  const executable = sorted.find((file) => file.role === "executable")
  return {
    schemaVersion: EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
    artifactKind: EMBEDDED_RUNTIME_ARTIFACT_KIND,
    runtime: { runtimeBuild: "test-build-1", runtimeVersion: "1.18.34", channel: "dev" },
    target: { platform: HOST_TARGET.platform, arch: HOST_TARGET.arch },
    launch: {
      command: executable ? executable.path : ACP_EXECUTABLE_PATH,
      args: [...EMBEDDED_RUNTIME_ACP_ARGS],
      transport: "stdio",
      framing: "ndjson-json-rpc",
      protocolVersion: EMBEDDED_RUNTIME_ACP_PROTOCOL_VERSION,
    },
    commandSha256: executable ? executable.sha256 : sha256Hex("exec"),
    checksumAlgorithm: EMBEDDED_RUNTIME_CHECKSUM_ALGORITHM,
    contentSha256: canonicalContentDigest(
      sorted.map((file) => ({ path: file.path, sizeBytes: file.sizeBytes, sha256: file.sha256 })),
    ),
    capabilities: [...ACP_CAPABILITIES],
    files: sorted,
    ...overrides,
  }
}

export async function writeManifest(root: string, manifest: unknown, fileName = EMBEDDED_RUNTIME_MANIFEST_FILE) {
  await writeFile(path.posix.join(root, fileName), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
}