import { describe, expect, it } from "bun:test"
import path from "node:path"

import { resolveAcpExecutableSource } from "./build-embedded-runtime-artifact"

describe("embedded runtime CLI source resolution", () => {
  it("uses Bun compile's windows slug rather than Node's win32 slug", () => {
    const previous = process.env.OPENFORK_ACP_EXECUTABLE
    delete process.env.OPENFORK_ACP_EXECUTABLE
    try {
      const file = resolveAcpExecutableSource({ platform: "win32", arch: "x64" })
      expect(path.normalize(file)).toContain(path.join("openfork-windows-x64", "bin"))
      expect(file).not.toContain("openfork-win32-x64")
      expect(resolveAcpExecutableSource({ platform: "darwin", arch: "arm64" })).toContain("openfork-darwin-arm64")
      expect(resolveAcpExecutableSource({ platform: "linux", arch: "x64" })).toContain("openfork-linux-x64")
    } finally {
      if (previous === undefined) delete process.env.OPENFORK_ACP_EXECUTABLE
      else process.env.OPENFORK_ACP_EXECUTABLE = previous
    }
  })

  it("honors an explicitly supplied compiled executable", () => {
    const previous = process.env.OPENFORK_ACP_EXECUTABLE
    process.env.OPENFORK_ACP_EXECUTABLE = "custom-openfork-runtime"
    try {
      expect(resolveAcpExecutableSource({ platform: "win32", arch: "x64" })).toBe("custom-openfork-runtime")
    } finally {
      if (previous === undefined) delete process.env.OPENFORK_ACP_EXECUTABLE
      else process.env.OPENFORK_ACP_EXECUTABLE = previous
    }
  })
})