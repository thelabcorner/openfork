import { describe, expect, test } from "bun:test"
import {
  dockerAction,
  dockerContainerRows,
  dockerCounts,
  dockerFindings,
  dockerGaps,
  dockerIdentity,
  dockerInspectMounts,
  dockerInspectPorts,
  dockerNetworks,
  dockerObservations,
  dockerPlan,
  dockerProjectRows,
  dockerState,
} from "./docker-tool-model"

describe("docker tool presentation model", () => {
  test("projects observation is validated and bounded without free-text parsing", () => {
    const observations = dockerObservations({
      observations: {
        version: 1,
        kind: "projects",
        observed: 3,
        truncated: false,
        rows: [
          { name: "app", status: "running(2)", configFiles: 2 },
          { name: "  ", configFiles: 1 },
          { name: "worker", configFiles: "not-a-number" },
        ],
      },
    })
    expect(observations).toEqual({
      version: 1,
      kind: "projects",
      observed: 3,
      truncated: false,
      rows: [
        { name: "app", status: "running(2)", configFiles: 2 },
        { name: "worker" },
      ],
    })
    expect(dockerProjectRows({ observations })).toHaveLength(2)
  })

  test("container observations preserve scoped identity, ports, dependencies and truncation flags", () => {
    const observations = dockerObservations({
      observations: {
        version: 1,
        kind: "containers",
        observed: 2,
        truncated: true,
        rows: [
          {
            id: "a".repeat(64),
            name: "app-web-1",
            service: "web",
            state: "running",
            running: true,
            health: "healthy",
            exitCode: null,
            restartCount: 1,
            portCount: 5,
            ports: [
              { container: "80/tcp", host: "127.0.0.1", published: "8080" },
              { container: "443/tcp" },
            ],
            portsTruncated: true,
            dependencies: ["db", "cache"],
            dependenciesTruncated: false,
          },
          { name: "" },
        ],
      },
    })
    expect(observations?.kind).toBe("containers")
    const rows = dockerContainerRows({ observations })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      name: "app-web-1",
      service: "web",
      state: "running",
      running: true,
      health: "healthy",
      restartCount: 1,
      portCount: 5,
      portsTruncated: true,
      dependencies: ["db", "cache"],
    })
    expect(rows[0]!.ports).toEqual([
      { container: "80/tcp", host: "127.0.0.1", published: "8080" },
      { container: "443/tcp" },
    ])
  })

  test("unknown versions and malformed observations are ignored", () => {
    expect(dockerObservations({ observations: { version: 2, kind: "containers", rows: [] } })).toBeUndefined()
    expect(dockerObservations({ observations: { version: 1, kind: "other", rows: [] } })).toBeUndefined()
    expect(dockerObservations({ observations: null })).toBeUndefined()
    expect(dockerObservations(undefined)).toBeUndefined()
  })

  test("state is complete, partial or unavailable from structured metadata only", () => {
    expect(dockerState({ metadata: { complete: true } })).toBe("complete")
    expect(dockerState({ metadata: { complete: false } })).toBe("partial")
    expect(dockerState({ metadata: { action: "logs", complete: false } })).toBe("partial")
    expect(dockerState({ metadata: { action: "status", daemonReachable: false } })).toBe("unavailable")
    expect(
      dockerState({
        metadata: {
          complete: true,
          observations: { version: 1, kind: "containers", rows: [], observed: 1, truncated: true },
        },
      }),
    ).toBe("partial")
    expect(dockerState({ metadata: { complete: true }, status: "running" })).toBeUndefined()
    expect(dockerState({ metadata: { complete: true }, status: "error" })).toBeUndefined()
    expect(dockerState({})).toBe("unavailable")
  })

  test("gaps report bounded-row, inventory and log limitations", () => {
    expect(
      dockerGaps({
        action: "containers",
        excluded: 2,
        invalid: 1,
        truncated: true,
        observations: { version: 1, kind: "containers", rows: [], observed: 4, truncated: true },
      }),
    ).toEqual([
      { kind: "rowsTruncated", shown: 0, observed: 4 },
      { kind: "excluded", count: 2 },
      { kind: "invalid", count: 1 },
      { kind: "truncated" },
    ])
    expect(dockerGaps({ action: "logs", complete: false })).toEqual([{ kind: "logsPartial" }])
    expect(dockerGaps({ action: "overview" })).toEqual([{ kind: "noObservations" }])
    expect(dockerGaps({ action: "discover", projectsUnavailable: "compose ls failed" })).toEqual([
      { kind: "noObservations" },
      { kind: "projectsUnavailable", reason: "compose ls failed" },
    ])
    expect(dockerGaps({ action: "containers", outputTruncated: true })).toEqual([
      { kind: "noObservations" },
      { kind: "outputTruncated" },
    ])
  })

  test("counts fall back to observation coverage instead of rendered row count", () => {
    expect(
      dockerCounts({
        projects: 3,
        services: 2,
        excluded: 1,
        projectsDuplicates: 1,
        observations: { version: 1, kind: "containers", rows: [], observed: 7, truncated: true },
      }),
    ).toMatchObject({ projects: 3, services: 2, containers: 7, excluded: 1, duplicates: 1 })
    expect(
      dockerCounts({
        findings: [
          { severity: "warning", code: "container_not_running", detail: "web/stopped" },
          { severity: "info", code: "container_restarted", detail: "web restartCount=1" },
        ],
      }),
    ).toMatchObject({ findings: 2 })
  })

  test("plan v1 exposes a preview without approval or execution", () => {
    const plan = dockerPlan({
      plan: {
        version: 1,
        operation: "restart",
        disposition: "change",
        fingerprint: "b".repeat(64),
        target: { project: "app", service: "web", container: "app-web-1", id: "a".repeat(64) },
        observed: {
          state: "running",
          running: true,
          startedAt: "2026-11-30T00:00:00Z",
          finishedAt: "2026-11-30T00:00:00Z",
          restartCount: 2,
          exitCode: 0,
        },
        desiredRunning: true,
        approvalGranted: false,
        executionAvailable: false,
      },
    })
    expect(plan).toMatchObject({
      operation: "restart",
      disposition: "change",
      desiredRunning: true,
      approvalGranted: false,
      executionAvailable: false,
    })
    expect(plan).not.toHaveProperty("applied")
  })

  test("plan rejects malformed, unknown-version and approval/execution claims", () => {
    const valid = {
      version: 1,
      operation: "start",
      disposition: "noop",
      fingerprint: "c".repeat(64),
      target: { project: "app", service: "web", container: "app-web-1", id: "d".repeat(64) },
      observed: { state: "running", running: true },
      desiredRunning: true,
      approvalGranted: false,
      executionAvailable: false,
    }
    expect(dockerPlan({ plan: { ...valid, version: 2 } })).toBeUndefined()
    expect(dockerPlan({ plan: { ...valid, operation: "remove" } })).toBeUndefined()
    expect(dockerPlan({ plan: { ...valid, disposition: "applied" } })).toBeUndefined()
    expect(dockerPlan({ plan: { ...valid, fingerprint: "short" } })).toBeUndefined()
    expect(dockerPlan({ plan: { ...valid, approvalGranted: true } })).toBeUndefined()
    expect(dockerPlan({ plan: { ...valid, executionAvailable: true } })).toBeUndefined()
    expect(dockerPlan({ plan: { ...valid, target: { project: "app" } } })).toBeUndefined()
    expect(dockerPlan({ plan: { ...valid, observed: { state: "running" } } })).toBeUndefined()
    expect(dockerPlan(undefined)).toBeUndefined()
    expect(dockerAction({ action: "plan" })).toBe("plan")
  })

  test("identity and inspect detail read only source-owned scalar fields", () => {
    expect(
      dockerIdentity({
        action: "logs",
        project: "app",
        service: "web",
        container: "app-web-1",
        id: "a".repeat(64),
        context: "desktop-linux",
        transport: "npipe",
      }),
    ).toEqual({
      action: "logs",
      project: "app",
      service: "web",
      container: "app-web-1",
      id: "a".repeat(64),
      context: "desktop-linux",
      transport: "npipe",
    })
    expect(dockerAction({ action: "unsupported" })).toBeUndefined()
    expect(
      dockerInspectPorts({
        ports: [
          { container: "80/tcp", host: "127.0.0.1", published: "8080" },
          { container: "" },
        ],
      }),
    ).toEqual([{ container: "80/tcp", host: "127.0.0.1", published: "8080" }])
    expect(
      dockerInspectMounts({
        mounts: [
          { type: "bind", destination: "/app", readOnly: true },
          { destination: "" },
        ],
      }),
    ).toEqual([{ type: "bind", destination: "/app", readOnly: true }])
    expect(dockerNetworks({ networks: ["frontend", "", "backend"] })).toEqual(["frontend", "backend"])
    expect(
      dockerFindings({
        findings: [
          { severity: "critical", code: "x", detail: "detail" },
          { severity: "unknown", code: "ignored" },
        ],
      }),
    ).toEqual([{ severity: "critical", code: "x", detail: "detail" }])
  })
})
