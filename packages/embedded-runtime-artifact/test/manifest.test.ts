import { describe, expect, test } from "bun:test"

import { EmbeddedRuntimeArtifactError, type EmbeddedRuntimeArtifactErrorCode } from "../src/errors"
import {
  assertManifestCapabilitiesSupported,
  assertManifestSelfConsistent,
  assertManifestTargetsHost,
  EMBEDDED_RUNTIME_ARTIFACT_KIND,
  EMBEDDED_RUNTIME_ARTIFACT_KIND_V1,
  EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
  parseEmbeddedRuntimeManifest,
  type EmbeddedRuntimeManifest,
} from "../src/manifest"
import { ACP_CAPABILITIES, ACP_EXECUTABLE_PATH, HOST_TARGET, makeTempDir, manifestFor, removeDir, writeFixtureFiles } from "./fixtures"

/**
 * Mutable, deliberately-invalid view of a manifest.
 *
 * These tests feed the reader input it must reject, so they cannot use the narrow
 * literal types of a valid manifest. Loosening the types here keeps the
 * assertions honest: they assert the reader's runtime failure code, not a
 * compile-time rejection that would make the test vacuous.
 */
interface MutableManifest extends Record<string, unknown> {
  schemaVersion: number
  artifactKind: string
  runtime: { runtimeBuild: string; runtimeVersion: string; channel: string }
  target: { platform: string; arch: string }
  launch: { command: string; args: string[]; transport: string; framing: string; protocolVersion: number }
  commandSha256: string
  checksumAlgorithm: string
  contentSha256: string
  capabilities: string[]
  files: { path: string; sizeBytes: number; sha256: string; role: string }[]
}

function loose(manifest: EmbeddedRuntimeManifest): MutableManifest {
  return structuredClone(manifest) as unknown as MutableManifest
}

/** Assert that a mutation is rejected with one specific, stable failure code. */
function expectCode(run: () => unknown, code: EmbeddedRuntimeArtifactErrorCode) {
  let thrown: unknown
  try {
    run()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(EmbeddedRuntimeArtifactError)
  expect((thrown as EmbeddedRuntimeArtifactError).code).toBe(code)
}

async function validManifest() {
  const root = await makeTempDir("dr10-manifest-")
  const files = await writeFixtureFiles(root)
  return { root, manifest: manifestFor(files) }
}

describe("parseEmbeddedRuntimeManifest — accepted ACP runtime shape", () => {
  test("accepts a schema-valid ACP manifest and preserves every field", async () => {
    const { manifest } = await validManifest()
    const parsed = parseEmbeddedRuntimeManifest(structuredClone(manifest))
    expect(parsed.schemaVersion).toBe(EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION)
    expect(parsed.artifactKind).toBe(EMBEDDED_RUNTIME_ARTIFACT_KIND)
    expect(parsed.runtime.runtimeBuild).toBe("test-build-1")
    expect(parsed.runtime.runtimeVersion).toBe("1.18.34")
    expect(parsed.target).toEqual(HOST_TARGET)
    expect(parsed.launch).toEqual({
      command: ACP_EXECUTABLE_PATH,
      args: ["acp"],
      transport: "stdio",
      framing: "ndjson-json-rpc",
      protocolVersion: 1,
    })
    expect(parsed.checksumAlgorithm).toBe("sha256")
    expect(parsed.capabilities).toEqual([...ACP_CAPABILITIES])
    expect(parsed.files).toHaveLength(5)
  })
})

describe("parseEmbeddedRuntimeManifest — version 1 is not an ACP runtime", () => {
  test("refuses a version-1 Serve manifest at the version check", async () => {
    const { manifest } = await validManifest()
    const v1 = loose(manifest)
    v1.schemaVersion = 1
    v1.artifactKind = EMBEDDED_RUNTIME_ARTIFACT_KIND_V1
    expectCode(() => parseEmbeddedRuntimeManifest(v1), "manifest-unsupported-schema")
  })

  test("refuses a version-2 manifest still claiming the version-1 artifact kind", async () => {
    const { manifest } = await validManifest()
    const stale = loose(manifest)
    stale.artifactKind = EMBEDDED_RUNTIME_ARTIFACT_KIND_V1
    expectCode(() => parseEmbeddedRuntimeManifest(stale), "manifest-invalid")
  })

  test("refuses a manifest carrying version-1 Serve fields under version 2", async () => {
    const { manifest } = await validManifest()
    const stale = loose(manifest)
    // A producer that half-migrated must not be tolerated: serverBundle would be
    // a Serve concept no ACP consumer reads, and entrypoint no longer exists.
    ;(stale as Record<string, unknown>).serverBundle = "server/node.js"
    expectCode(() => parseEmbeddedRuntimeManifest(stale), "manifest-invalid")
  })
})

describe("parseEmbeddedRuntimeManifest — schema and field closure", () => {
  test("rejects an unsupported schemaVersion instead of guessing", async () => {
    const { manifest } = await validManifest()
    const next = loose(manifest)
    next.schemaVersion = 3
    expectCode(() => parseEmbeddedRuntimeManifest(next), "manifest-unsupported-schema")
  })

  test("rejects an unknown top-level field so future producers must bump the schema", async () => {
    const { manifest } = await validManifest()
    const extra = loose(manifest)
    extra.somethingNew = true
    expectCode(() => parseEmbeddedRuntimeManifest(extra), "manifest-invalid")
  })

  test("rejects an unknown nested runtime field", async () => {
    const { manifest } = await validManifest()
    const extra = loose(manifest)
    ;(extra.runtime as unknown as Record<string, unknown>).extraFlag = "1"
    expectCode(() => parseEmbeddedRuntimeManifest(extra), "manifest-invalid")
  })

  test("rejects a missing required top-level field", async () => {
    const { manifest } = await validManifest()
    // Omit by destructuring rather than `delete`: the mutable shape declares its
    // fields as required, and a delete that the type system forbids would not be
    // the same code path a malformed manifest takes anyway.
    const { contentSha256: _omitted, ...withoutContentDigest } = loose(manifest)
    expectCode(() => parseEmbeddedRuntimeManifest(withoutContentDigest), "manifest-invalid")
  })

  test("rejects a non-sha256 checksum algorithm rather than degrading", async () => {
    const { manifest } = await validManifest()
    const weak = loose(manifest)
    weak.checksumAlgorithm = "md5"
    expectCode(() => parseEmbeddedRuntimeManifest(weak), "checksum-algorithm-unsupported")
  })

  test("rejects an unknown channel", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.runtime.channel = "nightly"
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })
})

describe("parseEmbeddedRuntimeManifest — launch descriptor", () => {
  test("rejects an unsupported transport", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.launch.transport = "http"
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })

  test("rejects an unsupported framing", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.launch.framing = "lsp"
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })

  test("rejects args that do not launch ACP mode", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.launch.args = ["serve", "--port", "1234"]
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })

  test("rejects an empty args list", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.launch.args = []
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })

  test("rejects a path smuggled through args", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.launch.args = ["../../evil"]
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "unsafe-path")
  })

  test("rejects an unsupported ACP protocol version", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.launch.protocolVersion = 2
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })

  test("rejects a traversing launch command", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.launch.command = "../../evil.exe"
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "unsafe-path")
  })
})

describe("parseEmbeddedRuntimeManifest — capability and role vocabularies", () => {
  test("rejects a version-1 Serve capability", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.capabilities = [...bad.capabilities, "local.sessions"]
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "unknown-capability")
  })

  test("rejects a session-isolation capability claim", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    // Isolation is not advertised: MCP authority is currently directory-scoped,
    // so claiming it would be false. The closed vocabulary is the enforcement.
    bad.capabilities = [...bad.capabilities, "acp.session.isolation"]
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "unknown-capability")
  })

  test("rejects an empty capability list", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.capabilities = []
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })

  test("rejects unsorted capabilities", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.capabilities = ["acp.session.load", "acp.mcp.http"]
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })

  test("rejects a version-1 Serve file role", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.files[0]!.role = "server"
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "unknown-file-role")
  })

  test("accepts every documented ACP capability", async () => {
    const { manifest } = await validManifest()
    const parsed = parseEmbeddedRuntimeManifest(structuredClone(manifest))
    expect(() => assertManifestCapabilitiesSupported(parsed, ACP_CAPABILITIES)).not.toThrow()
  })

  test("refuses a manifest requiring capabilities the host does not support", async () => {
    const { manifest } = await validManifest()
    const parsed = parseEmbeddedRuntimeManifest(structuredClone(manifest))
    expectCode(() => assertManifestCapabilitiesSupported(parsed, ["acp.mcp.http"]), "unknown-capability")
  })
})

describe("parseEmbeddedRuntimeManifest — path safety", () => {
  const cases: [string, string][] = [
    ["a traversal segment", "../evil.wasm"],
    ["a nested traversal segment", "wasm/../../evil.wasm"],
    ["an absolute posix path", "/etc/passwd"],
    ["a windows drive path", "C:/evil.exe"],
    ["a backslash separator", "wasm\\evil.wasm"],
    ["a dot segment", "./evil.wasm"],
    ["an empty segment", "wasm//evil.wasm"],
    ["a trailing-dot aliasing segment", "wasm./evil.wasm"],
    ["a trailing-space aliasing segment", "wasm /evil.wasm"],
    ["a NUL byte", "wasm/ev\0il.wasm"],
  ]

  for (const [label, value] of cases) {
    test(`rejects ${label}`, async () => {
      const { manifest } = await validManifest()
      const bad = loose(manifest)
      bad.files[0]!.path = value
      expectCode(() => parseEmbeddedRuntimeManifest(bad), "unsafe-path")
    })
  }

  test("rejects unsorted files", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.files.reverse()
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })

  test("rejects duplicate file paths", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.files[1] = { ...bad.files[0]! }
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })
})

describe("assertManifestSelfConsistent — cross-field invariants", () => {
  test("accepts a consistent manifest", async () => {
    const { manifest } = await validManifest()
    expect(() => assertManifestSelfConsistent(parseEmbeddedRuntimeManifest(structuredClone(manifest)))).not.toThrow()
  })

  test("rejects a launch command that is not declared in files", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.launch.command = "bin/absent.exe"
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "launch-mismatch")
  })

  test("rejects a commandSha256 that disagrees with files[]", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.commandSha256 = "0".repeat(64)
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "launch-mismatch")
  })

  test("rejects a launch command declared under a non-executable role", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.files.find((file) => file.path === bad.launch.command)!.role = "asset"
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "launch-mismatch")
  })

  test("rejects more than one executable", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.files.push({ path: "aaa-other.exe", sizeBytes: 1, sha256: "1".repeat(64), role: "executable" })
    bad.files.sort((left, right) => (left.path < right.path ? -1 : 1))
    bad.contentSha256 = "2".repeat(64)
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "launch-mismatch")
  })

  test("rejects a contentSha256 that does not match the declared file list", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.contentSha256 = "1".repeat(64)
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "content-digest-mismatch")
  })

  test("rejects a file list edited after contentSha256 was computed", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    // Mutate a non-executable entry: changing the executable's digest would be
    // caught earlier as launch-mismatch, which would mask what this pins.
    const native = bad.files.find((file) => file.role === "native")!
    native.sha256 = "2".repeat(64)
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "content-digest-mismatch")
  })

  test("contentSha256 does not cover file roles, so role edits surface as role errors", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.files.find((file) => file.role === "wasm")!.role = "asset"
    expect(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest)).not.toThrow()
  })
})

describe("assertManifestTargetsHost — platform and arch", () => {
  test("accepts an exact platform/arch match", async () => {
    const { manifest } = await validManifest()
    expect(() => assertManifestTargetsHost(manifest, HOST_TARGET)).not.toThrow()
  })

  test("rejects a platform mismatch", async () => {
    const { manifest } = await validManifest()
    expectCode(() => assertManifestTargetsHost(manifest, { platform: "linux", arch: "x64" }), "platform-mismatch")
  })

  test("rejects an arch mismatch", async () => {
    const { manifest } = await validManifest()
    expectCode(() => assertManifestTargetsHost(manifest, { platform: "win32", arch: "arm64" }), "platform-mismatch")
  })

  test("rejects an unknown host platform", async () => {
    const { manifest } = await validManifest()
    expectCode(
      () => assertManifestTargetsHost(manifest, { platform: "freebsd" as never, arch: "x64" }),
      "platform-mismatch",
    )
  })
})

describe("cleanup", () => {
  test("removes its temp directory", async () => {
    const { root } = await validManifest()
    await removeDir(root)
    expect(true).toBe(true)
  })
})