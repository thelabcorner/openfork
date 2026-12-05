import { describe, expect, test } from "bun:test"
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client"
import { loadRootSessionsFast } from "./global-sync/session-load"
import {
  createStartupSessionHydrationController,
  hydrateStartupSessionLists,
  planStartupSessionHydration,
  startupChatVisible,
  type StartupSessionProject,
} from "./startup-session-hydration"

describe("planStartupSessionHydration", () => {
  test("loads the last active project in the foreground", () => {
    const projects = [
      { worktree: "C:/alpha", expanded: false },
      { worktree: "C:/beta", expanded: true },
      { worktree: "C:/gamma", expanded: true },
    ]

    const result = planStartupSessionHydration(projects, "C:\\alpha")

    expect(result.foreground).toBe(projects[0])
    expect(result.background).toEqual([projects[1], projects[2]])
  })

  test("prioritizes expanded projects while preserving stable order", () => {
    const projects = [
      { worktree: "/a", expanded: false },
      { worktree: "/b", expanded: true },
      { worktree: "/c", expanded: false },
      { worktree: "/d", expanded: true },
    ]

    const result = planStartupSessionHydration(projects)
    expect(result.foreground).toBe(projects[1])
    expect(result.background).toEqual([
      projects[3],
      projects[0],
      projects[2],
    ])
  })

  test("falls back to the first project when there is no expanded or remembered project", () => {
    const projects = [
      { worktree: "/a", expanded: false },
      { worktree: "/b", expanded: false },
    ]

    const result = planStartupSessionHydration(projects, "/missing")
    expect(result.foreground).toBe(projects[0])
    expect(result.background).toEqual([projects[1]])
  })

  test("follows the latest project move instead of a stale index", () => {
    const projects = [
      { worktree: "/a", expanded: false },
      { worktree: "/b", expanded: false },
      { worktree: "/c", expanded: false },
    ]
    const moved = [projects[2]!, projects[0]!, projects[1]!]

    const result = planStartupSessionHydration(moved, "/b")
    expect(result.foreground).toBe(moved[2])
    expect(result.background).toEqual([moved[0], moved[1]])
  })

  test("never drops or duplicates a persisted project from the visible plan", () => {
    for (const count of [1, 10, 100]) {
      const projects = projectList(count)
      const plan = planStartupSessionHydration(projects, projects[0]!.worktree)
      const planned = [plan.foreground!, ...plan.background].map((project) => project.worktree)

      expect(planned).toHaveLength(count)
      expect(new Set(planned).size).toBe(count)
      expect(new Set(planned)).toEqual(new Set(projects.map((project) => project.worktree)))
    }
  })
})

const deferred = <T,>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((next) => {
    resolve = next
  })
  return { promise, resolve }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const projectList = (count: number): StartupSessionProject[] =>
  Array.from({ length: count }, (_, index) => ({
    worktree: index % 2 === 0 ? `C:/Projects/project-${index}` : `C:\\Projects\\project-${index}`,
    expanded: index % 3 === 0,
  }))

/**
 * Startup request-count harness. The load callback goes through the real
 * bootstrap-free Tier-1 client entry (`loadRootSessionsFast` ->
 * `global.sessionRoots`), so counts are exact client/network request counts for
 * the startup list call graph, not model-level estimates.
 */
const tier1Harness = (count: number) => {
  const requests: Array<{ directory?: unknown; projectID?: unknown; limit?: unknown }> = []
  let active = 0
  let maxActive = 0
  const client = new Proxy(
    {
      global: {
        sessionRoots: async (query: { directory?: unknown; projectID?: unknown; limit?: unknown }) => {
          requests.push(query)
          active += 1
          maxActive = Math.max(maxActive, active)
          await Promise.resolve()
          active -= 1
          return { data: [] }
        },
      },
    },
    {
      get(target, property) {
        if (property === "global") return target.global
        // Any fallback (`session.list`) or runtime surface (`instance`,
        // `experimental`) would trip this; the startup path must stay Tier-1.
        throw new Error(`unexpected startup client surface: ${String(property)}`)
      },
    },
  ) as unknown as OpencodeClient
  const load = async (project: StartupSessionProject, options: { priority: string; projectID?: string }) =>
    loadRootSessionsFast({
      client,
      directory: project.worktree,
      projectID: options.projectID,
      limit: 50,
    })
  return { requests, load, concurrency: () => maxActive, count }
}

describe("hydrateStartupSessionLists", () => {
  test("a collapsed chat sidebar starts zero project list requests for 1/10/100 projects", async () => {
    for (const count of [1, 10, 100]) {
      const harness = tier1Harness(count)
      const projects = projectList(count)
      const plan = planStartupSessionHydration(projects, projects[0]!.worktree)
      const abandoned: string[] = []
      const result = await hydrateStartupSessionLists({
        foreground: plan.foreground,
        background: plan.background,
        isVisible: () => false,
        load: harness.load,
        onAbandon: (project, phase) => abandoned.push(`${phase}:${project.worktree}`),
      })

      expect(harness.requests).toEqual([])
      expect(result.foregroundStarted).toBe(false)
      expect(result.backgroundStarted).toBe(0)
      expect(result.abandoned).toBe(count)
      expect(abandoned).toHaveLength(count)
    }
  })

  test("an opened chat sidebar keeps exactly one request per project and bounded concurrency", async () => {
    for (const count of [1, 10, 100]) {
      const harness = tier1Harness(count)
      const projects = projectList(count)
      const plan = planStartupSessionHydration(projects, projects[0]!.worktree)
      const result = await hydrateStartupSessionLists({
        foreground: plan.foreground,
        background: plan.background,
        isVisible: () => true,
        concurrency: 2,
        wait: async () => {},
        load: harness.load,
      })

      expect(harness.requests).toHaveLength(count)
      expect(new Set(harness.requests.map((request) => request.directory)).size).toBe(count)
      // The visible sidebar keeps the same recent-window/list limit as before;
      // this is not a metadata-only truncation that could lose rows or counts.
      expect(harness.requests.every((request) => request.limit === "50")).toBe(true)
      expect(result.foregroundStarted).toBe(true)
      expect(result.foregroundLoaded).toBe(true)
      expect(result.backgroundStarted).toBe(count - 1)
      expect(result.backgroundLoaded).toBe(count - 1)
      expect(result.abandoned).toBe(0)
      expect(harness.concurrency()).toBeLessThanOrEqual(2)
    }
  })

  test("passes the authoritative projectID so a late catalog does not need a second list wave", async () => {
    const harness = tier1Harness(3)
    const projects = [
      { worktree: "C:/Projects/a", expanded: true },
      { worktree: "C:/Projects/b", expanded: false },
      { worktree: "C:/Projects/c", expanded: false },
    ]
    const plan = planStartupSessionHydration(projects, projects[0]!.worktree)
    await hydrateStartupSessionLists({
      foreground: plan.foreground,
      background: plan.background,
      isVisible: () => true,
      projectID: (project) => `proj-${project.worktree.slice(-1)}`,
      wait: async () => {},
      load: harness.load,
    })

    expect(harness.requests).toEqual([
      { directory: "C:/Projects/a", projectID: "proj-a", limit: "50" },
      { directory: "C:/Projects/b", projectID: "proj-b", limit: "50" },
      { directory: "C:/Projects/c", projectID: "proj-c", limit: "50" },
    ])
  })

  test("closing mid-run abandons unstarted projects, and re-opening loads only the remainder", async () => {
    let visible = true
    const waitGate = deferred<void>()
    const started: string[] = []
    const releases: Array<() => void> = []
    const projects = Array.from({ length: 5 }, (_, index) => ({ worktree: `/p${index}`, expanded: false }))
    const load = (project: StartupSessionProject) =>
      new Promise<void>((resolve) => {
        started.push(project.worktree)
        releases.push(resolve)
      })

    const running = hydrateStartupSessionLists({
      foreground: projects[0],
      background: projects.slice(1),
      isVisible: () => visible,
      concurrency: 2,
      wait: () => waitGate.promise,
      load,
    })

    await flush()
    expect(started).toEqual(["/p0"])
    releases.shift()!()
    await flush()
    expect(started).toEqual(["/p0", "/p1", "/p2"])

    visible = false
    while (releases.length > 0) releases.shift()!()
    const stopped = await running
    expect(stopped.foregroundLoaded).toBe(true)
    expect(stopped.backgroundStarted).toBe(2)
    expect(stopped.abandoned).toBe(2)
    expect(started).toEqual(["/p0", "/p1", "/p2"])

    visible = true
    const loaded = new Set(started)
    const resumed: string[] = []
    const reopened = await hydrateStartupSessionLists({
      foreground: projects[0],
      background: projects.slice(1),
      isVisible: () => true,
      isLoaded: (project) => loaded.has(project.worktree),
      wait: async () => {},
      load: (project) => {
        resumed.push(project.worktree)
        return Promise.resolve()
      },
    })

    expect(resumed).toEqual(["/p3", "/p4"])
    expect(reopened.foregroundStarted).toBe(false)
    expect(reopened.backgroundStarted).toBe(2)
    expect(reopened.abandoned).toBe(0)
  })

  test("a stale generation cannot start background work after a rapid re-open", async () => {
    const foreground = deferred<void>()
    const wait = deferred<void>()
    const calls: string[] = []
    const projects = [{ worktree: "/fg" }, { worktree: "/bg" }]
    let generation = 1
    const running = hydrateStartupSessionLists({
      foreground: projects[0],
      background: [projects[1]!],
      isVisible: () => true,
      isCurrent: () => generation === 1,
      wait: () => wait.promise,
      load: (project) => {
        calls.push(project.worktree)
        return project.worktree === "/fg" ? foreground.promise : Promise.resolve()
      },
    })

    await flush()
    expect(calls).toEqual(["/fg"])
    generation = 2
    wait.resolve()
    foreground.resolve()
    const result = await running

    expect(calls).toEqual(["/fg"])
    expect(result.backgroundStarted).toBe(0)
    expect(result.abandoned).toBe(1)
  })
})

describe("startupChatVisible", () => {
  test("requires both persisted panel intent and the desktop breakpoint", () => {
    expect(startupChatVisible({ panelOpened: false, desktop: false })).toBe(false)
    expect(startupChatVisible({ panelOpened: false, desktop: true })).toBe(false)
    expect(startupChatVisible({ panelOpened: true, desktop: false })).toBe(false)
    expect(startupChatVisible({ panelOpened: true, desktop: true })).toBe(true)
  })
})

describe("startup hydration layout controller", () => {
  test("narrow -> wide -> narrow never starts hidden background work and widening resumes once", async () => {
    let panelOpened = true
    let desktop = false
    const materialized = new Set<string>()
    const requested: string[] = []
    const releases: Array<() => void> = []
    const projects = [
      { worktree: "/fg" },
      { worktree: "/bg1" },
      { worktree: "/bg2" },
      { worktree: "/bg3" },
    ]
    const headStart = deferred<void>()
    const load = (project: StartupSessionProject) => {
      if (materialized.has(project.worktree)) return Promise.resolve()
      requested.push(project.worktree)
      return new Promise<void>((resolve) => {
        releases.push(() => {
          materialized.add(project.worktree)
          resolve()
        })
      })
    }
    const controller = createStartupSessionHydrationController({
      isVisible: () => startupChatVisible({ panelOpened, desktop }),
      isReady: () => true,
      run: ({ isCurrent, isVisible }) =>
        hydrateStartupSessionLists({
          foreground: projects[0],
          background: projects.slice(1),
          isVisible,
          isCurrent,
          wait: () => headStart.promise,
          load,
        }),
    })

    await controller.request()
    expect(requested).toEqual([])

    desktop = true
    const first = controller.request()
    await flush()
    expect(requested).toEqual(["/fg"])

    // Narrowing while the foreground is in flight is a release, not a close:
    // panel intent stays true, queued background work is abandoned.
    desktop = false
    controller.release()
    headStart.resolve()
    releases.shift()!()
    await first
    expect(panelOpened).toBe(true)
    expect(requested).toEqual(["/fg"])

    desktop = true
    const second = controller.request()
    await flush()
    expect(requested).toEqual(["/fg", "/bg1", "/bg2"])
    while (releases.length > 0 || requested.length < projects.length) {
      while (releases.length > 0) releases.shift()!()
      await flush()
    }
    await second

    expect([...requested].sort()).toEqual(["/bg1", "/bg2", "/bg3", "/fg"])
    expect(requested.filter((worktree) => worktree === "/fg")).toHaveLength(1)
  })

  test("an evicted project reloads on reopen; warm keys issue no duplicate requests", async () => {
    let panelOpened = true
    let desktop = true
    const projects = Array.from({ length: 10 }, (_, index) => ({ worktree: `/p${index}` }))
    const materialized = new Set<string>()
    const requested: string[] = []
    const load = (project: StartupSessionProject) => {
      if (materialized.has(project.worktree)) return Promise.resolve()
      requested.push(project.worktree)
      materialized.add(project.worktree)
      return Promise.resolve()
    }
    const controller = createStartupSessionHydrationController({
      isVisible: () => startupChatVisible({ panelOpened, desktop }),
      isReady: () => true,
      run: ({ isCurrent, isVisible }) =>
        hydrateStartupSessionLists({
          foreground: projects[0],
          background: projects.slice(1),
          isVisible,
          isCurrent,
          wait: async () => {},
          load,
        }),
    })

    await controller.request()
    expect(requested).toHaveLength(10)

    // The child-store LRU evicts one unpinned background project while the
    // surface is hidden. No sticky loaded Set may suppress its reload.
    const evicted = projects[3]!.worktree
    materialized.delete(evicted)
    desktop = false
    controller.release()
    desktop = true
    await controller.request()

    expect(requested).toHaveLength(11)
    expect(requested.filter((worktree) => worktree === evicted)).toHaveLength(2)
    for (const project of projects) {
      if (project.worktree === evicted) continue
      expect(requested.filter((worktree) => worktree === project.worktree)).toHaveLength(1)
    }
    expect(panelOpened).toBe(true)
  })
})
