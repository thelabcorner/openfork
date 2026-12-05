import type { OpencodeClient } from "@opencode-ai/sdk/v2/client"
import { loadRootSessionsFast } from "../src/context/global-sync/session-load"
import {
  createStartupSessionHydrationController,
  hydrateStartupSessionLists,
  planStartupSessionHydration,
  startupChatVisible,
  type StartupSessionProject,
} from "../src/context/startup-session-hydration"

/**
 * Request-count benchmark for startup project session-list hydration.
 *
 * Run with: bun scripts/bench-startup-session-hydration.ts
 *
 * The load callback goes through the real Tier-1 client entry
 * (`loadRootSessionsFast` -> `global.sessionRoots`) against a recording fake
 * transport. These are exact startup list request counts and concurrency
 * bounds, NOT wall-clock/p95 application latency. The modeled baseline is the
 * pre-change source path: every persisted project was hydrated regardless of
 * chat-sidebar visibility. The current column is the demand-driven hydrator in
 * src/context/startup-session-hydration.ts.
 */

const projects = (count: number): StartupSessionProject[] =>
  Array.from({ length: count }, (_, index) => ({
    worktree: `C:/Projects/project-${index}`,
    expanded: index % 3 === 0,
  }))

const transport = () => {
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
        throw new Error(`unexpected startup client surface: ${String(property)}`)
      },
    },
  ) as unknown as OpencodeClient
  return {
    requests,
    maxActive: () => maxActive,
    load: (project: StartupSessionProject, options: { projectID?: string }) =>
      loadRootSessionsFast({
        client,
        directory: project.worktree,
        projectID: options.projectID,
        limit: 50,
      }),
  }
}

const modeledBaseline = async (list: readonly StartupSessionProject[]) => {
  const first = list[0]
  if (!first) return { requests: 0, abandonedOnClose: 0 }
  const wire = transport()
  const plan = planStartupSessionHydration(list, first.worktree)
  // Pre-change behavior: unconditional foreground + background, no visibility
  // gate, exactly one request per project (in-flight/cache dedupe per key).
  await wire.load(plan.foreground!, {})
  for (const project of plan.background) await wire.load(project, {})
  return { requests: wire.requests.length, abandonedOnClose: 0 }
}

const current = async (list: readonly StartupSessionProject[], visible: boolean) => {
  const wire = transport()
  const plan = planStartupSessionHydration(list, list[0]?.worktree)
  const abandoned: string[] = []
  await hydrateStartupSessionLists({
    foreground: plan.foreground,
    background: plan.background,
    isVisible: () => visible,
    concurrency: 2,
    wait: async () => {},
    load: wire.load,
    onAbandon: (project, phase) => abandoned.push(`${phase}:${project.worktree}`),
  })
  return { requests: wire.requests.length, maxConcurrent: wire.maxActive(), abandonedBeforeStart: abandoned.length }
}

const currentInterrupted = async (list: readonly StartupSessionProject[]) => {
  let visible = true
  const started: string[] = []
  const releases: Array<() => void> = []
  const plan = planStartupSessionHydration(list, list[0]?.worktree)
  const running = hydrateStartupSessionLists({
    foreground: plan.foreground,
    background: plan.background,
    isVisible: () => visible,
    concurrency: 2,
    wait: async () => {},
    load: (project) =>
      new Promise<void>((resolve) => {
        started.push(project.worktree)
        releases.push(resolve)
      }),
  })
  // Let the foreground request plus the two bounded background requests begin,
  // then model the user collapsing the sidebar mid-hydration.
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  visible = false
  while (releases.length > 0) releases.shift()!()
  const result = await running
  return {
    startedRequests: started.length,
    abandonedAfterClose: result.abandoned,
  }
}

const currentEvictionReopen = async (list: readonly StartupSessionProject[]) => {
  let panelOpened = true
  let desktop = true
  const wire = transport()
  const materialized = new Set<string>()
  const plan = planStartupSessionHydration(list, list[0]?.worktree)
  const load = async (project: StartupSessionProject, options: { priority: string; projectID?: string }) => {
    if (materialized.has(project.worktree)) return
    await wire.load(project, options)
    materialized.add(project.worktree)
  }
  const controller = createStartupSessionHydrationController({
    isVisible: () => startupChatVisible({ panelOpened, desktop }),
    isReady: () => true,
    run: ({ isCurrent, isVisible }) =>
      hydrateStartupSessionLists({
        foreground: plan.foreground,
        background: plan.background,
        isVisible,
        isCurrent,
        wait: async () => {},
        load,
      }),
  })

  await controller.request()
  const firstOpenRequests = wire.requests.length
  const evicted = list[Math.min(3, list.length - 1)]?.worktree
  if (evicted) materialized.delete(evicted)
  desktop = false
  controller.release()
  desktop = true
  await controller.request()
  return {
    firstOpenRequests,
    afterEvictReopenRequests: wire.requests.length - firstOpenRequests,
    evictedWorktree: evicted,
  }
}

const samples = []
for (const count of [1, 10, 100]) {
  const list = projects(count)
  samples.push({
    projects: count,
    baselineUnconditional: await modeledBaseline(list),
    currentCollapsed: await current(list, false),
    currentOpen: await current(list, true),
    currentInterrupted: await currentInterrupted(list),
    currentEvictionReopen: await currentEvictionReopen(list),
  })
}

console.log(
  JSON.stringify(
    {
      benchmark: "Startup project session-list request counts",
      source: "packages/app/src/context/{layout.tsx,startup-session-hydration.ts}",
      transport: "loadRootSessionsFast -> global.sessionRoots (recording fake)",
      note: "Deterministic request/concurrency counts; no real sidecar, wall-clock, p95 or installed-Electron claim.",
      samples,
    },
    null,
    2,
  ),
)
