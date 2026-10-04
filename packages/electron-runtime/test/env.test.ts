import { describe, expect, test } from "bun:test"
import {
  createRuntimeEnv,
  ensureLoopbackNoProxy,
  prepareRuntimeProcessEnv,
  RUNTIME_CLIENT_ENV_KEYS,
  RUNTIME_ENV_DENYLIST,
} from "../src/env.ts"

/**
 * Every case below injects `baseEnv` explicitly.
 *
 * The real desktop environment is not clean: an OpenFork-family host process has
 * a live `OPENCODE_INSTANCE_ID` and an `XDG_STATE_HOME` in its own environment. A
 * test that inherits `process.env` therefore asserts against whatever the
 * developer happened to launch from, which is how ambient assumptions get
 * mistaken for product behavior.
 */
const CLEAN: Record<string, string | undefined> = {}

describe("createRuntimeEnv", () => {
  test("returns a new object and never mutates the inherited environment", () => {
    const baseEnv = { OPENCODE_CLIENT: "desktop", KEEP: "yes" }
    const first = createRuntimeEnv({ baseEnv, stateRoot: "/state/a" })
    const second = createRuntimeEnv({ baseEnv, stateRoot: "/state/b" })

    expect(baseEnv).toEqual({ OPENCODE_CLIENT: "desktop", KEEP: "yes" })
    expect(first[RUNTIME_CLIENT_ENV_KEYS.stateHome]).toBe("/state/a")
    expect(second[RUNTIME_CLIENT_ENV_KEYS.stateHome]).toBe("/state/b")
    expect(first).not.toBe(second)
  })

  test("strips every deny-listed key so a host cannot leak runtime switches", () => {
    const env = createRuntimeEnv({
      baseEnv: { DEBUG: "*", OPENCODE_PORT: "4096", LD_PRELOAD: "/evil.so", SURVIVOR: "1" },
      platform: "linux",
    })
    for (const key of RUNTIME_ENV_DENYLIST) expect(env[key]).toBeUndefined()
    expect(env.SURVIVOR).toBe("1")
  })

  test("drops LD_PRELOAD even when the deny list is bypassed on other platforms", () => {
    const env = createRuntimeEnv({ baseEnv: { LD_PRELOAD: "/evil.so" }, platform: "darwin", deny: [] })
    expect(env.LD_PRELOAD).toBeUndefined()
  })

  test("supports an additional host-supplied deny list", () => {
    const env = createRuntimeEnv({ baseEnv: { PRESGEN_SECRET: "x" }, deny: ["PRESGEN_SECRET"] })
    expect(env.PRESGEN_SECRET).toBeUndefined()
  })

  /**
   * The invariant OpenFork Desktop encodes as a comment on
   * `SpawnLocalServerOptions.env`: a per-instance value must reach only this
   * child. If it landed in `process.env` it would leak into a WSL sidecar or any
   * other child and two servers would claim one identity.
   */
  test("per-instance env never leaks into process.env", () => {
    const before = { ...process.env }
    const env = createRuntimeEnv({
      baseEnv: CLEAN,
      stateRoot: "/state/instance-1",
      env: { [RUNTIME_CLIENT_ENV_KEYS.identity]: "instance-1", ONLY_FOR_CHILD: "yes" },
    })
    expect(env[RUNTIME_CLIENT_ENV_KEYS.identity]).toBe("instance-1")
    expect(env.ONLY_FOR_CHILD).toBe("yes")
    // The caller's own environment is byte-for-byte unchanged.
    expect({ ...process.env }).toEqual(before)
  })

  /**
   * Regression guard for a real hazard: a host that is itself an OpenFork-family
   * app already carries an instance identity. Inheriting it would hand the child
   * the host's identity and two servers would claim one.
   */
  test("never inherits a host instance identity when none is supplied", () => {
    const env = createRuntimeEnv({
      baseEnv: { [RUNTIME_CLIENT_ENV_KEYS.identity]: "host-identity-from-parent", OTHER: "1" },
    })
    expect(env[RUNTIME_CLIENT_ENV_KEYS.identity]).toBeUndefined()
    expect(env.OTHER).toBe("1")
  })

  test("an explicit identity still wins over the inherited value", () => {
    const env = createRuntimeEnv({
      baseEnv: { [RUNTIME_CLIENT_ENV_KEYS.identity]: "host-identity-from-parent" },
      env: { [RUNTIME_CLIENT_ENV_KEYS.identity]: "runtime-identity" },
    })
    expect(env[RUNTIME_CLIENT_ENV_KEYS.identity]).toBe("runtime-identity")
  })

  test("explicit host env wins over the client default", () => {
    const env = createRuntimeEnv({
      baseEnv: { OPENCODE_CLIENT: "inherited" },
      env: { OPENCODE_CLIENT: "presgen-desktop" },
    })
    expect(env.OPENCODE_CLIENT).toBe("presgen-desktop")
  })

  test("development mirrors logs to stderr only when not already decided", () => {
    expect(createRuntimeEnv({ baseEnv: CLEAN, development: true })[RUNTIME_CLIENT_ENV_KEYS.printLogs]).toBe("1")
    expect(
      createRuntimeEnv({ baseEnv: CLEAN, development: true, env: { OPENCODE_PRINT_LOGS: "0" } })[
        RUNTIME_CLIENT_ENV_KEYS.printLogs
      ],
    ).toBe("0")
    // Packaged hosts keep file-only logging.
    expect(createRuntimeEnv({ baseEnv: CLEAN, development: false })[RUNTIME_CLIENT_ENV_KEYS.printLogs]).toBeUndefined()
  })

  test("drops undefined values inherited from the real process environment", () => {
    const env = createRuntimeEnv({ baseEnv: { PRESENT: "1", MISSING: undefined } })
    expect(env.PRESENT).toBe("1")
    expect("MISSING" in env).toBe(false)
  })
})

describe("prepareRuntimeProcessEnv", () => {
  test("installs credentials and state root inside the child only", () => {
    const snapshot = { ...process.env }
    try {
      prepareRuntimeProcessEnv({ password: "s3cret", stateRoot: "/state/child" })
      expect(process.env.OPENCODE_SERVER_USERNAME).toBe("opencode")
      expect(process.env.OPENCODE_SERVER_PASSWORD).toBe("s3cret")
      expect(process.env.OPENCODE_DISABLE_CHANNEL_DB).toBe("1")
      expect(process.env[RUNTIME_CLIENT_ENV_KEYS.stateHome]).toBe("/state/child")
    } finally {
      for (const key of [
        "OPENCODE_SERVER_USERNAME",
        "OPENCODE_SERVER_PASSWORD",
        "OPENCODE_DISABLE_CHANNEL_DB",
        RUNTIME_CLIENT_ENV_KEYS.stateHome,
      ]) {
        const original = snapshot[key]
        if (original === undefined) delete process.env[key]
        else process.env[key] = original
      }
    }
  })
})

describe("ensureLoopbackNoProxy", () => {
  test("appends loopback hosts without dropping existing entries or case variants", () => {
    const target: Record<string, string | undefined> = { NO_PROXY: "example.com,127.0.0.1", no_proxy: "internal" }
    ensureLoopbackNoProxy(target)
    // Each key keeps its own pre-existing entries; only loopback is appended.
    expect(target.NO_PROXY!.split(",")).toEqual(["example.com", "127.0.0.1", "localhost", "::1"])
    expect(target.no_proxy!.split(",")).toEqual(["internal", "127.0.0.1", "localhost", "::1"])
  })

  test("never duplicates a loopback host that is already listed in a different case", () => {
    const target: Record<string, string | undefined> = { NO_PROXY: "LOCALHOST" }
    ensureLoopbackNoProxy(target)
    const loopbackCount = target.NO_PROXY!.split(",").filter((item) => item.toLowerCase() === "localhost").length
    expect(loopbackCount).toBe(1)
  })

  test("is idempotent across repeated calls", () => {
    const target: Record<string, string | undefined> = {}
    ensureLoopbackNoProxy(target)
    const first = target.NO_PROXY
    ensureLoopbackNoProxy(target)
    expect(target.NO_PROXY).toBe(first)
  })
})
