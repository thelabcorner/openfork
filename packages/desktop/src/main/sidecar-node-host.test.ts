import { describe, expect, test } from "bun:test"
import {
  parseWindowsUserSidecarValue,
  resolveExternalNodePlan,
  resolveExternalNodeSelectionEnv,
} from "./sidecar-node-host"

describe("Windows user sidecar selection across stale launcher environments", () => {
  const values: Record<string, string> = {
    OPENFORK_SIDECAR_HOST: "node",
    OPENFORK_SIDECAR_NODE_EXE: "W:\\Toolchains\\JS\\Node\\default\\node.exe",
    OPENFORK_SIDECAR_OLD_SPACE_MIB: "32768",
  }

  test("parses only the requested REG_SZ value, not unrelated entries or expandable strings", () => {
    const listing = [
      "HKEY_CURRENT_USER\\Environment",
      "    SECRET_TOKEN    REG_SZ    should-not-leak",
      "    OPENFORK_SIDECAR_HOST    REG_SZ    node",
      "    OPENFORK_SIDECAR_NODE_EXE    REG_EXPAND_SZ    %TEST%\\node.exe",
    ].join("\r\n")
    expect(parseWindowsUserSidecarValue(listing, "OPENFORK_SIDECAR_HOST")).toBe("node")
    expect(parseWindowsUserSidecarValue(listing, "OPENFORK_SIDECAR_NODE_EXE")).toBeUndefined()
    expect(parseWindowsUserSidecarValue(listing, "OPENFORK_SIDECAR_OLD_SPACE_MIB")).toBeUndefined()
  })

  test("recovers a registry opt-in missing from the inherited environment", async () => {
    const reads: string[] = []
    const resolved = await resolveExternalNodeSelectionEnv({}, "win32", async (name) => {
      reads.push(name)
      return values[name]
    })
    expect(resolved).toMatchObject(values)
    expect(reads).toEqual([
      "OPENFORK_SIDECAR_HOST",
      "OPENFORK_SIDECAR_NODE_EXE",
      "OPENFORK_SIDECAR_OLD_SPACE_MIB",
    ])
  })

  test("retains explicit process opt-out, path and heap overrides", async () => {
    let reads = 0
    const fromUser = async (name: string) => { reads++; return values[name] }
    const disabled = { OPENFORK_SIDECAR_HOST: "utility" }
    expect(await resolveExternalNodeSelectionEnv(disabled, "win32", fromUser)).toBe(disabled)
    expect(reads).toBe(0)
    const resolved = await resolveExternalNodeSelectionEnv({
      OPENFORK_SIDECAR_HOST: "node",
      OPENFORK_SIDECAR_NODE_EXE: "C:\\Trusted\\node.exe",
      OPENFORK_SIDECAR_OLD_SPACE_MIB: "8192",
    }, "win32", fromUser)
    expect(resolved.OPENFORK_SIDECAR_NODE_EXE).toBe("C:\\Trusted\\node.exe")
    expect(resolved.OPENFORK_SIDECAR_OLD_SPACE_MIB).toBe("8192")
    expect(reads).toBe(0)
  })

  test("does not probe other operating systems and fails closed on registry errors", async () => {
    const env = {}
    expect(await resolveExternalNodeSelectionEnv(env, "linux", async () => { throw new Error("unreachable") })).toBe(env)
    expect(await resolveExternalNodeSelectionEnv(env, "win32", async () => { throw new Error("registry unavailable") })).toBe(env)
  })
})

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
