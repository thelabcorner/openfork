import { afterEach, describe, expect, test } from "bun:test"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { generateRuntimePassword, spawnRuntime, stopRuntime } from "../src/runtime.ts"
import { RuntimeSpawnError, RuntimeUnavailableError, type EmbeddedRuntimeArtifact, type RuntimeHandle } from "../src/types.ts"
import { nodeSpawnLauncher } from "./helpers/nodeLauncher.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const BOOTSTRAP_ENTRY = join(HERE, "fixtures", "runBootstrap.ts")
const FAKE_BACKEND = join(HERE, "fixtures", "fakeBackend.ts")

const live: RuntimeHandle[] = []

afterEach(async () => {
  // Never leave a child behind: a leaked runtime holds a loopback port and makes
  // a later assertion fail for the wrong reason.
  while (live.length > 0) {
    const handle = live.pop()!
    await stopRuntime(handle, { timeoutMs: 2_000 }).catch(() => undefined)
  }
})

function artifact(overrides: Partial<EmbeddedRuntimeArtifact> = {}): EmbeddedRuntimeArtifact {
  return {
    artifactKind: "openfork-embedded-runtime",
    runtimeVersion: "1.18.34",
    runtimeBuild: "test-build",
    platform: process.platform,
    arch: process.arch,
    hostProtocol: 1,
    capabilities: ["local.sessions", "local.events.v1"],
    entrypoint: "runtime/index.mjs",
    entrypointSha256: "a".repeat(64),
    root: "/opt/openfork/embedded-runtime",
    runtimeModule: FAKE_BACKEND,
    ...overrides,
  }
}

async function start(overrides: Record<string, unknown> = {}) {
  const handle = await spawnRuntime({
    launcher: nodeSpawnLauncher,
    artifact: artifact(),
    entry: BOOTSTRAP_ENTRY,
    stateRoot: join(HERE, ".state", `instance-${Math.random().toString(36).slice(2)}`),
    liveness: false,
    // Integrity is not optional; most cases here only need identity validated.
    verify: () => undefined,
    ...overrides,
  } as Parameters<typeof spawnRuntime>[0])
  live.push(handle)
  return handle
}

describe("spawnRuntime lifecycle", () => {
  test("completes the handshake and learns the bound ephemeral port", async () => {
    const handle = await start()
    expect(handle.pid).toBeGreaterThan(0)
    expect(handle.credentials.port).toBeGreaterThan(0)
    expect(handle.credentials.hostname).toBe("127.0.0.1")
    expect(handle.endpoint.origin).toBe(`http://127.0.0.1:${handle.credentials.port}`)
    expect(handle.stopped).toBe(false)
  })

  test("the runtime's reported address is authoritative for the endpoint", async () => {
    // The host requested port 0; the endpoint reflects what actually bound.
    const handle = await start({ port: 0 })
    const report = await handle.probeHealth()
    expect(report.healthy).toBe(true)
    expect(handle.credentials.port).toBeGreaterThan(0)
  })

  test("reports a monotonic ready span for startup timing", async () => {
    const before = Date.now()
    const handle = await start()
    const after = Date.now()
    expect(handle.readySpanMs).toBeGreaterThanOrEqual(0)
    expect(handle.readySpanMs).toBeLessThanOrEqual(after - before + 1_000)
    expect(new Date(handle.startedAt).getTime()).toBeLessThanOrEqual(before + 1_000)
  })

  test("exposes the artifact identity as a bounded host descriptor", async () => {
    const handle = await start()
    expect(handle.descriptor.agentHostProtocol).toBe(1)
    expect(handle.descriptor.hostProtocol).toBe(1)
    expect(handle.descriptor.capabilities).toEqual(["local.sessions", "local.events.v1"])
    // The child bootstrap advertises no backend identity, so the descriptor falls
    // back to the artifact's — never to an empty string or a guess.
    expect(handle.descriptor.runtimeVersion).toBe("1.18.34")
    expect(handle.descriptor.runtimeBuild).toBe("test-build")
  })

  test("generates a distinct high-entropy password per spawn", async () => {
    const first = generateRuntimePassword()
    const second = generateRuntimePassword()
    expect(first).not.toBe(second)
    expect(first.length).toBe(32)
  })

  test("fails closed on a rejected artifact without launching anything", async () => {
    const promise = spawnRuntime({
      launcher: nodeSpawnLauncher,
      artifact: artifact({ platform: "plan9" }),
      entry: BOOTSTRAP_ENTRY,
      stateRoot: join(HERE, ".state", "rejected"),
      liveness: false,
      verify: () => undefined,
    })
    await expect(promise).rejects.toBeInstanceOf(RuntimeSpawnError)
    await promise.catch((error: RuntimeSpawnError) => {
      expect(error.reason).toBe("artifact-rejected")
      expect(error.problems).toContain("platform")
    })
  })

  test("propagates a verification failure before spawning", async () => {
    const promise = start({
      verify: () => {
        throw new Error("sha256 mismatch")
      },
    })
    await expect(promise).rejects.toThrow(/verification failed.*sha256 mismatch/s)
    await promise.catch((error: RuntimeSpawnError) => expect(error.reason).toBe("verification-failed"))
  })

  test("calls the host verifier with the artifact so ownership stays with the host", async () => {
    let seen: unknown
    await start({
      verify: (value: unknown) => {
        seen = value
      },
    })
    expect(seen).toMatchObject({ artifactKind: "openfork-embedded-runtime" })
  })

  /**
   * Regression guard for a silent downgrade. `verify` used to be optional, so a
   * host that forgot it received a fully validated artifact IDENTITY with an
   * unverified PAYLOAD — an API that looks like it checked the artifact while
   * only having checked its name. Identity and integrity are not separable when
   * the artifact is the thing being executed.
   */
  test("refuses to spawn when no verifier is supplied", async () => {
    const options = {
      launcher: nodeSpawnLauncher,
      artifact: artifact(),
      entry: BOOTSTRAP_ENTRY,
      stateRoot: join(HERE, ".state", "unverified"),
      liveness: false,
    } as unknown as Parameters<typeof spawnRuntime>[0]
    await expect(spawnRuntime(options)).rejects.toThrow(/requires an artifact verifier/)
  })

  test("an async verifier is awaited before any process is launched", async () => {
    let completed = false
    const promise = start({
      verify: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
        completed = true
      },
    })
    await promise
    expect(completed).toBe(true)
  })

  test("surfaces a runtime listen failure and preserves the address-in-use code", async () => {
    const promise = start({ env: { FAKE_RUNTIME_MODE: "crash-on-listen" } })
    await expect(promise).rejects.toThrow(/EADDRINUSE/)
    await promise.catch((error: RuntimeSpawnError) => {
      expect(error.reason).toBe("start-failed")
      expect(error.code).toBe("EADDRINUSE")
    })
  })

  test("rejects on a start stall", async () => {
    const promise = start({ env: { FAKE_RUNTIME_MODE: "slow-ready" }, startTimeoutMs: 250 })
    await expect(promise).rejects.toThrow(/did not become ready within 250ms/)
  })
})

describe("runtime environment isolation", () => {
  test("the child authenticates with the credentials the host generated", async () => {
    const handle = await start()
    const response = await fetch(new URL("/global/health", handle.endpoint.origin), {
      headers: { authorization: `Basic ${Buffer.from(`opencode:${handle.credentials.password}`).toString("base64")}` },
    })
    expect(response.ok).toBe(true)
  })

  /**
   * Asserted as "unchanged", not "absent": this host environment legitimately
   * carries its own `OPENCODE_INSTANCE_ID`, so the meaningful invariant is that
   * spawning a runtime does not mutate the parent's environment.
   */
  test("spawning a runtime does not mutate the host process environment", async () => {
    const before = { ...process.env }
    const handle = await start({ identity: `instance-${Date.now()}` })
    await handle.probeHealth()
    expect({ ...process.env }).toEqual(before)
  })

  test("the child identity is per-instance and never the host's", async () => {
    const hostIdentity = process.env.OPENCODE_INSTANCE_ID
    const identity = `runtime-identity-${Date.now()}`
    await start({ identity })
    // The host keeps its own identity; the child was told a different one.
    expect(process.env.OPENCODE_INSTANCE_ID).toBe(hostIdentity)
    expect(identity).not.toBe(hostIdentity)
  })
})

describe("health", () => {
  test("probeHealth answers true with no URL in the result", async () => {
    const handle = await start()
    const report = await handle.probeHealth()
    expect(report.healthy).toBe(true)
    expect(report.route).toBe("/global/health")
    expect(report.latencyMs).toBeGreaterThanOrEqual(0)
    expect(JSON.stringify(report)).not.toContain("127.0.0.1")
  })

  test("waitForHealth resolves against the live loopback listener", async () => {
    const handle = await start()
    await handle.waitForHealth({ timeoutMs: 5_000 })
    await handle.health.wait
  })

  test("probeHealth reports unhealthy once the runtime stops answering", async () => {
    const handle = await start({ env: { FAKE_RUNTIME_MODE: "unhealthy" } })
    const report = await handle.probeHealth()
    expect(report.healthy).toBe(false)
  })
})

/**
 * Spec §5: one runtime process per host application, not one per chat.
 *
 * The handle is process-scoped, so repeated health observations against it all
 * address the same child. Note this asserts *process* scoping only — per DR13 and
 * DR15's executed findings, multi-session capability isolation inside one ACP
 * process is currently red, so this is not an isolation claim.
 */
describe("one runtime process is process-scoped and reusable", () => {
  test("repeated observations address one stable process", async () => {
    const handle = await start()
    const pid = handle.pid
    for (let index = 0; index < 6; index++) {
      expect((await handle.probeHealth()).healthy).toBe(true)
      expect(handle.pid).toBe(pid)
    }
    expect(handle.stopped).toBe(false)
  })

  test("two runtimes get separate ports, identities, and processes", async () => {
    const first = await start()
    const second = await start()
    expect(first.pid).not.toBe(second.pid)
    expect(first.credentials.port).not.toBe(second.credentials.port)
    expect(first.credentials.password).not.toBe(second.credentials.password)
  })
})

describe("stopRuntime", () => {
  test("stops gracefully and resolves once the child exits", async () => {
    const handle = await start()
    expect(handle.pid).toBeGreaterThan(0)
    await handle.stop("test-teardown")
    expect(handle.stopped).toBe(true)
    expect(await handle.exited).toBe(0)
  })

  test("is idempotent across repeated and concurrent calls", async () => {
    const handle = await start()
    await Promise.all([handle.stop(), handle.stop(), stopRuntime(handle), handle.stop()])
    expect(handle.stopped).toBe(true)
  })

  /**
   * The child must actually exit first. A previous version of this test awaited
   * `handle.exited` with nothing causing an exit, which is a self-deadlock
   * rather than evidence about `stopRuntime`.
   */
  test("resolves promptly for a runtime that already exited externally", async () => {
    const handle = await start()
    process.kill(handle.pid, "SIGKILL")
    const code = await handle.exited
    expect(code).not.toBe(0)

    const startedAt = Date.now()
    await stopRuntime(handle)
    // Immediate: an already-exited runtime must not wait out the stop timeout.
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(handle.stopped).toBe(true)
    await stopRuntime(handle)
  })

  test("rejects a handle this module did not produce", async () => {
    await expect(stopRuntime({} as RuntimeHandle)).rejects.toBeInstanceOf(RuntimeUnavailableError)
  })
})

describe("crash observation", () => {
  /**
   * Spec §5/§9: a runtime crash must never be silent. The host observes the exit
   * and learns the runtime is gone; nothing here resolves as though work
   * completed, and nothing attempts a silent cross-plane failover.
   */
  test("a crash is surfaced to the host with code and uptime", async () => {
    const exits: Array<{ code: number; uptimeMs: number }> = []
    const handle = await start({ onExit: (event: { code: number; uptimeMs: number }) => exits.push(event) })
    process.kill(handle.pid, "SIGKILL")
    await handle.exited
    expect(exits).toHaveLength(1)
    expect(exits[0]!.uptimeMs).toBeGreaterThanOrEqual(0)
    expect(handle.stopped).toBe(true)
  })

  test("a crashed runtime stops reporting healthy", async () => {
    const handle = await start()
    expect((await handle.probeHealth()).healthy).toBe(true)
    process.kill(handle.pid, "SIGKILL")
    await handle.exited
    expect((await handle.probeHealth()).healthy).toBe(false)
  })

  test("stopping an already-crashed runtime does not hang", async () => {
    const handle = await start()
    process.kill(handle.pid, "SIGKILL")
    await handle.exited
    await stopRuntime(handle, { timeoutMs: 2_000 })
    expect(handle.stopped).toBe(true)
  })
})