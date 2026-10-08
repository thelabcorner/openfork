import { describe, expect, test } from "bun:test"
import {
  defaultRuntimeHostname,
  inspectEmbeddedRuntimeArtifact,
  resolveRuntimeModule,
  type EmbeddedRuntimeManifestCompatibility,
} from "../src/artifact.ts"
import { artifactTarget, type EmbeddedRuntimeArtifact } from "../src/types.ts"

const HOST = { platform: process.platform, arch: process.arch }
const DIGEST = "a".repeat(64)

function artifact(overrides: Partial<EmbeddedRuntimeArtifact> = {}): EmbeddedRuntimeArtifact {
  return {
    artifactKind: "openfork-embedded-runtime",
    runtimeVersion: "1.18.34",
    runtimeBuild: "abc123",
    platform: HOST.platform,
    arch: HOST.arch,
    hostProtocol: 1,
    capabilities: ["local.sessions"],
    entrypoint: "runtime/index.mjs",
    entrypointSha256: DIGEST,
    root: "/opt/openfork/embedded-runtime",
    ...overrides,
  }
}

describe("inspectEmbeddedRuntimeArtifact", () => {
  test("accepts an artifact matching the host", () => {
    expect(inspectEmbeddedRuntimeArtifact(artifact(), HOST)).toEqual([])
  })

  /**
   * Fail closed before any process exists: a foreign-platform artifact must not
   * reach a spawn, and every problem is reported rather than only the first.
   */
  test("rejects a platform or arch mismatch", () => {
    expect(inspectEmbeddedRuntimeArtifact(artifact({ platform: "plan9" }), HOST)).toEqual(["platform"])
    expect(inspectEmbeddedRuntimeArtifact(artifact({ arch: "mips" }), HOST)).toEqual(["arch"])
  })

  test("rejects a foreign artifact kind and protocol generation", () => {
    expect(inspectEmbeddedRuntimeArtifact(artifact({ artifactKind: "something-else" as never }), HOST)).toEqual([
      "artifactKind",
    ])
    expect(inspectEmbeddedRuntimeArtifact(artifact({ hostProtocol: 2 as never }), HOST)).toEqual(["hostProtocol"])
  })

  test("rejects a traversing or absolute entrypoint", () => {
    for (const entrypoint of ["../escape.mjs", "a/../../escape.mjs", "/abs.mjs", "a//b.mjs", "./a.mjs", ""]) {
      expect(inspectEmbeddedRuntimeArtifact(artifact({ entrypoint }), HOST)).toContain("entrypoint")
    }
  })

  test("rejects a windows-style entrypoint so posix artifact paths stay posix", () => {
    expect(inspectEmbeddedRuntimeArtifact(artifact({ entrypoint: "runtime\\index.mjs" }), HOST)).toContain("entrypoint")
  })

  test("rejects a malformed entrypoint digest", () => {
    for (const entrypointSha256 of ["", "abc", "z".repeat(64), "A".repeat(64)]) {
      expect(inspectEmbeddedRuntimeArtifact(artifact({ entrypointSha256 }), HOST)).toContain("entrypointSha256")
    }
  })

  test("rejects a missing root or capabilities list", () => {
    expect(inspectEmbeddedRuntimeArtifact(artifact({ root: "" }), HOST)).toContain("root")
    expect(inspectEmbeddedRuntimeArtifact(artifact({ capabilities: undefined as never }), HOST)).toContain("capabilities")
  })

  test("aggregates every problem", () => {
    const problems = inspectEmbeddedRuntimeArtifact(
      artifact({ platform: "plan9", arch: "mips", entrypoint: "../x", entrypointSha256: "nope" }),
      HOST,
    )
    expect(problems).toEqual(["platform", "arch", "entrypoint", "entrypointSha256"])
  })

  test("survives a malformed artifact without throwing", () => {
    expect(inspectEmbeddedRuntimeArtifact({} as EmbeddedRuntimeArtifact, HOST).length).toBeGreaterThan(0)
    expect(inspectEmbeddedRuntimeArtifact(undefined as never, HOST).length).toBeGreaterThan(0)
  })
})

describe("artifactTarget", () => {
  test("reads identity from DR10's nested target shape", () => {
    expect(
      artifactTarget({
        ...artifact(),
        platform: undefined,
        arch: undefined,
        target: { platform: HOST.platform, arch: HOST.arch },
      }),
    ).toEqual({ platform: HOST.platform, arch: HOST.arch })
  })

  test("reads identity from a flat host projection", () => {
    expect(artifactTarget(artifact())).toEqual({ platform: HOST.platform, arch: HOST.arch })
  })

  test("prefers the nested target when both are present", () => {
    expect(
      artifactTarget({
        ...artifact(),
        platform: "plan9",
        arch: "mips",
        target: { platform: HOST.platform, arch: HOST.arch },
      }),
    ).toEqual({ platform: HOST.platform, arch: HOST.arch })
  })

  test("a nested target matching the host passes validation end to end", () => {
    const nested = { ...artifact(), platform: undefined, arch: undefined, target: { platform: HOST.platform, arch: HOST.arch } }
    expect(inspectEmbeddedRuntimeArtifact(nested, HOST)).toEqual([])
    // A nested target that disagrees is still caught fail-closed.
    expect(
      inspectEmbeddedRuntimeArtifact({ ...nested, target: { platform: "plan9", arch: "mips" } }, HOST),
    ).toEqual(["platform", "arch"])
  })
})

describe("resolveRuntimeModule", () => {
  test("prefers an explicit host-supplied resolution hint", () => {
    expect(resolveRuntimeModule(artifact({ runtimeModule: "/dev/build/server.mjs" }), "/state")).toBe(
      "/dev/build/server.mjs",
    )
  })

  test("derives a well-formed file URL for an absolute posix root", () => {
    const resolved = resolveRuntimeModule(artifact({ root: "/opt/openfork/embedded-runtime" }), "/state")
    // A hand-built `file:///${root}` produced `file:////opt/...` (four slashes).
    expect(resolved.startsWith("file:///")).toBe(true)
    expect(resolved).not.toContain("file:////")
    expect(resolved.endsWith("/opt/openfork/embedded-runtime/runtime/index.mjs")).toBe(true)
    const url = new URL(resolved)
    expect(url.protocol).toBe("file:")
    // Windows resolves a rooted path against the current drive, which is correct
    // there; POSIX keeps it absolute as written.
    if (process.platform === "win32") expect(url.pathname.startsWith("/C:/")).toBe(true)
    else expect(url.pathname).toBe("/opt/openfork/embedded-runtime/runtime/index.mjs")
  })

  test("derives a well-formed file URL for a windows root", () => {
    const resolved = resolveRuntimeModule(artifact({ root: "C:\\out\\embedded-runtime" }), "C:\\state")
    expect(resolved.startsWith("file:///C:/")).toBe(true)
    expect(resolved).toBe("file:///C:/out/embedded-runtime/runtime/index.mjs")
    expect(() => new URL(resolved)).not.toThrow()
  })

  test("tolerates trailing separators on root", () => {
    const resolved = resolveRuntimeModule(artifact({ root: "/opt/rt/" }), "/state")
    expect(resolved.startsWith("file:///")).toBe(true)
    expect(resolved).not.toContain("file:////")
    expect(resolved.endsWith("/opt/rt/runtime/index.mjs")).toBe(true)
  })
})

/**
 * The manifest schema belongs to DR10 (`packages/desktop/scripts/embedded-runtime/manifest.ts`).
 * This assertion is the compile-time guarantee that DR10's manifest is assignable
 * to the subset `spawnRuntime` reads — the direction that prevents a drift bug.
 * A *widening* helper is deliberately not asserted: this package must never be
 * able to grow into a second manifest definition.
 */
describe("DR10 manifest contract compatibility", () => {
  test("a manifest-shaped object with checksum metadata is accepted", () => {
    const manifestShaped = {
      ...artifact(),
      schemaVersion: 1,
      generatedAt: "2026-10-03T00:00:00.000Z",
      checksumAlgorithm: "sha256",
      contentSha256: "b".repeat(64),
      files: [{ path: "runtime/index.mjs", bytes: 1, sha256: DIGEST }],
      wasm: [],
      native: [],
    }
    const compatible: EmbeddedRuntimeManifestCompatibility<typeof manifestShaped> = true
    expect(compatible).toBe(true)
    expect(inspectEmbeddedRuntimeArtifact(manifestShaped, HOST)).toEqual([])
  })

  test("the default bind target is loopback", () => {
    expect(defaultRuntimeHostname()).toBe("127.0.0.1")
  })
})
