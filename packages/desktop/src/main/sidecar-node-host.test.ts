import { describe, expect, test } from "bun:test"
import { resolveExternalNodePlan } from "./sidecar-node-host"

describe("external Node sidecar preflight", () => {
  test("verifies the explicitly configured canonical Node runtime and effective heap", async () => {
    const executable = process.env.OPENFORK_TEST_NODE_EXE
    if (!executable) return
    const plan = await resolveExternalNodePlan({
      OPENFORK_SIDECAR_NODE_EXE: executable,
      OPENFORK_SIDECAR_OLD_SPACE_MIB: "32768",
    }, "win32", "x64")
    expect(plan.executable.toLowerCase()).toContain("\\node.exe")
    expect(plan.heapMiB).toBe(32768)
    expect(plan.heapLimitMiB).toBeGreaterThanOrEqual(32900)
  })

  test("rejects missing, relative, or malformed executable/heap configuration before launch", async () => {
    await expect(resolveExternalNodePlan({}, "win32", "x64")).rejects.toThrow("absolute configured executable")
    await expect(resolveExternalNodePlan({ OPENFORK_SIDECAR_NODE_EXE: "node.exe" }, "win32", "x64"))
      .rejects.toThrow("absolute configured executable")
    await expect(resolveExternalNodePlan({
      OPENFORK_SIDECAR_NODE_EXE: "W:\\Toolchains\\JS\\Node\\default\\node.exe",
      OPENFORK_SIDECAR_OLD_SPACE_MIB: "32769",
    }, "win32", "x64")).rejects.toThrow("1024 through 32768")
  })

  test("bounds requested heap against the tighter physical or process memory ceiling", async () => {
    await expect(resolveExternalNodePlan({
      OPENFORK_SIDECAR_NODE_EXE: "W:\\Toolchains\\JS\\Node\\default\\node.exe",
      OPENFORK_SIDECAR_OLD_SPACE_MIB: "32768",
    }, "win32", "x64", { physicalBytes: 128 * 1024 ** 3, constrainedBytes: 32 * 1024 ** 3 }))
      .rejects.toThrow("half of the available process memory ceiling")
  })
})
