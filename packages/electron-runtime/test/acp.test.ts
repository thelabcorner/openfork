import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { ACP_FORBIDDEN_HOST_FIELDS, ACP_SUBCOMMAND, acpLaunchSpec } from "../src/acp.ts"
import { RUNTIME_CLIENT_ENV_KEYS, RUNTIME_ENV_DENYLIST } from "../src/env.ts"

/**
 * Executable compatibility against the REAL ACP entry.
 *
 * These assertions read `packages/opencode/src/cli/cmd/acp.ts` — the actual
 * entry the coordinator verified — rather than a description of it. If the
 * entry's command name, its cwd option, or its stdio framing changes, this test
 * fails here instead of at PresGen integration time. That is the whole point: a
 * launch descriptor that drifts from the executable it launches is the failure
 * mode worth catching cheaply.
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
const ACP_ENTRY = join(REPO_ROOT, "packages", "opencode", "src", "cli", "cmd", "acp.ts")

const source = readFileSync(ACP_ENTRY, "utf8")

describe("certified ACP entry compatibility", () => {
  test("the entry file this test pins to exists", () => {
    expect(source.length).toBeGreaterThan(0)
  })

  test("the subcommand constant matches the entry's declared command", () => {
    expect(source).toContain(`command: "${ACP_SUBCOMMAND}"`)
  })

  test("the entry accepts the --cwd option this descriptor passes", () => {
    expect(source).toContain('option("cwd"')
  })

  test("the entry frames ACP as NDJSON over stdio, not a bespoke socket protocol", () => {
    expect(source).toContain("ndJsonStream")
    expect(source).toContain("process.stdin")
    expect(source).toContain("__OPENCODE_ACP_PROTOCOL_WRITE__")
  })

  test("the entry hides its internal Server.listen behind the child", () => {
    // The host must not treat a loopback endpoint as the conversation plane.
    expect(source).toContain("Server.listen")
    expect(source).toContain("createOpencodeClient")
  })

  test("the entry claims the client identity itself, so we do not fake one", () => {
    expect(source).toContain('OPENCODE_CLIENT = "acp"')
  })
})

describe("acpLaunchSpec", () => {
  const descriptor = {
    executable: "/opt/openfork/bin/openfork",
    cwd: "/projects/alpha",
    stateRoot: "/state/instance-1",
  }

  test("produces the acp subcommand with an explicit cwd", () => {
    const spec = acpLaunchSpec(descriptor, {})
    expect(spec.executable).toBe("/opt/openfork/bin/openfork")
    expect(spec.args).toEqual(["acp", "--cwd", "/projects/alpha"])
    expect(spec.cwd).toBe("/projects/alpha")
  })

  test("carries no endpoint, port, or credential for the host to leak", () => {
    const spec = acpLaunchSpec(descriptor, {})
    // The ACP child owns its listener; the launch surface must not name it.
    for (const forbidden of ACP_FORBIDDEN_HOST_FIELDS) {
      expect(Object.keys(spec)).not.toContain(forbidden)
      expect(JSON.stringify(spec)).not.toContain(forbidden)
    }
    expect(JSON.stringify(spec)).not.toContain("http://")
  })

  test("never leaks a host instance identity or a denied key into the child env", () => {
    const spec = acpLaunchSpec(descriptor, {
      OPENCODE_INSTANCE_ID: "host-identity-from-parent",
      DEBUG: "*",
      OPENCODE_PORT: "4096",
      KEEP: "yes",
    })
    expect(spec.env[RUNTIME_CLIENT_ENV_KEYS.identity]).toBeUndefined()
    for (const key of RUNTIME_ENV_DENYLIST) expect(spec.env[key]).toBeUndefined()
    expect(spec.env.KEEP).toBe("yes")
  })

  test("identifies the client as acp and pins the dedicated state root", () => {
    const spec = acpLaunchSpec(descriptor, {})
    expect(spec.env[RUNTIME_CLIENT_ENV_KEYS.client]).toBe("acp")
    expect(spec.env[RUNTIME_CLIENT_ENV_KEYS.stateHome]).toBe("/state/instance-1")
  })

  test("an explicit host env override still wins", () => {
    const spec = acpLaunchSpec({ ...descriptor, env: { OPENCODE_CLIENT: "presgen-acp" } }, {})
    expect(spec.env[RUNTIME_CLIENT_ENV_KEYS.client]).toBe("presgen-acp")
  })

  test("does not mutate the caller's base environment", () => {
    const baseEnv = { OPENCODE_INSTANCE_ID: "host", KEEP: "yes" }
    const snapshot = { ...baseEnv }
    acpLaunchSpec(descriptor, baseEnv)
    expect(baseEnv).toEqual(snapshot)
  })

  test("refuses to build a spec without an executable, cwd, or state root", () => {
    expect(() => acpLaunchSpec({ ...descriptor, executable: "" })).toThrow(/requires an executable/)
    expect(() => acpLaunchSpec({ ...descriptor, cwd: "" })).toThrow(/requires a cwd/)
    expect(() => acpLaunchSpec({ ...descriptor, stateRoot: "" })).toThrow(/stateRoot/)
  })

  test("honours an explicit subcommand for a future entrypoint", () => {
    expect(acpLaunchSpec({ ...descriptor, command: "acp-next" }, {}).args[0]).toBe("acp-next")
  })
})