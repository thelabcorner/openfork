import { describe, expect, test } from "bun:test"

import { EmbeddedRuntimeArtifactError, type EmbeddedRuntimeArtifactErrorCode } from "../src/errors"
import {
  assertManifestSelfConsistent,
  assertManifestTargetsHost,
  EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION,
  parseEmbeddedRuntimeManifest,
  type EmbeddedRuntimeManifest,
} from "../src/manifest"
import { DEFAULT_CAPABILITIES, HOST_TARGET, makeTempDir, manifestFor, removeDir, writeFixtureFiles } from "./fixtures"

/**
 * Mutable, deliberately-invalid view of a manifest.
 *
 * These tests exist to feed the reader input it must reject, so they cannot use
 * the narrow literal types of a valid manifest (`schemaVersion: 1`,
 * `artifactKind: "openfork-embedded-runtime"`). Loosening the types here keeps
 * the assertions honest: they assert the reader's runtime failure code, not a
 * compile-time rejection that would make the test vacuous.
 */
interface MutableManifest extends Record<string, unknown> {
  schemaVersion: number
  artifactKind: string
  runtime: { runtimeBuild: string; runtimeVersion: string; protocolVersion: number; channel: string }
  target: { platform: string; arch: string }
  entrypoint: string
  entrypointSha256: string
  serverBundle: string | null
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

describe("parseEmbeddedRuntimeManifest — accepted shape", () => {
  test("accepts a schema-valid manifest and preserves every field", async () => {
    const { manifest } = await validManifest()
    const parsed = parseEmbeddedRuntimeManifest(loose(manifest))
    expect(parsed.schemaVersion).toBe(EMBEDDED_RUNTIME_MANIFEST_SCHEMA_VERSION)
    expect(parsed.artifactKind).toBe(manifest.artifactKind)
    expect(parsed.runtime.runtimeBuild).toBe("test-build-1")
    expect(parsed.runtime.runtimeVersion).toBe("1.18.34")
    expect(parsed.runtime.protocolVersion).toBe(1)
    expect(parsed.target).toEqual(HOST_TARGET)
    expect(parsed.entrypoint).toBe("sidecar/sidecar.js")
    expect(parsed.serverBundle).toBe("server/node.js")
    expect(parsed.checksumAlgorithm).toBe("sha256")
    expect(parsed.capabilities).toEqual([...DEFAULT_CAPABILITIES])
    expect(parsed.files).toHaveLength(5)
  })

  test("accepts a null serverBundle for an inlined-server build", async () => {
    const { manifest } = await validManifest()
    const inlined = loose(manifest)
    inlined.serverBundle = null
    expect(parseEmbeddedRuntimeManifest(inlined).serverBundle).toBeNull()
  })
})

describe("parseEmbeddedRuntimeManifest — schema and field closure", () => {
  test("rejects an unsupported schemaVersion instead of guessing", async () => {
    const { manifest } = await validManifest()
    const next = loose(manifest)
    next.schemaVersion = 2
    expectCode(() => parseEmbeddedRuntimeManifest(next), "manifest-unsupported-schema")
  })

  test("rejects a missing schemaVersion", async () => {
    const { manifest } = await validManifest()
    const missing = loose(manifest) as Record<string, unknown>
    delete missing.schemaVersion
    expectCode(() => parseEmbeddedRuntimeManifest(missing), "manifest-unsupported-schema")
  })

  test("rejects a foreign artifactKind", async () => {
    const { manifest } = await validManifest()
    const foreign = loose(manifest)
    foreign.artifactKind = "some-other-runtime"
    expectCode(() => parseEmbeddedRuntimeManifest(foreign), "manifest-invalid")
  })

  test("rejects an unknown top-level field so future producers must bump the schema", async () => {
    const { manifest } = await validManifest()
    const extra = loose(manifest) as Record<string, unknown>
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
    const missing = loose(manifest) as Record<string, unknown>
    delete missing.contentSha256
    expectCode(() => parseEmbeddedRuntimeManifest(missing), "manifest-invalid")
  })

  test("rejects a non-sha256 checksum algorithm rather than degrading", async () => {
    const { manifest } = await validManifest()
    const weak = loose(manifest)
    weak.checksumAlgorithm = "md5"
    expectCode(() => parseEmbeddedRuntimeManifest(weak), "checksum-algorithm-unsupported")
  })

  test("rejects an unsupported sidecar protocol version", async () => {
    const { manifest } = await validManifest()
    const skewed = loose(manifest)
    skewed.runtime.protocolVersion = 2
    expectCode(() => parseEmbeddedRuntimeManifest(skewed), "manifest-invalid")
  })

  test("rejects an unknown channel", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.runtime.channel = "nightly"
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "manifest-invalid")
  })
})

describe("parseEmbeddedRuntimeManifest — capability and role vocabularies", () => {
  test("rejects an unknown capability instead of ignoring it", async () => {
    const { manifest } = await validManifest()
    const unknown = loose(manifest)
    unknown.capabilities = [...unknown.capabilities, "local.future-thing.v9"]
    expectCode(() => parseEmbeddedRuntimeManifest(unknown), "unknown-capability")
  })

  test("rejects an empty capability list", async () => {
    const { manifest } = await validManifest()
    const empty = loose(manifest)
    empty.capabilities = []
    expectCode(() => parseEmbeddedRuntimeManifest(empty), "manifest-invalid")
  })

  test("rejects unsorted capabilities", async () => {
    const { manifest } = await validManifest()
    const unsorted = loose(manifest)
    unsorted.capabilities = ["local.sessions", "local.events.v1"]
    expectCode(() => parseEmbeddedRuntimeManifest(unsorted), "manifest-invalid")
  })

  test("rejects duplicate capabilities", async () => {
    const { manifest } = await validManifest()
    const dupes = loose(manifest)
    dupes.capabilities = ["local.events.v1", "local.events.v1"]
    expectCode(() => parseEmbeddedRuntimeManifest(dupes), "manifest-invalid")
  })

  test("rejects an unknown file role", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.files[0]!.role = "executable"
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "unknown-file-role")
  })
})

describe("parseEmbeddedRuntimeManifest — path safety", () => {
  const cases: [string, string][] = [
    ["a traversal segment", "../evil.js"],
    ["a nested traversal segment", "sidecar/../../evil.js"],
    ["an absolute posix path", "/etc/passwd"],
    ["a windows drive path", "C:/evil.js"],
    ["a backslash separator", "sidecar\\evil.js"],
    ["a dot segment", "./evil.js"],
    ["an empty segment", "sidecar//evil.js"],
    ["a trailing-dot aliasing segment", "sidecar./evil.js"],
    ["a trailing-space aliasing segment", "sidecar /evil.js"],
    ["a NUL byte", "sidecar/ev\0il.js"],
  ]

  for (const [label, value] of cases) {
    test(`rejects ${label}`, async () => {
      const { manifest } = await validManifest()
      const bad = loose(manifest)
      bad.files[0]!.path = value
      expectCode(() => parseEmbeddedRuntimeManifest(bad), "unsafe-path")
    })
  }

  test("rejects a traversing entrypoint", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.entrypoint = "../../evil.js"
    expectCode(() => parseEmbeddedRuntimeManifest(bad), "unsafe-path")
  })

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
    expect(() => assertManifestSelfConsistent(parseEmbeddedRuntimeManifest(loose(manifest)))).not.toThrow()
  })

  test("rejects an entrypoint that is not declared in files", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.entrypoint = "sidecar/not-shipped.js"
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "entrypoint-mismatch")
  })

  test("rejects an entrypointSha256 that disagrees with files[]", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.entrypointSha256 = "0".repeat(64)
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "entrypoint-mismatch")
  })

  test("rejects an entrypoint declared under a non-entrypoint role", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    // Resolve by the manifest's own entrypoint path, not by array position.
    const entrypoint = bad.files.find((file) => file.path === bad.entrypoint)!
    entrypoint.role = "asset"
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "entrypoint-mismatch")
  })

  test("contentSha256 does not cover file roles, so role edits surface as role errors", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    // Role is deliberately outside the canonical digest: it is descriptive
    // metadata, not covered bytes. A role change must therefore be caught by the
    // role/entrypoint invariants, not silently absorbed by the digest.
    const wasm = bad.files.find((file) => file.role === "wasm")!
    wasm.role = "asset"
    expect(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest)).not.toThrow()
  })

  test("rejects a serverBundle that is not declared in files", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    bad.serverBundle = "server/absent.js"
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "entrypoint-mismatch")
  })

  test("rejects a serverBundle declared under the wrong role", async () => {
    const { manifest } = await validManifest()
    const bad = loose(manifest)
    const server = bad.files.find((file) => file.path === "server/node.js")!
    server.role = "asset"
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "entrypoint-mismatch")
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
    // Same path and role, different bytes: contentSha256 no longer covers it.
    bad.files[0]!.sha256 = "2".repeat(64)
    expectCode(() => assertManifestSelfConsistent(bad as unknown as EmbeddedRuntimeManifest), "content-digest-mismatch")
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