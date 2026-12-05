import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { ExchangeError } from "@/exchange/error"
import { DockerTyped } from "@/docker/typed"

const FULL_A = "a".repeat(64)
const FULL_B = "b".repeat(64)
const ENDPOINT = "unix:///var/run/docker.sock"

let suite = ""
let root = ""
let outside = ""
let compose = ""
let outsideCompose = ""

const calls: string[][] = []

type Handler = (input: DockerTyped.RunInput) => DockerTyped.RunResult | Promise<DockerTyped.RunResult>

function hooks(handler: Handler): DockerTyped.Hooks<never> {
  return {
    rootPath: root,
    revalidate: () => Effect.void,
    run: (input) =>
      Effect.promise(async () => {
        calls.push([...input.argv])
        return handler(input)
      }),
  }
}

function ok(stdout: string): DockerTyped.RunResult {
  return { exitCode: 0, stdout, stderr: "" }
}

function inspectObject(id: string, options: { name: string; service: string; workingDir: string; configFiles: string; state?: string }) {
  return {
    Id: id,
    Name: `/${options.name}`,
    RestartCount: 0,
    Config: {
      Image: `example/${options.service}:latest`,
      Labels: {
        "com.docker.compose.project": "app",
        "com.docker.compose.service": options.service,
        "com.docker.compose.project.working_dir": options.workingDir,
        "com.docker.compose.project.config_files": options.configFiles,
        "com.docker.compose.depends_on": "db:service_started:false",
      },
      Env: ["TOP_SECRET=must-not-leak"],
    },
    State: {
      Status: options.state ?? "running",
      Running: (options.state ?? "running") === "running",
      Paused: false,
      Restarting: false,
      Dead: false,
      ExitCode: 0,
      StartedAt: "2026-01-01T00:00:00Z",
      FinishedAt: "0001-01-01T00:00:00Z",
      Health: { Status: "healthy" },
    },
    NetworkSettings: {
      Ports: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "18080" }] },
      Networks: { app_default: {} },
    },
    Mounts: [
      {
        Type: "bind",
        Source: outside,
        Destination: "/data",
        RW: false,
      },
    ],
  }
}

const baseHandler =
  (overrides: Partial<Record<string, Handler>> = {}): Handler =>
  async (input) => {
    const argv = [...input.argv]
    if (argv[0] === "docker" && argv[1] === "context" && argv[2] === "show") return ok("desktop-linux\n")
    if (argv[0] === "docker" && argv[1] === "context" && argv[2] === "inspect") {
      const override = overrides["context inspect"]
      if (override) return override({ ...input, argv: argv as [string, ...string[]] })
      return ok(JSON.stringify({ Name: "desktop-linux", Endpoints: { docker: { Host: ENDPOINT } } }))
    }
    if (argv[0] === "docker" && argv[1] === "--host") {
      const tail = argv.slice(3)
      const command = tail[0]
      const key = command === "compose" ? `compose ${tail[1]}` : command!
      const override = overrides[key]
      if (override) return override({ ...input, argv: argv as [string, ...string[]] })
      if (command === "version") return ok(JSON.stringify({ Client: { Version: "27.0" }, Server: { Version: "27.0" } }))
      if (command === "info") return ok(JSON.stringify("fixture-daemon"))
      if (command === "compose" && tail[1] === "version") return ok(JSON.stringify({ version: "v2.30.0" }))
      if (command === "compose" && tail[1] === "ls") {
        return ok(
          JSON.stringify([
            { Name: "app", Status: "running(1)", ConfigFiles: compose },
            { Name: "other", Status: "running(1)", ConfigFiles: outsideCompose },
          ]),
        )
      }
      if (command === "ps") {
        const filter = tail.find((part) => part.startsWith("label=com.docker.compose.project="))
        return ok(filter?.endsWith("=app") ? `${FULL_A}\n${FULL_B}\n` : "")
      }
      if (command === "inspect") {
        const ids = tail.slice(5)
        return ok(
          ids
            .map((id) =>
              JSON.stringify(
                inspectObject(id, {
                  name: id === FULL_A ? "app-web-1" : "app-db-1",
                  service: id === FULL_A ? "web" : "db",
                  workingDir: id === FULL_A ? root : outside,
                  configFiles: id === FULL_A ? compose : outsideCompose,
                }),
              ),
            )
            .join("\n"),
        )
      }
      if (command === "logs") {
        return ok(
          [
            `2026-01-01T00:00:00Z starting in ${root}`,
            "password=hunter2",
            "token=abc123456789",
            "Authorization: Bearer abcdefghijkl",
          ].join("\n"),
        )
      }
    }
    return { exitCode: 1, stdout: "", stderr: "unexpected" }
  }

async function run(input: DockerTyped.Input, handler: Handler = baseHandler()) {
  return Effect.runPromise(DockerTyped.execute(input, hooks(handler)))
}

async function runEither(input: DockerTyped.Input, handler: Handler = baseHandler()) {
  return Effect.runPromise(
    DockerTyped.execute(input, hooks(handler)).pipe(
      Effect.match({
        onFailure: (left) => ({ _tag: "Left" as const, left }),
        onSuccess: (right) => ({ _tag: "Right" as const, right }),
      }),
    ),
  )
}

beforeEach(async () => {
  calls.length = 0
  suite = await fs.mkdtemp(path.join(os.tmpdir(), "openfork-docker-typed-"))
  root = path.join(suite, "root")
  outside = path.join(suite, "outside")
  compose = path.join(root, "docker-compose.yml")
  outsideCompose = path.join(outside, "docker-compose.yml")
  await fs.mkdir(root, { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  root = await fs.realpath(root)
  outside = await fs.realpath(outside)
  compose = path.join(root, "docker-compose.yml")
  outsideCompose = path.join(outside, "docker-compose.yml")
  await fs.writeFile(compose, "services: {}\n")
  await fs.writeFile(outsideCompose, "services: {}\n")
})

afterEach(async () => {
  await fs.rm(suite, { recursive: true, force: true })
})

describe("DockerTyped", () => {
  test("scopes Compose projects to the authorized root and pins the verified local endpoint", async () => {
    const result = await run({ action: "discover" })
    expect(result.output).toContain("project name=app")
    expect(result.output).not.toContain("project name=other")
    expect(result.output).toContain("projects=1")
    expect(result.metadata.projectsExcluded).toBe(1)
    expect(result.metadata.complete).toBe(false)
    expect(calls.some((argv) => argv.includes("--host") && argv.includes(ENDPOINT))).toBe(true)
    expect(calls.some((argv) => argv.includes("--context"))).toBe(false)
    expect(result.output).toContain("<root>")
    expect(result.output).not.toContain(root)
  })

  test("rejects a remote context before any daemon command", async () => {
    const remote = baseHandler({
      "context inspect": () =>
        ok(JSON.stringify({ Name: "desktop-linux", Endpoints: { docker: { Host: "tcp://10.0.0.5:2376" } } })),
    })
    const result = await runEither({ action: "status" }, remote)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect(result.left).toBeInstanceOf(ExchangeError.InvalidArgument)
      expect((result.left as ExchangeError.InvalidArgument).detail).toContain("docker_remote_endpoint_forbidden")
    }
    expect(calls.some((argv) => argv.includes("--host"))).toBe(false)
  })

  test("uses full immutable IDs, verifies ownership, and excludes out-of-root containers", async () => {
    const result = await run({ action: "containers", project: "app" })
    expect(result.output).toContain(`id=${FULL_A}`)
    expect(result.output).not.toContain(FULL_B)
    expect(result.metadata.excluded).toBe(1)
    expect(result.metadata.complete).toBe(false)
    expect(result.output).not.toContain("TOP_SECRET")
    expect(result.output).not.toContain(outside)
  })

  test("inspect returns selected factual fields without raw env or host mount source", async () => {
    const result = await run({ action: "inspect", project: "app", container: FULL_A })
    expect(result.output).toContain(`id=${FULL_A}`)
    expect(result.output).toContain("published=18080")
    expect(result.output).toContain("networks=app_default")
    expect(result.output).not.toContain("TOP_SECRET")
    expect(result.output).not.toContain(outside)
    expect(result.metadata.complete).toBe(true)
  })

  test("redacts secret-shaped log text and never claims complete logs", async () => {
    const result = await run({ action: "logs", project: "app", container: FULL_A, tail: 10 })
    expect(result.output).toContain("<root>")
    expect(result.output).not.toContain(root)
    expect(result.output).not.toContain("hunter2")
    expect(result.output).not.toContain("abc123456789")
    expect(result.output).not.toContain("abcdefghijkl")
    expect(result.output).toContain("[REDACTED]")
    expect(result.metadata.redacted).toBe(true)
    expect(result.metadata.complete).toBe(false)
    expect(calls.some((argv) => argv.at(-1) === FULL_A)).toBe(true)
  })

  test("fails closed when Docker returns a shortened container ID", async () => {
    const handler = baseHandler({ ps: () => ok(`${FULL_A.slice(0, 12)}\n`) })
    const result = await runEither({ action: "containers", project: "app" }, handler)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect((result.left as ExchangeError.InvalidArgument).detail).toContain("docker_id_invalid")
    }
  })

  test("rejects ambiguous project selection", async () => {
    const handler = baseHandler({
      "compose ls": () =>
        ok(
          JSON.stringify([
            { Name: "app", Status: "running(1)", ConfigFiles: compose },
            { Name: "second", Status: "running(1)", ConfigFiles: path.join(root, "compose.second.yml") },
          ]),
        ),
    })
    await fs.writeFile(path.join(root, "compose.second.yml"), "services: {}\n")
    const result = await runEither({ action: "containers" }, handler)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect((result.left as ExchangeError.InvalidArgument).detail).toContain("docker_project_ambiguous")
    }
  })

  test("rejects inherited DOCKER_HOST overrides", async () => {
    const previous = process.env.DOCKER_HOST
    process.env.DOCKER_HOST = "tcp://10.0.0.5:2376"
    try {
      const result = await runEither({ action: "status" })
      expect(result._tag).toBe("Left")
      if (result._tag === "Left") {
        expect((result.left as ExchangeError.InvalidArgument).detail).toContain("docker_context_override_forbidden")
      }
    } finally {
      if (previous === undefined) delete process.env.DOCKER_HOST
      else process.env.DOCKER_HOST = previous
    }
  })

  test("rejects workdir escape", async () => {
    const result = await runEither({ action: "status", workdir: ".." })
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") expect(result.left).toBeInstanceOf(ExchangeError.PathEscape)
  })

  test("rejects context identity mismatch and unsafe context names", async () => {
    const wrongName = baseHandler({
      "context inspect": () =>
        ok(JSON.stringify({ Name: "another-context", Endpoints: { docker: { Host: ENDPOINT } } })),
    })
    const mismatch = await runEither({ action: "status" }, wrongName)
    expect(mismatch._tag).toBe("Left")
    if (mismatch._tag === "Left") {
      expect((mismatch.left as ExchangeError.InvalidArgument).detail).toContain("docker_context_identity_mismatch")
    }

    const unsafe = await runEither({ action: "status", context: "../remote" })
    expect(unsafe._tag).toBe("Left")
    if (unsafe._tag === "Left") {
      expect((unsafe.left as ExchangeError.InvalidArgument).detail).toContain("docker_context_invalid")
    }
  })

  test("fails closed on incomplete inventory when selecting a container by name", async () => {
    const handler = baseHandler({
      inspect: (input) => {
        const tail = [...input.argv].slice(3)
        const ids = tail.slice(5)
        // Return only the first requested object, leaving the rest unproven.
        return ok(
          JSON.stringify(
            inspectObject(ids[0]!, {
              name: "app-web-1",
              service: "web",
              workingDir: root,
              configFiles: compose,
            }),
          ),
        )
      },
    })
    const result = await runEither({ action: "logs", project: "app", container: "app-web-1" }, handler)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect((result.left as ExchangeError.InvalidArgument).detail).toContain("docker_container_inventory_incomplete")
    }
  })

  test("a full immutable ID remains selectable even when another container is out of scope", async () => {
    const result = await run({ action: "logs", project: "app", container: FULL_A })
    expect(result.output).toContain("container=app-web-1")
    expect(result.metadata.id).toBe(FULL_A)
  })

  test("fails closed when the container inventory command is truncated", async () => {
    const handler = baseHandler({ ps: () => ({ exitCode: 0, stdout: `${FULL_A}\n`, stderr: "", truncated: true }) })
    const result = await runEither({ action: "containers", project: "app" }, handler)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect((result.left as ExchangeError.InvalidArgument).detail).toContain("docker_inventory_truncated")
    }
  })

  test("fails closed when container inspect output is truncated", async () => {
    const handler = baseHandler({ inspect: () => ({ exitCode: 0, stdout: "", stderr: "", truncated: true }) })
    const result = await runEither({ action: "containers", project: "app" }, handler)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect((result.left as ExchangeError.InvalidArgument).detail).toContain("docker_inspect_truncated")
    }
  })

  test("fails closed on malformed inspect identity", async () => {
    const handler = baseHandler({ inspect: () => ok(JSON.stringify({ Id: "short" })) })
    const result = await runEither({ action: "containers", project: "app" }, handler)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect((result.left as ExchangeError.InvalidArgument).detail).toContain("docker_inspect_identity_invalid")
    }
  })

  test("reports daemon command failure instead of an empty container list", async () => {
    const handler = baseHandler({ ps: () => ({ exitCode: 1, stdout: "", stderr: "daemon denied" }) })
    const result = await runEither({ action: "containers", project: "app" }, handler)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect(result.left).toBeInstanceOf(ExchangeError.DependencyUnavailable)
      expect((result.left as ExchangeError.DependencyUnavailable).detail).toContain("docker_daemon_unavailable")
    }
  })

  test("reports a nonzero logs command as failure instead of successful output", async () => {
    const handler = baseHandler({ logs: () => ({ exitCode: 1, stdout: "", stderr: "cannot read logs" }) })
    const result = await runEither({ action: "logs", project: "app", container: FULL_A }, handler)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect(result.left).toBeInstanceOf(ExchangeError.DependencyUnavailable)
      expect((result.left as ExchangeError.DependencyUnavailable).detail).toContain("docker_logs_failed")
    }
  })

  test("status reports an unreachable daemon without fabricating project completeness", async () => {
    const handler = baseHandler({ version: () => ({ exitCode: 1, stdout: "", stderr: "cannot connect" }) })
    const result = await run({ action: "status" }, handler)
    expect(result.metadata.daemonReachable).toBe(false)
    expect(result.metadata.complete).toBe(false)
    expect(result.output).toContain("daemon=unreachable")
  })

  test("discover marks truncated project discovery incomplete", async () => {
    const handler = baseHandler({
      "compose ls": () => ({
        exitCode: 0,
        stdout: JSON.stringify([{ Name: "app", Status: "running(1)", ConfigFiles: compose }]),
        stderr: "",
        truncated: true,
      }),
    })
    const result = await run({ action: "discover" }, handler)
    expect(result.metadata.projects).toBe(1)
    expect(result.metadata.projectsTruncated).toBe(true)
    expect(result.metadata.complete).toBe(false)
  })

  test("rejects project-scoped actions when project discovery is truncated", async () => {
    const handler = baseHandler({
      "compose ls": () => ({
        exitCode: 0,
        stdout: JSON.stringify([{ Name: "app", Status: "running(1)", ConfigFiles: compose }]),
        stderr: "",
        truncated: true,
      }),
    })
    const result = await runEither({ action: "containers", project: "app" }, handler)
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") {
      expect((result.left as ExchangeError.InvalidArgument).detail).toContain("docker_project_inventory_truncated")
    }
  })

  test("propagates cancellation without starting a daemon command", async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await Effect.runPromise(
      DockerTyped.execute({ action: "status" }, hooks(baseHandler()), controller.signal).pipe(
        Effect.match({
          onFailure: (left) => ({ _tag: "Left" as const, left }),
          onSuccess: (right) => ({ _tag: "Right" as const, right }),
        }),
      ),
    )
    expect(result._tag).toBe("Left")
    if (result._tag === "Left") expect(result.left).toBeInstanceOf(ExchangeError.Cancelled)
    expect(calls.length).toBe(0)
  })

  test("does not expose malformed version objects or raw failed CLI diagnostics", async () => {
    const result = await run({ action: "status" }, baseHandler({
      version: () => ({
        exitCode: 1,
        stdout: JSON.stringify({ Client: { Version: { private: "fixture-private" } }, Server: { Version: "27.0" } }),
        stderr: "unstructured fixture-private diagnostic", truncated: true,
      }),
      "compose version": () => ({ exitCode: 1, stdout: "fixture-private", stderr: "fixture-private" }),
    }))
    expect(result.metadata).toMatchObject({ daemonReachable: false, client: null, server: null, compose: null, complete: false })
    expect(JSON.stringify(result)).not.toContain("fixture-private")
    const logs = await runEither({ action: "logs", project: "app", container: FULL_A }, baseHandler({
      logs: () => ({ exitCode: 1, stdout: "", stderr: "unstructured fixture-private diagnostic" }),
    }))
    expect(logs._tag).toBe("Left")
    if (logs._tag === "Left") expect(logs.left.message).not.toContain("fixture-private")
  })

  test("marks duplicate project evidence incomplete and refuses project selection", async () => {
    const handler = baseHandler({
      "compose ls": () => ok(JSON.stringify([
        { Name: "app", Status: "running(1)", ConfigFiles: compose },
        { Name: "app", Status: "running(1)", ConfigFiles: compose },
      ])),
    })
    const result = await run({ action: "discover" }, handler)
    expect(result.metadata).toMatchObject({ projectsDuplicates: 1, complete: false })
    const selected = await runEither({ action: "containers", project: "app" }, handler)
    expect(selected._tag).toBe("Left")
    if (selected._tag === "Left") expect(selected.left.message).toContain("docker_project_duplicate")
  })

  test("returns bounded typed observation rows without foreign ownership or raw labels", async () => {
    const result = await run({ action: "containers", project: "app" })
    expect(result.metadata.observations).toMatchObject({
      version: 1, kind: "containers", observed: 1, truncated: false,
      rows: [{ id: FULL_A, service: "web", health: "healthy", running: true, ports: [{ published: "18080" }] }],
    })
    const serialized = JSON.stringify(DockerTyped.codeValue(result))
    expect(serialized).not.toContain(FULL_B)
    expect(serialized).not.toContain("TOP_SECRET")
    expect(serialized).not.toContain("com.docker.compose.project.working_dir")
  })

  test("caps structured rows and textual topology independently with explicit coverage", async () => {
    const ids = Array.from({ length: 200 }, (_, i) => i.toString(16).padStart(64, "0"))
    const handler = baseHandler({
      "compose ls": () => ok(JSON.stringify([{ Name: "app", ConfigFiles: compose }])),
      ps: () => ok(ids.join("\n")),
      inspect: (input) => ok(input.argv.slice(8).map(id => {
        const item = inspectObject(id, { name: "container-" + id.slice(-4), service: "web", workingDir: root, configFiles: compose })
        item.Config.Labels["com.docker.compose.depends_on"] = Array.from({ length: 32 }, (_, i) => "dependency-" + i + ":service_started:false").join(",")
        return JSON.stringify(item)
      }).join("\n")),
    })
    const result = await run({ action: "topology", project: "app" }, handler)
    const observations = result.metadata.observations as { rows: unknown[]; observed: number; truncated: boolean }
    expect(observations.observed).toBe(200)
    expect(observations.truncated).toBe(true)
    expect(observations.rows.length).toBeLessThan(200)
    expect(Buffer.byteLength(JSON.stringify(observations.rows))).toBeLessThanOrEqual(24 * 1024)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(64 * 1024)
    expect(result.metadata).toMatchObject({ outputTruncated: true, complete: false })
  })

  test("plans a stable exact-container lifecycle transition without executing it", async () => {
    const input = { action: "plan", operation: "restart", project: "app", container: FULL_A } as const
    const a = await run(input)
    const b = await run(input)
    expect(a.metadata.plan).toMatchObject({
      version: 1, operation: "restart", disposition: "change",
      target: { project: "app", service: "web", id: FULL_A },
      observed: { state: "running", running: true, restartCount: 0 },
      desiredRunning: true, approvalGranted: false, executionAvailable: false,
    })
    expect(a.metadata.plan).toEqual(b.metadata.plan)
    expect(a.mutation).toEqual({ attempted: false, committed: false })
    expect(calls.filter(argv => argv[1] === "--host").every(argv => ["info", "compose", "inspect"].includes(argv[3]!))).toBe(true)
    expect(JSON.stringify(a)).not.toContain("fixture-daemon")
    expect(JSON.stringify(a)).not.toContain(root)
    expect(JSON.stringify(a)).not.toContain("must-not-leak")
    const started = await run({ ...input, operation: "start" })
    const stopped = await run({ ...input, operation: "stop" })
    expect(started.metadata.plan).toMatchObject({ disposition: "noop", desiredRunning: true })
    expect(stopped.metadata.plan).toMatchObject({ disposition: "change", desiredRunning: false })
    expect(started.metadata.plan).not.toEqual(a.metadata.plan)
  })

  test("requires full identity, explicit operation and exact verified ownership for planning", async () => {
    for (const input of [
      { action: "plan", project: "app", operation: "stop", container: "app-web-1" },
      { action: "plan", operation: "stop", container: FULL_A },
      { action: "plan", project: "app", container: FULL_A },
      { action: "status", operation: "start" },
    ] as const) {
      calls.length = 0
      expect((await runEither(input))._tag).toBe("Left")
      expect(calls).toHaveLength(0)
    }
    const wrong = await runEither({ action: "plan", project: "app", container: FULL_B, operation: "stop" })
    expect(wrong._tag).toBe("Left")
    const wrongService = await runEither({ action: "plan", project: "app", container: FULL_A, operation: "stop", service: "db" })
    expect(wrongService._tag).toBe("Left")
  })

  test("invalidates preview fingerprints on changed state or daemon identity", async () => {
    const input = { action: "plan", operation: "stop", project: "app", container: FULL_A } as const
    const baseline = await run(input)
    const changedState = baseHandler({ inspect: () => {
      const item = inspectObject(FULL_A, { name: "app-web-1", service: "web", workingDir: root, configFiles: compose })
      item.State.StartedAt = "2026-01-02T00:00:00Z"
      item.RestartCount = 1
      return ok(JSON.stringify(item))
    } })
    const changed = await run(input, changedState)
    expect((changed.metadata.plan as { fingerprint: string }).fingerprint).not.toBe((baseline.metadata.plan as { fingerprint: string }).fingerprint)
    const different = await run(input, baseHandler({ info: () => ok(JSON.stringify("other-daemon")) }))
    expect((different.metadata.plan as { fingerprint: string }).fingerprint).not.toBe((baseline.metadata.plan as { fingerprint: string }).fingerprint)
    let observations = 0
    const drift = await runEither(input, baseHandler({ info: () => ok(JSON.stringify("daemon-" + ++observations)) }))
    expect(drift._tag).toBe("Left")
    if (drift._tag === "Left") expect(drift.left.message).toContain("docker_plan_daemon_changed")
  })

  test("fails closed on incomplete, unstable, or ambiguous lifecycle evidence", async () => {
    const input = { action: "plan", operation: "restart", project: "app", container: FULL_A } as const
    const item = inspectObject(FULL_A, { name: "app-web-1", service: "web", workingDir: root, configFiles: compose })
    const malformed = [
      { ...item, State: { ...item.State, StartedAt: undefined } },
      { ...item, State: { ...item.State, Paused: true } },
      { ...item, State: { ...item.State, Status: "exited", Running: false } },
      [item, item],
      { ...item, Id: FULL_B },
    ]
    for (const value of malformed) {
      expect((await runEither(input, baseHandler({ inspect: () => ok(JSON.stringify(value)) })))._tag).toBe("Left")
    }
    expect((await runEither(input, baseHandler({ info: () => ok(JSON.stringify("")) })))._tag).toBe("Left")
    expect((await runEither(input, baseHandler({ inspect: () => ({ ...ok(JSON.stringify(item)), truncated: true }) })))._tag).toBe("Left")
    const stopped = { ...item, State: { ...item.State, Status: "exited", Running: false } }
    const preview = await run({ ...input, operation: "start" }, baseHandler({ inspect: () => ok(JSON.stringify(stopped)) }))
    expect(preview.metadata.plan).toMatchObject({ disposition: "change", desiredRunning: true })
  })
})
