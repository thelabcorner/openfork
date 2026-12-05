import { describe, expect, test } from "bun:test"
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client"
import type {
  McpListInput,
  McpResourceCatalogInput,
  SessionApi,
  SessionInfo,
  SessionListInput,
} from "@opencode-ai/client/promise"
import { QueryClient } from "@tanstack/solid-query"
import { canDisposeDirectory, pickDirectoriesToEvict } from "./global-sync/eviction"
import {
  estimateRootSessionTotal,
  loadRootSessions,
  loadRootSessionsFast,
  rootSessionFastPathUnavailable,
} from "./global-sync/session-load"
import {
  createDirectoryBootstrapGate,
  loadActiveSessionsQuery,
  loadMcpQuery,
  loadMcpResourcesQuery,
  seedActiveSessionStatuses,
  sessionIndexDirectory,
  shouldVerifySessionActivity,
  STUCK_WORKING_PROOF_MS,
  telemetryStatusTransition,
} from "./server-sync"
import { ServerScope } from "@/utils/server-scope"
import { createServerSession } from "./server-session"
import type { ServerApi } from "@/utils/server"

type McpApi = ServerApi["mcp"]

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((next, fail) => {
    resolve = next
    reject = fail
  })
  return { promise, resolve, reject }
}

describe("directory bootstrap gate", () => {
  test("serializes directory waves and releases the next wave after completion", async () => {
    const gate = createDirectoryBootstrapGate()
    const hold = deferred<void>()
    const order: string[] = []

    const first = gate.run(async () => {
      order.push("a:start")
      await hold.promise
      order.push("a:end")
    })
    const second = gate.run(async () => {
      order.push("b:start")
      order.push("b:end")
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(["a:start"])
    expect(gate.snapshot()).toEqual({ active: 1, queued: 1, maxActive: 1 })

    hold.resolve()
    await Promise.all([first, second])
    expect(order).toEqual(["a:start", "a:end", "b:start", "b:end"])
    expect(gate.snapshot()).toEqual({ active: 0, queued: 0, maxActive: 1 })
  })

  test("a failed wave cannot poison later directory bootstrap work", async () => {
    const gate = createDirectoryBootstrapGate()
    const first = gate.run(async () => {
      throw new Error("expected")
    })
    const second = gate.run(async () => "next")

    await expect(first).rejects.toThrow("expected")
    await expect(second).resolves.toBe("next")
    expect(gate.snapshot()).toEqual({ active: 0, queued: 0, maxActive: 1 })
  })
})

describe("MCP queries", () => {
  test("loads current servers for the requested location", async () => {
    const calls: unknown[] = []
    const queryClient = new QueryClient()
    const result = await queryClient.fetchQuery(
      loadMcpQuery(ServerScope.local, "/project", {
        list: async (input: McpListInput = {}) => {
          calls.push(input)
          return {
            location: { directory: "/project", project: { id: "project", directory: "/project" } },
            data: [
              { name: "docs", status: { status: "connected" } },
              { name: "search", status: { status: "pending" } },
            ],
          }
        },
      } as unknown as McpApi),
    )

    expect(calls).toEqual([{ location: { directory: "/project" } }])
    expect(result).toEqual({ docs: { status: "connected" }, search: { status: "pending" } })
  })

  test("loads and keys the current resource catalog", async () => {
    const calls: unknown[] = []
    const queryClient = new QueryClient()
    const result = await queryClient.fetchQuery(
      loadMcpResourcesQuery(ServerScope.local, "/project", {
        resource: {
          catalog: async (input: McpResourceCatalogInput = {}) => {
            calls.push(input)
            return {
              location: { directory: "/project", project: { id: "project", directory: "/project" } },
              data: {
                resources: [{ server: "docs", name: "Guide", uri: "docs://guide" }],
                templates: [],
              },
            }
          },
        },
      } as unknown as McpApi),
    )

    expect(calls).toEqual([{ location: { directory: "/project" } }])
    expect(result).toEqual({ "docs:docs://guide": { server: "docs", name: "Guide", uri: "docs://guide" } })
  })
})

describe("active session query", () => {
  test("reconciles status only on telemetry activity edges", () => {
    expect(
      telemetryStatusTransition({ previous: undefined, next: "generating", statusWorking: false, paused: false }),
    ).toBe("busy")
    expect(
      telemetryStatusTransition({ previous: "reasoning", next: "generating", statusWorking: true, paused: false }),
    ).toBeUndefined()
    expect(
      telemetryStatusTransition({ previous: "tool", next: "idle", statusWorking: true, paused: false }),
    ).toBe("idle")
    expect(
      telemetryStatusTransition({ previous: undefined, next: "idle", statusWorking: true, paused: false }),
    ).toBeUndefined()
    expect(
      telemetryStatusTransition({ previous: undefined, next: "generating", statusWorking: false, paused: true }),
    ).toBeUndefined()
  })

  test("loads active sessions once and seeds status without resolving info", async () => {
    let calls = 0
    const session = createServerSession({} as OpencodeClient)
    let resolveCalls = 0
    const originalResolve = session.resolve
    session.resolve = (...args) => {
      resolveCalls += 1
      return originalResolve(...args)
    }
    const queryClient = new QueryClient()
    const options = loadActiveSessionsQuery(
      ServerScope.local,
      {
        active: async () => {
          calls++
          return { ses_running: { type: "running" } }
        },
      },
      session,
    )

    expect(await queryClient.fetchQuery(options)).toEqual({ ses_running: { type: "running" } })
    expect(await queryClient.fetchQuery(options)).toEqual({ ses_running: { type: "running" } })
    expect(calls).toBe(1)
    expect(resolveCalls).toBe(0)
    expect(session.data.session_status.ses_running).toEqual({ type: "busy" })
    expect(options.enabled).toBe(true)
    expect([...options.queryKey]).toEqual([ServerScope.local, "activeSessions"])
  })

  test("does not overwrite statuses already written by events", () => {
    const session = createServerSession({} as OpencodeClient)
    session.set("session_status", "ses_retry", { type: "retry", attempt: 2, message: "retrying", next: 10 })

    seedActiveSessionStatuses(session, {
      ses_running: { type: "running" },
      ses_retry: { type: "running" },
    })

    expect(session.data.session_status.ses_running).toEqual({ type: "busy" })
    expect(session.data.session_status.ses_retry).toEqual({
      type: "retry",
      attempt: 2,
      message: "retrying",
      next: 10,
    })
  })
})

describe("stuck working verification", () => {
  test("verifies claimed-live sessions with no live telemetry evidence", () => {
    // The reported bug: renderer-local busy with no telemetry row while the
    // server is idle (lost terminal status event, no repair barrier fired).
    expect(shouldVerifySessionActivity({ working: true, status: { type: "busy" }, telemetry: undefined })).toBe(true)
    expect(
      shouldVerifySessionActivity({ working: true, status: { type: "busy" }, telemetry: { phase: "idle", updatedAt: 1_000 } }),
    ).toBe(true)
    expect(shouldVerifySessionActivity({ working: true, status: undefined, telemetry: undefined })).toBe(true)
  })

  test("verifies stale live-phase rows that can never produce a live -> idle edge", () => {
    // Screenshot state: stuck requesting row with no turn anchor, frozen long
    // after the server went idle (live-state eviction + stale event residue).
    expect(
      shouldVerifySessionActivity({
        working: true,
        status: { type: "busy" },
        telemetry: { phase: "requesting", updatedAt: 1_000 },
        nowMs: 1_000 + STUCK_WORKING_PROOF_MS + 1,
      }),
    ).toBe(true)
  })

  test("never verifies sessions with fresh live telemetry phases", () => {
    for (const phase of ["requesting", "generating", "reasoning", "tool", "retrying"] as const) {
      expect(
        shouldVerifySessionActivity({ working: true, status: { type: "busy" }, telemetry: { phase, updatedAt: 9_000 }, nowMs: 10_000 }),
      ).toBe(false)
    }
  })

  test("never verifies idle render state", () => {
    expect(
      shouldVerifySessionActivity({ working: false, status: { type: "busy" }, telemetry: undefined }),
    ).toBe(false)
    expect(shouldVerifySessionActivity({ working: false, status: undefined, telemetry: undefined })).toBe(false)
  })

  test("exempts proof-backed scheduled retry backoff without hiding overdue retries", () => {
    const retry = (next: number) =>
      ({
        working: true,
        status: { type: "retry", attempt: 2, message: "retrying", next },
        telemetry: { phase: "idle", updatedAt: 0 },
      }) as const
    // Next attempt still scheduled: the retry executor holds the generation.
    expect(shouldVerifySessionActivity({ ...retry(9_000), nowMs: 1_000 })).toBe(false)
    // Deadline passed with no telemetry: the executor likely died, repair it.
    expect(shouldVerifySessionActivity({ ...retry(1_000), nowMs: 9_000 })).toBe(true)
  })
})

describe("pickDirectoriesToEvict", () => {
  test("keeps pinned stores and evicts idle stores", () => {
    const now = 5_000
    const picks = pickDirectoriesToEvict({
      stores: ["a", "b", "c", "d"],
      state: new Map([
        ["a", { lastAccessAt: 1_000 }],
        ["b", { lastAccessAt: 4_900 }],
        ["c", { lastAccessAt: 4_800 }],
        ["d", { lastAccessAt: 3_000 }],
      ]),
      pins: new Set(["a"]),
      max: 2,
      ttl: 1_500,
      now,
    })

    expect(picks).toEqual(["d", "c"])
  })
})

describe("loadRootSessions", () => {
  test("loads and normalizes a limited page of root sessions", async () => {
    const calls: SessionListInput[] = []

    const result = await loadRootSessions({
      api: {
        list: async (query = {}) => {
          calls.push(query)
          return { data: [sessionInfo("session-1")], cursor: {} }
        },
      } satisfies Pick<SessionApi, "list">,
      directory: "dir",
      limit: 10,
    })

    expect(result.data).toEqual([
      expect.objectContaining({ id: "session-1", directory: "dir", slug: "session-1", version: "" }),
    ])
    expect(result.limited).toBe(true)
    expect(calls).toEqual([{ directory: "dir", parentID: null, limit: 10, order: "desc" }])
  })

  test("propagates list failures", () => {
    expect(
      loadRootSessions({
        api: {
          list: async () => {
            throw new Error("failed")
          },
        } satisfies Pick<SessionApi, "list">,
        directory: "dir",
        limit: 25,
      }),
    ).rejects.toThrow("failed")
  })

  test("uses the global bootstrap-free root-session surface", async () => {
    const calls: unknown[] = []
    const result = await loadRootSessionsFast({
      client: {
        global: {
          sessionRoots: async (query: unknown) => {
            calls.push(query)
            return { data: [sessionInfo("session-fast")] }
          },
        },
      } as unknown as OpencodeClient,
      directory: "dir",
      limit: 50,
    })

    expect(calls).toEqual([{ directory: "dir", limit: "50" }])
    expect(result.data).toEqual([expect.objectContaining({ id: "session-fast", directory: "dir" })])
    expect(result.limited).toBe(true)
  })

  test("keeps the authoritative project scope on the bootstrap-free surface", async () => {
    const calls: unknown[] = []
    const client = new Proxy(
      {
        global: {
          sessionRoots: async (query: unknown) => {
            calls.push(query)
            return { data: [sessionInfo("session-scoped")] }
          },
        },
      },
      {
        get(target, property) {
          if (property === "global") return target.global
          // A project-scoped startup read must not fall back to an
          // instance-scoped session list or any execution surface.
          throw new Error(`unexpected startup client surface: ${String(property)}`)
        },
      },
    ) as unknown as OpencodeClient

    const result = await loadRootSessionsFast({
      client,
      directory: "dir",
      projectID: "project-1",
      limit: 200,
    })

    expect(calls).toEqual([{ directory: "dir", projectID: "project-1", limit: "200" }])
    expect(result.data).toHaveLength(1)
  })

  test("only treats missing-method responses as fast-path compatibility misses", () => {
    expect(rootSessionFastPathUnavailable({ status: 404 })).toBe(true)
    expect(rootSessionFastPathUnavailable({ response: { status: 405 } })).toBe(true)
    expect(rootSessionFastPathUnavailable(new Error("missing", { cause: { status: 404 } }))).toBe(true)
    expect(rootSessionFastPathUnavailable({ status: 500 })).toBe(false)
    expect(rootSessionFastPathUnavailable(new Error("network"))).toBe(false)
  })
})

function sessionInfo(id: string) {
  return {
    id,
    projectID: "project-1",
    agent: "build",
    model: { id: "model-1", providerID: "provider-1" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    title: id,
    location: { directory: "dir" },
  } as SessionInfo
}

describe("estimateRootSessionTotal", () => {
  test("keeps exact total for full fetches", () => {
    expect(estimateRootSessionTotal({ count: 42, limit: 10, limited: false })).toBe(42)
  })

  test("marks has-more for full-limit limited fetches", () => {
    expect(estimateRootSessionTotal({ count: 10, limit: 10, limited: true })).toBe(11)
  })

  test("keeps exact total when limited fetch is under limit", () => {
    expect(estimateRootSessionTotal({ count: 9, limit: 10, limited: true })).toBe(9)
  })
})

describe("sessionIndexDirectory", () => {
  const projects = [
    { id: "project-a", worktree: "/project-a", sandboxes: ["/project-a-sandbox"] },
    { id: "chats", worktree: "/chat-root", sandboxes: [] },
  ]

  test("keeps exact project roots and sandboxes", () => {
    expect(sessionIndexDirectory({ projectID: "project-a", directory: "/project-a" }, projects)).toBe("/project-a")
    expect(sessionIndexDirectory({ projectID: "project-a", directory: "/project-a-sandbox" }, projects)).toBe(
      "/project-a-sandbox",
    )
  })

  test("indexes generated project-local directories under their canonical project", () => {
    expect(sessionIndexDirectory({ projectID: "chats", directory: "/chat-root/sessions/ses_123" }, projects)).toBe(
      "/chat-root",
    )
  })

  test("preserves the actual directory when project metadata is unavailable", () => {
    expect(sessionIndexDirectory({ projectID: "unknown", directory: "/unindexed" }, projects)).toBe("/unindexed")
  })
})

describe("canDisposeDirectory", () => {
  test("rejects pinned or inflight directories", () => {
    expect(
      canDisposeDirectory({
        directory: "dir",
        hasStore: true,
        pinned: true,
        booting: false,
        loadingSessions: false,
      }),
    ).toBe(false)
    expect(
      canDisposeDirectory({
        directory: "dir",
        hasStore: true,
        pinned: false,
        booting: true,
        loadingSessions: false,
      }),
    ).toBe(false)
    expect(
      canDisposeDirectory({
        directory: "dir",
        hasStore: true,
        pinned: false,
        booting: false,
        loadingSessions: true,
      }),
    ).toBe(false)
  })

  test("accepts idle unpinned directory store", () => {
    expect(
      canDisposeDirectory({
        directory: "dir",
        hasStore: true,
        pinned: false,
        booting: false,
        loadingSessions: false,
      }),
    ).toBe(true)
  })
})
