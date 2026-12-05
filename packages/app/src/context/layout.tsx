import { createMediaQuery } from "@solid-primitives/media"
import { createStore, produce, reconcile } from "solid-js/store"
import { batch, createEffect, createMemo, createSignal, onCleanup, onMount, type Accessor } from "solid-js"
import { useLocation } from "@solidjs/router"
import { createSimpleContext } from "@opencode-ai/ui/context"
import type { ResizeHandlePairSide } from "@opencode-ai/ui/resize-handle"
import { makeEventListener } from "@solid-primitives/event-listener"
import { useServerSync } from "./server-sync"
import { useServerSDK } from "./server-sdk"
import { RECENTLY_CLOSED_DISPLAY_LIMIT, ServerConnection, useServer } from "./server"
import { usePlatform } from "./platform"
import { Project } from "@opencode-ai/sdk/v2"
import type { Project as ProjectInfo } from "@opencode-ai/sdk/v2/client"
import { normalizeProjectInfo } from "./global-sync/utils"
import { Persist, persisted, removePersisted } from "@/utils/persist"
import { pathKey } from "@/utils/path-key"
import { decode64 } from "@/utils/base64"
import { same } from "@/utils/same"
import { createScrollPersistence, type SessionScroll } from "./layout-scroll"
import { createPathHelpers } from "./file/path"
import type { ProjectAvatarVariant } from "@opencode-ai/ui/v2/project-avatar-v2"
import { migrateLegacySessionStateKeys, ServerScope, SessionStateKey } from "@/utils/server-scope"
import { createSessionKeyReader, ensureSessionKey, pruneSessionKeys } from "./layout-helpers"
import { type DraftTab, useTabs } from "./tabs"
import { closeSessionTab, openSessionTab, previewSessionTab, type SessionTabs } from "./layout-tabs"
import {
  createStartupBackgroundWindow,
  createStartupChatLoadGuard,
  createStartupSessionHydrationController,
  hydrateStartupSessionLists,
  planStartupSessionHydration,
  startupChatVisible,
  browserStartupResourceScheduler,
} from "./startup-session-hydration"
import { startupMark, startupSpan } from "@/utils/startup-perf"
import { loadChatSidebarPane } from "@/pages/session/v2/chat-sidebar-preload"
import { findChatProject } from "@/utils/chat-project"
import { isAppTabPage } from "./app-tabs"
import { currentRoute, type LayoutRoute } from "./layout-route"
import { isOxpPlatform } from "@/oxp/platform"

export { createSessionKeyReader, ensureSessionKey, pruneSessionKeys }

export type { ProjectAvatarVariant }

export function getProjectAvatarVariant(key?: string): ProjectAvatarVariant {
  if (key === "mint") return "cyan"
  if (key === "lime") return "green"
  if (
    key === "orange" ||
    key === "yellow" ||
    key === "cyan" ||
    key === "green" ||
    key === "red" ||
    key === "pink" ||
    key === "blue" ||
    key === "purple" ||
    key === "gray"
  )
    return key
  return "gray"
}

const AVATAR_COLOR_KEYS = ["pink", "mint", "orange", "purple", "cyan", "lime"] as const
const DEFAULT_SIDEBAR_WIDTH = 344
const DEFAULT_FILE_TREE_WIDTH = 200
const DEFAULT_SESSION_WIDTH = 600
const DEFAULT_TERMINAL_HEIGHT = 280
const DEFAULT_BROWSER_PANEL_OPENED = false
const DEFAULT_PROJECT_EXPLORER_PANEL_OPENED = false
const DEFAULT_SESSION_CONTEXT_PANEL_OPENED = false
export type SessionContextTab = "context" | "limits"
export const DEFAULT_SESSION_CONTEXT_TAB: SessionContextTab = "context"
const DEFAULT_MODELS_PANEL_OPENED = false
const DEFAULT_LIMITS_PANEL_OPENED = false
const DEFAULT_CHATS_PANEL_OPENED = false
// The server-scoped request scheduler admits at most two background requests at
// once. Matching that limit here avoids manufacturing two additional promises
// that can do nothing except sit in the global queue; throughput is unchanged,
// while queue depth/microtask churn stay lower during startup.
const PROJECT_SESSION_LOAD_CONCURRENCY = 2
const FOREGROUND_SESSION_LOAD_HEAD_START_MS = 120
// Keep this in lockstep with pages/layout-new.tsx `isDesktop()`: the chat pane
// (and therefore its startup demand) only exists at this breakpoint.
const CHAT_SIDEBAR_DESKTOP_QUERY = "(min-width: 768px)"
export type AvatarColorKey = (typeof AVATAR_COLOR_KEYS)[number]

export function getAvatarColors(key?: string) {
  if (key && AVATAR_COLOR_KEYS.includes(key as AvatarColorKey)) {
    return {
      background: `var(--avatar-background-${key})`,
      foreground: `var(--avatar-text-${key})`,
    }
  }
  return {
    background: "var(--surface-info-base)",
    foreground: "var(--text-base)",
  }
}

type SessionView = {
  scroll: Record<string, SessionScroll>
  pendingMessage?: string
  pendingMessageAt?: number
  todoCollapsed?: boolean
}

type TabHandoff = {
  scope: ServerScope
  dir: string
  id: string
  at: number
}

export type LocalProject = Partial<Project> & { worktree: string; expanded: boolean }
export type HomeProjectSelection = { server: ServerConnection.Key; directory?: string }

// Route parsing is pure and has no business dragging this module's provider
// graph into anything that only needs to read a pathname.
export { currentRoute, type LayoutRoute }

const sessionPath = (key: string) => {
  const dir = SessionStateKey.route(key).split("/")[0]
  if (!dir) return
  const root = decode64(dir)
  if (!root) return
  return createPathHelpers(() => root)
}

const normalizeSessionTab = (path: ReturnType<typeof createPathHelpers> | undefined, tab: string) => {
  if (!tab.startsWith("file://")) return tab
  if (!path) return tab
  return path.tab(tab)
}

const normalizeSessionTabList = (path: ReturnType<typeof createPathHelpers> | undefined, all: string[]) => {
  const seen = new Set<string>()
  return all.flatMap((tab) => {
    const value = normalizeSessionTab(path, tab)
    if (seen.has(value)) return []
    seen.add(value)
    return [value]
  })
}

const normalizeStoredSessionTabs = (key: string, tabs: SessionTabs) => {
  const path = sessionPath(key)
  return {
    all: normalizeSessionTabList(path, tabs.all),
    active: tabs.active ? normalizeSessionTab(path, tabs.active) : tabs.active,
  }
}

export const { use: useLayout, provider: LayoutProvider } = createSimpleContext({
  name: "Layout",
  // The app shell is long-lived, but the lazily loaded shared chat sidebar is
  // hot-replaced independently. Reuse the context token across those updates.
  hmrKey: "@opencode-ai/app/Layout",
  gate: false,
  init: () => {
    const serverSdk = useServerSDK()
    const serverSync = useServerSync()
    const server = useServer()
    const tabs = useTabs()
    const platform = usePlatform()
    const location = useLocation()
    const route = createMemo(() => {
      const value = currentRoute(location.pathname, location.search)
      if (value.type === "home" || isAppTabPage(value.type)) return value
      if ("server" in value && value.server) return value
      if (value.type === "draft") {
        const draft = tabs.store.find((tab): tab is DraftTab => tab.type === "draft" && tab.draftID === value.draftID)
        if (draft) return { ...value, server: draft.server }
      }
      return { ...value, server: server.key }
    })

    const isRecord = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value)

    const migrate = (value: unknown) => {
      if (!isRecord(value)) return value

      const sidebar = value.sidebar
      const migratedSidebar = (() => {
        if (!isRecord(sidebar)) return sidebar
        if (typeof sidebar.workspaces !== "boolean") return sidebar
        return {
          ...sidebar,
          workspaces: {},
          workspacesDefault: sidebar.workspaces,
        }
      })()

      const fileTree = value.fileTree
      const migratedFileTree = (() => {
        if (!isRecord(fileTree)) return fileTree
        if (fileTree.tab === "changes" || fileTree.tab === "all") return fileTree

        const width = typeof fileTree.width === "number" ? fileTree.width : DEFAULT_FILE_TREE_WIDTH
        return {
          ...fileTree,
          opened: true,
          width: width === 260 ? DEFAULT_FILE_TREE_WIDTH : width,
          tab: "changes",
        }
      })()

      const sessionTabs = migrateLegacySessionStateKeys(value.sessionTabs)
      const sessionView = migrateLegacySessionStateKeys(value.sessionView)
      const migratedSessionTabs = (() => {
        if (!isRecord(sessionTabs)) return sessionTabs

        let changed = false
        const next = Object.fromEntries(
          Object.entries(sessionTabs).map(([key, tabs]) => {
            if (!isRecord(tabs) || !Array.isArray(tabs.all)) return [key, tabs]

            const current = {
              all: tabs.all.filter((tab): tab is string => typeof tab === "string"),
              active: typeof tabs.active === "string" ? tabs.active : undefined,
            }
            const normalized = normalizeStoredSessionTabs(key, current)
            if (current.all.length !== tabs.all.length) changed = true
            if (!same(current.all, normalized.all) || current.active !== normalized.active) changed = true
            if (tabs.active !== undefined && typeof tabs.active !== "string") changed = true
            return [key, normalized]
          }),
        )

        if (!changed) return sessionTabs
        return next
      })()

      const sessionContextRaw = (value as Record<string, unknown>).sessionContext
      const usageRaw = (value as Record<string, unknown>).usage
      const limitsRaw = (value as Record<string, unknown>).limits
      const migratedSessionContext = (() => {
        if (!isRecord(sessionContextRaw)) return sessionContextRaw
        // The Usage tab was removed from the context panel (it's now the
        // standalone /usage page) — any store still pointing at it falls
        // back to Context rather than rendering an empty tab body.
        const existingTab = (sessionContextRaw as Record<string, unknown>).tab
        if (typeof existingTab === "string") {
          if (existingTab === "usage") return { ...sessionContextRaw, tab: "context" as SessionContextTab }
          return sessionContextRaw
        }
        const hasSession = !!((sessionContextRaw as Record<string, unknown>).panelOpened as boolean)
        const hasUsage = !!(isRecord(usageRaw) ? (usageRaw as Record<string, unknown>).panelOpened : false)
        const hasLimits = !!(isRecord(limitsRaw) ? (limitsRaw as Record<string, unknown>).panelOpened : false)
        let tab: SessionContextTab = DEFAULT_SESSION_CONTEXT_TAB
        if (hasSession) tab = "context"
        else if (hasUsage) tab = "context"
        else if (hasLimits) tab = "limits"
        const mergedOpened = !!(hasSession || hasUsage || hasLimits)
        return {
          ...sessionContextRaw,
          panelOpened: mergedOpened ? true : ((sessionContextRaw as Record<string, unknown>).panelOpened as boolean) ?? DEFAULT_SESSION_CONTEXT_PANEL_OPENED,
          tab,
        }
      })()

      const hasUsageKey = "usage" in value
      const migratedWithoutUsage = hasUsageKey && (migratedSessionContext !== sessionContextRaw || (isRecord(sessionContextRaw) && typeof (sessionContextRaw as Record<string, unknown>).tab === "string"))

      if (
        migratedSidebar === sidebar &&
        migratedFileTree === fileTree &&
        migratedSessionTabs === value.sessionTabs &&
        sessionView === value.sessionView &&
        migratedSessionContext === sessionContextRaw &&
        !migratedWithoutUsage
      ) {
        return value
      }

      const nextValue: Record<string, unknown> = {
        ...value,
        sidebar: migratedSidebar,
        fileTree: migratedFileTree,
        sessionTabs: migratedSessionTabs,
        sessionView,
        sessionContext: migratedSessionContext,
      }
      if (migratedWithoutUsage) {
        delete (nextValue as Record<string, unknown>).usage
      }
      return nextValue
    }

    const target = Persist.serverGlobal(serverSdk().scope, "layout", ["layout.v8", "layout.v7"])
    const [store, setStore, _, ready] = persisted(
      { ...target, migrate },
      createStore({
        sidebar: {
          opened: false,
          width: DEFAULT_SIDEBAR_WIDTH,
          workspaces: {} as Record<string, boolean>,
          workspacesDefault: false,
        },
        terminal: {
          height: DEFAULT_TERMINAL_HEIGHT,
          opened: false,
        },
        browser: {
          panelOpened: DEFAULT_BROWSER_PANEL_OPENED,
        },
        projectExplorer: {
          panelOpened: DEFAULT_PROJECT_EXPLORER_PANEL_OPENED,
        },
        sessionContext: {
          panelOpened: DEFAULT_SESSION_CONTEXT_PANEL_OPENED,
          tab: DEFAULT_SESSION_CONTEXT_TAB as SessionContextTab,
        },
        models: {
          panelOpened: DEFAULT_MODELS_PANEL_OPENED,
        },
        limits: {
          panelOpened: DEFAULT_LIMITS_PANEL_OPENED,
        },
        chats: {
          panelOpened: DEFAULT_CHATS_PANEL_OPENED,
        },
        fileTree: {
          opened: false,
          width: DEFAULT_FILE_TREE_WIDTH,
          tab: "changes" as "changes" | "all",
        },
        session: {
          width: DEFAULT_SESSION_WIDTH,
        },
        mobileSidebar: {
          opened: false,
        },
        sessionTabs: {} as Record<string, SessionTabs>,
        sessionView: {} as Record<string, SessionView>,
        handoff: {
          tabs: undefined as TabHandoff | undefined,
        },
        home: {
          selection: { server: server.key } as HomeProjectSelection,
          archivedExpanded: false,
        },
      }),
    )
    const [ephemeral, setEphemeral] = createStore({
      sessionTabPreview: {} as Record<string, string | undefined>,
    })

    const MAX_SESSION_KEYS = 50
    const PENDING_MESSAGE_TTL_MS = 2 * 60 * 1000
    const usage = {
      active: undefined as string | undefined,
      pruned: false,
      used: new Map<string, number>(),
    }

    const SESSION_STATE_KEYS = [
      { key: "prompt", legacy: "prompt", version: "v2" },
      { key: "terminal", legacy: "terminal", version: "v1" },
      { key: "file-view", legacy: "file", version: "v1" },
    ] as const

    const dropSessionState = (keys: string[]) => {
      for (const key of keys) {
        const scope = SessionStateKey.scope(key)
        const parts = SessionStateKey.route(key).split("/")
        const dir = parts[0]
        const session = parts[1]
        if (!dir) continue

        for (const entry of SESSION_STATE_KEYS) {
          const target = session
            ? Persist.serverSession(scope, dir, session, entry.key)
            : Persist.serverWorkspace(scope, dir, entry.key)
          void removePersisted(target, platform)

          if (scope !== ServerScope.local) continue
          const legacyKey = `${dir}/${entry.legacy}${session ? "/" + session : ""}.${entry.version}`
          void removePersisted({ key: legacyKey }, platform)
        }
      }
    }

    function prune(keep?: string) {
      const drop = pruneSessionKeys({
        keep,
        max: MAX_SESSION_KEYS,
        used: usage.used,
        view: Object.keys(store.sessionView),
        tabs: Object.keys(store.sessionTabs),
      })
      if (drop.length === 0) return

      setStore(
        produce((draft) => {
          for (const key of drop) {
            delete draft.sessionView[key]
            delete draft.sessionTabs[key]
          }
        }),
      )

      scroll.drop(drop)
      dropSessionState(drop)
      setEphemeral(
        "sessionTabPreview",
        produce((draft) => {
          for (const key of drop) delete draft[key]
        }),
      )

      for (const key of drop) {
        usage.used.delete(key)
      }
    }

    function touch(sessionKey: string) {
      usage.active = sessionKey
      usage.used.set(sessionKey, Date.now())

      if (!ready()) return
      if (usage.pruned) return

      usage.pruned = true
      prune(sessionKey)
    }

    const scroll = createScrollPersistence({
      debounceMs: 250,
      getSnapshot: (sessionKey) => store.sessionView[sessionKey]?.scroll,
      onFlush: (sessionKey, next) => {
        const current = store.sessionView[sessionKey]
        const keep = usage.active ?? sessionKey
        if (!current) {
          setStore("sessionView", sessionKey, { scroll: next })
          prune(keep)
          return
        }

        setStore("sessionView", sessionKey, "scroll", (prev) => ({ ...prev, ...next }))
        prune(keep)
      },
    })

    const ensureKey = (key: string) => ensureSessionKey(key, touch, (sessionKey) => scroll.seed(sessionKey))

    createEffect(() => {
      if (!ready()) return
      if (usage.pruned) return
      const active = usage.active
      if (!active) return
      usage.pruned = true
      prune(active)
    })

    onMount(() => {
      const flush = () => batch(() => scroll.flushAll())
      const handleVisibility = () => {
        if (document.visibilityState !== "hidden") return
        flush()
      }

      makeEventListener(window, "pagehide", flush)
      makeEventListener(document, "visibilitychange", handleVisibility)

      onCleanup(() => {
        scroll.dispose()
      })
    })

    const [colors, setColors] = createStore<Record<string, AvatarColorKey>>({})
    const colorRequested = new Map<string, AvatarColorKey>()

    function pickAvailableColor(used: Set<string>): AvatarColorKey {
      const available = AVATAR_COLOR_KEYS.filter((c) => !used.has(c))
      if (available.length === 0) return AVATAR_COLOR_KEYS[Math.floor(Math.random() * AVATAR_COLOR_KEYS.length)]
      return available[Math.floor(Math.random() * available.length)]
    }

    const projectMeta = createMemo(() => {
      const byId = new Map<string, ProjectInfo>()
      const byWorktree = new Map<string, ProjectInfo>()
      for (const project of serverSync().data.project) {
        byId.set(project.id, project)
        byWorktree.set(pathKey(project.worktree), project)
      }
      return { byId, byWorktree }
    })

    function enrich(project: { worktree: string; expanded: boolean }) {
      const [childStore] = serverSync().child(project.worktree, { bootstrap: false })
      const projectID = childStore.project
      const metadata = projectID
        ? projectMeta().byId.get(projectID)
        : projectMeta().byWorktree.get(pathKey(project.worktree))

      // Preserve local icon override from per-workspace localStorage cache (childStore.icon).
      // Without this, different subdirectories of the same git repo would share the same
      // icon from the database instead of using their individual overrides.
      const base = { ...metadata, ...project }
      if (childStore.icon) {
        return { ...base, icon: { ...base.icon, override: childStore.icon } }
      }
      return base
    }

    const roots = createMemo(() => {
      const map = new Map<string, string>()
      for (const project of serverSync().data.project) {
        const sandboxes = project.sandboxes ?? []
        for (const sandbox of sandboxes) {
          map.set(sandbox, project.worktree)
        }
      }
      return map
    })

    const rootFor = (directory: string) => {
      const map = roots()
      if (map.size === 0) return directory

      const visited = new Set<string>()
      const chain = [directory]

      while (chain.length) {
        const current = chain[chain.length - 1]
        if (!current) return directory

        const next = map.get(current)
        if (!next) return current

        if (visited.has(next)) return directory
        visited.add(next)
        chain.push(next)
      }

      return directory
    }

    createEffect(() => {
      const projects = server.projects.list()
      const seen = new Set(projects.map((project) => project.worktree))

      batch(() => {
        for (const project of projects) {
          const root = rootFor(project.worktree)
          if (root === project.worktree) continue

          server.projects.remove(project.worktree)

          if (!seen.has(root)) {
            server.projects.open(root)
            seen.add(root)
          }

          if (project.expanded) server.projects.expand(root)
        }
      })
    })

    const enriched = createMemo(() => server.projects.list().map(enrich))
    const list = createMemo(() => {
      const projects = enriched()
      return projects.map((project) => {
        const color = project.icon?.color ?? colors[project.worktree]
        if (!color) return project
        const icon = project.icon ? { ...project.icon, color } : { color }
        return { ...project, icon }
      })
    })

    // A project already added to OpenFork is already an explicit local-folder
    // choice by the user. Keep OXP's project-managed roots converged with the
    // same persisted catalog instead of asking for a second approval in
    // Settings. Only local server projects are meaningful to this desktop's
    // filesystem; remote/WSL/SSH projects remain owned by their remote runtime.
    let oxpProjectRootSignature: string | undefined
    createEffect(() => {
      const oxp = platform.oxp
      if (!isOxpPlatform(oxp) || !server.ready()) return

      const byPath = new Map<string, string>()
      for (const connection of server.list) {
        // OXP executes in the desktop sidecar's filesystem namespace. A generic
        // localhost/WSL/SSH/remote server is not proof that its path spelling is
        // meaningful to that host. Only the canonical local scope may grant
        // project-derived OXP authority.
        if (server.scope(ServerConnection.key(connection)) !== ServerScope.local) continue
        const projects = server.projects.forServer(ServerConnection.key(connection)).list()
        for (const project of projects) byPath.set(pathKey(project.worktree), project.worktree)
      }
      const roots = [...byPath.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, worktree]) => worktree)
      const signature = roots.map(pathKey).join("\u0000")
      if (signature === oxpProjectRootSignature) return
      oxpProjectRootSignature = signature
      void oxp.syncProjectRoots(roots).catch(() => {
        // Retry on the next catalog/runtime transition. The desktop controller
        // also retains the latest desired set across sidecar replacement.
        if (oxpProjectRootSignature === signature) oxpProjectRootSignature = undefined
      })
    })

    createEffect(() => {
      const projects = enriched()
      if (projects.length === 0) return
      if (!serverSync().ready) return

      for (const project of projects) {
        if (!project.id) continue
        if (project.id === "global") continue
        serverSync().project.icon(project.worktree, project.icon?.override)
      }
    })

    createEffect(() => {
      const projects = enriched()
      if (projects.length === 0) return

      for (const project of projects) {
        if (project.icon?.color) colorRequested.delete(project.worktree)
      }

      const used = new Set<string>()
      for (const project of projects) {
        const color = project.icon?.color ?? colors[project.worktree]
        if (color) used.add(color)
      }

      for (const project of projects) {
        if (project.icon?.color || project.icon?.override || project.icon?.url) continue
        const worktree = project.worktree
        const existing = colors[worktree]
        const color = existing ?? pickAvailableColor(used)
        if (!existing) {
          used.add(color)
          setColors(worktree, color)
        }
        if (!project.id) continue

        const requested = colorRequested.get(worktree)
        if (requested === color) continue
        colorRequested.set(worktree, color)

        if (project.id === "global") {
          serverSync().project.meta(worktree, { icon: { color } })
          continue
        }

        const projectID = project.id
        void (async () => {
          const sdk = serverSdk()
          if ((await sdk.protocol) !== "v1") return
          return sdk.client.project
            .update({ projectID, directory: worktree, icon: { color } })
            .then((response) => response.data)
            .then((result) => {
              if (!result) return
              serverSync().set("project", (items) =>
                items.map((item) => (item.id === result.id ? normalizeProjectInfo(result) : item)),
              )
            })
        })().catch(() => {
          if (colorRequested.get(worktree) === color) colorRequested.delete(worktree)
        })
      }
    })

    const startupChatDesktop = createMediaQuery(CHAT_SIDEBAR_DESKTOP_QUERY)
    const startupChatSurfaceVisible = () =>
      startupChatVisible({ panelOpened: store.chats.panelOpened, desktop: startupChatDesktop() })

    let sessionHydrationCancelled = false
    /** Per-generation ownership of scheduled background-window resources. */
    const startupRunCancels = new Map<number, () => void>()

    const chatLoadGuard = createStartupChatLoadGuard({
      isVisible: () => !sessionHydrationCancelled && startupChatSurfaceVisible(),
      currentTarget: () => {
        const canonical = findChatProject(serverSync().data.project)
        return canonical?.worktree ? { worktree: canonical.worktree, projectID: canonical.id } : undefined
      },
      scheduler: {
        timeout: (cb, ms) => window.setTimeout(cb, ms),
        cancelTimeout: (handle) => window.clearTimeout(handle),
      },
      load: ({ worktree, projectID, attempt }) => {
        const startedAt = performance.now()
        startupMark("sidebar.chat-foreground-load-start", { worktree })
        return serverSync()
          .project.loadSessions(worktree, { priority: "critical", projectID })
          .then((value) => {
            startupSpan("sidebar.chat-foreground-load-complete", startedAt, { attempt })
            return value
          })
          .catch((error) => {
            startupMark("sidebar.foreground-load-failed")
            throw error
          })
      },
    })

    createEffect(() => {
      if (!ready() || !startupChatSurfaceVisible()) return
      const canonical = findChatProject(serverSync().data.project)
      if (!canonical?.worktree) return
      chatLoadGuard.start({ worktree: canonical.worktree, projectID: canonical.id })
    })

    const startupProjectID = (worktree: string) => {
      const key = pathKey(worktree)
      return serverSync().data.project.find((project) => pathKey(project.worktree) === key)?.id
    }

    const waitForStartupBackgroundWindow = (token: number, isCurrent: () => boolean) => {
      const window = createStartupBackgroundWindow({
        isVisible: startupChatSurfaceVisible,
        isCurrent,
        scheduler: browserStartupResourceScheduler,
      })
      // The owner records this generation's cancel so release() settles ONLY
      // its own handles; no shared mutable handle can be overwritten.
      startupRunCancels.set(token, window.cancel)
      return window.wait().finally(() => {
        if (startupRunCancels.get(token) === window.cancel) startupRunCancels.delete(token)
      })
    }

    // Persisted project state is asynchronous and the chat sidebar is its only
    // startup consumer. Hydrate the foreground list and the speculative
    // background lists only while that surface is actually mounted: the
    // persisted panel intent AND the desktop breakpoint match layout-new.tsx
    // `chatVisible`. A narrow resize or collapse invalidates the generation via
    // `release()` without touching persisted panel state; widening/opening calls
    // `request()` again. `loadSessions` remains the authoritative in-flight /
    // materialization dedupe, so warm projects are synchronous no-ops while an
    // evicted child store is refetched on the next open.
    const startupHydration = createStartupSessionHydrationController({
      isVisible: () => !sessionHydrationCancelled && startupChatSurfaceVisible(),
      isReady: () => ready() && !sessionHydrationCancelled,
      onRelease: (token) => {
        // Settle only the released generation's owned resources. A stale
        // generation can never cancel a newer one's handles.
        const cancel = startupRunCancels.get(token)
        if (cancel) {
          startupRunCancels.delete(token)
          cancel()
        }
      },
      run: ({ isCurrent, isVisible, token }) =>
        (server.ready.promise ?? Promise.resolve()).then(async () => {
          if (!isCurrent()) return
          startupMark("sidebar.persisted-projects-ready", { projects: server.projects.list().length })

          // Read persisted projects only after the provider's actual ready
          // contract. The old timing heuristic could observe the empty initial
          // store and permanently miss startup hydration.
          const plan = planStartupSessionHydration(server.projects.list(), server.projects.last())
          if (!plan.foreground || !isCurrent()) return
          startupMark("sidebar.foreground-load-start")
          const foregroundStartedAt = performance.now()
          await hydrateStartupSessionLists({
            foreground: plan.foreground,
            background: plan.background,
            isVisible,
            isCurrent,
            projectID: (project) => startupProjectID(project.worktree),
            headStartMs: FOREGROUND_SESSION_LOAD_HEAD_START_MS,
            concurrency: PROJECT_SESSION_LOAD_CONCURRENCY,
            load: (project, options) => {
              const startedAt = options.priority === "critical" ? foregroundStartedAt : performance.now()
              return serverSync()
                .project.loadSessions(project.worktree, options)
                .then((value) => {
                  if (options.priority === "critical") {
                    startupSpan("sidebar.foreground-load-complete", startedAt)
                  } else {
                    startupSpan("sidebar.background-load-complete", startedAt, { worktree: project.worktree })
                  }
                  return value
                })
                .catch((error) => {
                  if (options.priority === "critical") startupMark("sidebar.foreground-load-failed")
                  throw error
                })
            },
            beforeBackground: async () => {
              if (isVisible()) await loadChatSidebarPane().catch(() => undefined)
              // A resize/project change during the module await invalidates this
              // generation; never schedule background work for a hidden surface.
              if (!isCurrent()) return
              await waitForStartupBackgroundWindow(token, isCurrent)
            },
            onAbandon: (project, phase) => {
              startupMark("sidebar.hydration-abandoned", {
                worktree: project.worktree,
                phase,
                reason: "sidebar-hidden",
              })
            },
          }).catch(() => undefined)
        }),
    })

    createEffect(() => {
      if (!ready()) return
      if (!startupChatSurfaceVisible()) {
        // Narrow/collapsed is an explicit abandon point: invalidate the current
        // hydrator and canonical retry generation, settle ONLY this generation's
        // handles. Never call chats.close() or write persisted panel state.
        chatLoadGuard.invalidate()
        startupHydration.release()
        return
      }
      startupHydration.request()
    })

    onMount(() => {
      const layoutReady = ready.promise ?? Promise.resolve()
      void layoutReady.then(() => {
        // The provider may be disposed while the async ready promise settles.
        if (sessionHydrationCancelled) return
        startupMark("sidebar.layout-persist-ready", { open: store.chats.panelOpened })
        if (!startupChatSurfaceVisible()) return
        startupMark("sidebar.module-preload-start")
        void loadChatSidebarPane().then(() => {
          if (!sessionHydrationCancelled) startupMark("sidebar.module-preload-complete")
        })
      })
    })

    onCleanup(() => {
      sessionHydrationCancelled = true
      startupHydration.release()
      chatLoadGuard.dispose()
      for (const cancel of startupRunCancels.values()) cancel()
      startupRunCancels.clear()
    })

    // Cross-tree resize coordination: the hosted browser panel lives outside
    // session.tsx's own component tree (it's app-shell scoped so it survives
    // route changes), but resizing it should still share its delta evenly
    // across every pane in session.tsx's inner row (session pane + open right
    // panels), not just whichever one happens to be flex's sole absorber.
    // session.tsx registers its current row group here while mounted; when no
    // session route is mounted this is `undefined` and the browser panel
    // falls back to resizing only itself.
    const [sessionRowGroup, setSessionRowGroup] = createSignal<(() => ResizeHandlePairSide[]) | undefined>(undefined)

    return {
      route,
      ready,
      sessionRow: {
        group: sessionRowGroup,
        setGroup: setSessionRowGroup,
      },
      home: {
        selection: createMemo(() => store.home.selection),
        setSelection(selection: HomeProjectSelection) {
          setStore("home", "selection", reconcile(selection))
        },
        archivedExpanded: createMemo(() => store.home.archivedExpanded ?? false),
        setArchivedExpanded(expanded: boolean) {
          setStore("home", "archivedExpanded", expanded)
        },
      },
      handoff: {
        tabs: createMemo(() => store.handoff?.tabs),
        setTabs(dir: string, id: string) {
          setStore("handoff", "tabs", { scope: serverSdk().scope, dir, id, at: Date.now() })
        },
        clearTabs() {
          if (!store.handoff?.tabs) return
          setStore("handoff", "tabs", undefined)
        },
      },
      projects: {
        list,
        recentlyClosed: createMemo(() => {
          const known = projectMeta().byWorktree
          return server.projects
            .recentlyClosed()
            .filter((worktree) => known.has(pathKey(worktree)))
            .slice(0, RECENTLY_CLOSED_DISPLAY_LIMIT)
            .map((worktree) => enrich({ worktree, expanded: false }))
        }),
        open(directory: string) {
          const root = rootFor(directory)
          if (server.projects.list().find((x) => x.worktree === root)) return
          void serverSync().project.loadSessions(root)
          server.projects.open(root)
        },
        close(directory: string) {
          server.projects.close(directory)
        },
        expand(directory: string) {
          server.projects.expand(directory)
        },
        collapse(directory: string) {
          server.projects.collapse(directory)
        },
        move(directory: string, toIndex: number) {
          server.projects.move(directory, toIndex)
        },
      },
      sidebar: {
        opened: createMemo(() => store.sidebar.opened),
        open() {
          setStore("sidebar", "opened", true)
        },
        close() {
          setStore("sidebar", "opened", false)
        },
        toggle() {
          setStore("sidebar", "opened", (x) => !x)
        },
        width: createMemo(() => store.sidebar.width),
        resize(width: number) {
          setStore("sidebar", "width", width)
        },
        workspaces(directory: string) {
          return () => store.sidebar.workspaces[directory] ?? store.sidebar.workspacesDefault ?? false
        },
        setWorkspaces(directory: string, value: boolean) {
          setStore("sidebar", "workspaces", directory, value)
        },
        toggleWorkspaces(directory: string) {
          const current = store.sidebar.workspaces[directory] ?? store.sidebar.workspacesDefault ?? false
          setStore("sidebar", "workspaces", directory, !current)
        },
      },
      terminal: {
        height: createMemo(() => store.terminal.height),
        resize(height: number) {
          setStore("terminal", "height", height)
        },
      },
      fileTree: {
        opened: createMemo(() => store.fileTree?.opened ?? true),
        width: createMemo(() => store.fileTree?.width ?? DEFAULT_FILE_TREE_WIDTH),
        tab: createMemo(() => store.fileTree?.tab ?? "changes"),
        setTab(tab: "changes" | "all") {
          if (!store.fileTree) {
            setStore("fileTree", { opened: true, width: DEFAULT_FILE_TREE_WIDTH, tab })
            return
          }
          setStore("fileTree", "tab", tab)
        },
        open() {
          if (!store.fileTree) {
            setStore("fileTree", { opened: true, width: DEFAULT_FILE_TREE_WIDTH, tab: "changes" })
            return
          }
          setStore("fileTree", "opened", true)
        },
        close() {
          if (!store.fileTree) {
            setStore("fileTree", { opened: false, width: DEFAULT_FILE_TREE_WIDTH, tab: "changes" })
            return
          }
          setStore("fileTree", "opened", false)
        },
        toggle() {
          if (!store.fileTree) {
            setStore("fileTree", { opened: true, width: DEFAULT_FILE_TREE_WIDTH, tab: "changes" })
            return
          }
          setStore("fileTree", "opened", (x) => !x)
        },
        resize(width: number) {
          if (!store.fileTree) {
            setStore("fileTree", { opened: true, width, tab: "changes" })
            return
          }
          setStore("fileTree", "width", width)
        },
      },
      browser: {
        opened: createMemo(() => store.browser?.panelOpened ?? DEFAULT_BROWSER_PANEL_OPENED),
        open() {
          if (!store.browser) {
            setStore("browser", { panelOpened: true })
            return
          }
          setStore("browser", "panelOpened", true)
        },
        close() {
          if (!store.browser) {
            setStore("browser", { panelOpened: false })
            return
          }
          setStore("browser", "panelOpened", false)
        },
        toggle() {
          const current = store.browser?.panelOpened ?? DEFAULT_BROWSER_PANEL_OPENED
          if (!store.browser) {
            setStore("browser", { panelOpened: !current })
            return
          }
          setStore("browser", "panelOpened", !current)
        },
      },
      projectExplorer: {
        opened: createMemo(() => store.projectExplorer?.panelOpened ?? DEFAULT_PROJECT_EXPLORER_PANEL_OPENED),
        open() {
          if (!store.projectExplorer) {
            setStore("projectExplorer", { panelOpened: true })
            return
          }
          setStore("projectExplorer", "panelOpened", true)
        },
        close() {
          if (!store.projectExplorer) {
            setStore("projectExplorer", { panelOpened: false })
            return
          }
          setStore("projectExplorer", "panelOpened", false)
        },
        toggle() {
          const current = store.projectExplorer?.panelOpened ?? DEFAULT_PROJECT_EXPLORER_PANEL_OPENED
          if (!store.projectExplorer) {
            setStore("projectExplorer", { panelOpened: !current })
            return
          }
          setStore("projectExplorer", "panelOpened", !current)
        },
      },
      sessionContext: {
        opened: createMemo(() => store.sessionContext?.panelOpened ?? DEFAULT_SESSION_CONTEXT_PANEL_OPENED),
        tab: createMemo(() => (store.sessionContext as { tab?: SessionContextTab })?.tab ?? DEFAULT_SESSION_CONTEXT_TAB),
        setTab(tab: SessionContextTab) {
          if (!store.sessionContext) {
            setStore("sessionContext", { panelOpened: DEFAULT_SESSION_CONTEXT_PANEL_OPENED, tab })
            return
          }
          setStore("sessionContext", "tab", tab)
        },
        open() {
          if (!store.sessionContext) {
            setStore("sessionContext", { panelOpened: true, tab: DEFAULT_SESSION_CONTEXT_TAB })
            return
          }
          setStore("sessionContext", "panelOpened", true)
        },
        close() {
          if (!store.sessionContext) {
            setStore("sessionContext", { panelOpened: false, tab: DEFAULT_SESSION_CONTEXT_TAB })
            return
          }
          setStore("sessionContext", "panelOpened", false)
        },
        toggle() {
          const current = store.sessionContext?.panelOpened ?? DEFAULT_SESSION_CONTEXT_PANEL_OPENED
          if (!store.sessionContext) {
            setStore("sessionContext", { panelOpened: !current, tab: DEFAULT_SESSION_CONTEXT_TAB })
            return
          }
          setStore("sessionContext", "panelOpened", !current)
        },
        selectTab(tab: SessionContextTab) {
          const isOpen = store.sessionContext?.panelOpened ?? DEFAULT_SESSION_CONTEXT_PANEL_OPENED
          const currentTab = (store.sessionContext as { tab?: SessionContextTab })?.tab ?? DEFAULT_SESSION_CONTEXT_TAB
          if (isOpen && currentTab === tab) {
            if (!store.sessionContext) {
              setStore("sessionContext", { panelOpened: false, tab })
              return
            }
            setStore("sessionContext", "panelOpened", false)
            return
          }
          if (!store.sessionContext) {
            setStore("sessionContext", { panelOpened: true, tab })
            return
          }
          setStore("sessionContext", "tab", tab)
          setStore("sessionContext", "panelOpened", true)
        },
      },
      models: {
        opened: createMemo(() => store.models?.panelOpened ?? DEFAULT_MODELS_PANEL_OPENED),
        open() {
          if (!store.models) {
            setStore("models", { panelOpened: true })
            return
          }
          setStore("models", "panelOpened", true)
        },
        close() {
          if (!store.models) {
            setStore("models", { panelOpened: false })
            return
          }
          setStore("models", "panelOpened", false)
        },
        toggle() {
          const current = store.models?.panelOpened ?? DEFAULT_MODELS_PANEL_OPENED
          if (!store.models) {
            setStore("models", { panelOpened: !current })
            return
          }
          setStore("models", "panelOpened", !current)
        },
      },
        limits: {
          opened: createMemo(() => store.limits?.panelOpened ?? DEFAULT_LIMITS_PANEL_OPENED),
          open() {
            if (!store.limits) {
              setStore("limits", { panelOpened: true })
              return
            }
            setStore("limits", "panelOpened", true)
          },
          close() {
            if (!store.limits) {
              setStore("limits", { panelOpened: false })
              return
            }
            setStore("limits", "panelOpened", false)
          },
          toggle() {
            const current = store.limits?.panelOpened ?? DEFAULT_LIMITS_PANEL_OPENED
            if (!store.limits) {
              setStore("limits", { panelOpened: !current })
              return
            }
            setStore("limits", "panelOpened", !current)
          },
        },
        chats: {
          opened: createMemo(() => store.chats?.panelOpened ?? DEFAULT_CHATS_PANEL_OPENED),
          open() {
            if (!store.chats) {
              setStore("chats", { panelOpened: true })
              return
            }
            setStore("chats", "panelOpened", true)
          },
          close() {
            if (!store.chats) {
              setStore("chats", { panelOpened: false })
              return
            }
            setStore("chats", "panelOpened", false)
          },
          toggle() {
            const current = store.chats?.panelOpened ?? DEFAULT_CHATS_PANEL_OPENED
            if (!store.chats) {
              setStore("chats", { panelOpened: !current })
              return
            }
            setStore("chats", "panelOpened", !current)
          },
        },
      session: {
        width: createMemo(() => store.session?.width ?? DEFAULT_SESSION_WIDTH),
        resize(width: number) {
          if (!store.session) {
            setStore("session", { width })
            return
          }
          setStore("session", "width", width)
        },
      },
      mobileSidebar: {
        opened: createMemo(() => store.mobileSidebar?.opened ?? false),
        show() {
          setStore("mobileSidebar", "opened", true)
        },
        hide() {
          setStore("mobileSidebar", "opened", false)
        },
        toggle() {
          setStore("mobileSidebar", "opened", (x) => !x)
        },
      },
      pendingMessage: {
        set(sessionKey: string, messageID: string) {
          const at = Date.now()
          touch(sessionKey)
          const current = store.sessionView[sessionKey]
          if (!current) {
            setStore("sessionView", sessionKey, {
              scroll: {},
              pendingMessage: messageID,
              pendingMessageAt: at,
            })
            prune(usage.active ?? sessionKey)
            return
          }

          setStore(
            "sessionView",
            sessionKey,
            produce((draft) => {
              draft.pendingMessage = messageID
              draft.pendingMessageAt = at
            }),
          )
        },
        consume(sessionKey: string) {
          const current = store.sessionView[sessionKey]
          const message = current?.pendingMessage
          const at = current?.pendingMessageAt
          if (!message || !at) return

          setStore(
            "sessionView",
            sessionKey,
            produce((draft) => {
              delete draft.pendingMessage
              delete draft.pendingMessageAt
            }),
          )

          if (Date.now() - at > PENDING_MESSAGE_TTL_MS) return
          return message
        },
      },
      view(sessionKey: string | Accessor<string>) {
        const key = createSessionKeyReader(sessionKey, ensureKey)
        const s = createMemo(() => store.sessionView[key()] ?? { scroll: {} })
        const terminalOpened = createMemo(() => store.terminal?.opened ?? false)
        const browserPanelOpened = createMemo(() => store.browser?.panelOpened ?? DEFAULT_BROWSER_PANEL_OPENED)

        function setTerminalOpened(next: boolean) {
          const current = store.terminal
          if (!current) {
            setStore("terminal", { height: DEFAULT_TERMINAL_HEIGHT, opened: next })
            return
          }

          const value = current.opened ?? false
          if (value === next) return
          setStore("terminal", "opened", next)
        }

        return {
          scroll(tab: string) {
            return scroll.scroll(key(), tab)
          },
          setScroll(tab: string, pos: SessionScroll) {
            scroll.setScroll(key(), tab, pos)
          },
          todoCollapsed: {
            get: () => s().todoCollapsed ?? false,
            set(collapsed: boolean) {
              const session = key()
              const current = store.sessionView[session]
              if (!current) {
                setStore("sessionView", session, { scroll: {}, todoCollapsed: collapsed })
              } else {
                setStore("sessionView", session, "todoCollapsed", collapsed)
              }
            },
          },
          terminal: {
            opened: terminalOpened,
            open() {
              setTerminalOpened(true)
            },
            close() {
              setTerminalOpened(false)
            },
            toggle() {
              setTerminalOpened(!terminalOpened())
            },
          },
          browserPanel: {
            opened: browserPanelOpened,
            open() {
              if (!store.browser) {
                setStore("browser", { panelOpened: true })
                return
              }
              setStore("browser", "panelOpened", true)
            },
            close() {
              if (!store.browser) {
                setStore("browser", { panelOpened: false })
                return
              }
              setStore("browser", "panelOpened", false)
            },
            toggle() {
              const current = store.browser?.panelOpened ?? DEFAULT_BROWSER_PANEL_OPENED
              if (!store.browser) {
                setStore("browser", { panelOpened: !current })
                return
              }
              setStore("browser", "panelOpened", !current)
            },
          },
        }
      },
      tabs(sessionKey: string | Accessor<string>) {
        const key = createSessionKeyReader(sessionKey, ensureKey)
        const path = createMemo(() => sessionPath(key()))
        const tabs = createMemo(() => store.sessionTabs[key()] ?? { all: [] })
        const normalize = (tab: string) => normalizeSessionTab(path(), tab)
        const normalizeAll = (all: string[]) => normalizeSessionTabList(path(), all)
        const apply = (session: string, next: ReturnType<typeof openSessionTab>) => {
          batch(() => {
            setStore("sessionTabs", session, next.tabs)
            setEphemeral("sessionTabPreview", session, next.preview)
          })
        }
        return {
          tabs,
          active: createMemo(() => tabs().active),
          all: createMemo(() => tabs().all),
          preview: createMemo(() => ephemeral.sessionTabPreview[key()]),
          setActive(tab: string | undefined) {
            const session = key()
            const next = tab ? normalize(tab) : tab
            if (!store.sessionTabs[session]) {
              setStore("sessionTabs", session, { all: [], active: next })
            } else {
              setStore("sessionTabs", session, "active", next)
            }
          },
          setAll(all: string[]) {
            const session = key()
            const next = normalizeAll(all)
            batch(() => {
              if (!store.sessionTabs[session]) {
                setStore("sessionTabs", session, { all: next, active: undefined })
              } else {
                setStore("sessionTabs", session, "all", next)
              }
              const preview = ephemeral.sessionTabPreview[session]
              if (preview && !next.includes(preview)) setEphemeral("sessionTabPreview", session, undefined)
            })
          },
          async open(tab: string) {
            const session = key()
            apply(
              session,
              openSessionTab(
                { tabs: store.sessionTabs[session] ?? { all: [] }, preview: ephemeral.sessionTabPreview[session] },
                normalize(tab),
              ),
            )
          },
          previewTab(tab: string) {
            const session = key()
            apply(
              session,
              previewSessionTab(
                { tabs: store.sessionTabs[session] ?? { all: [] }, preview: ephemeral.sessionTabPreview[session] },
                normalize(tab),
              ),
            )
          },
          close(tab: string) {
            const session = key()
            const current = store.sessionTabs[session]
            if (!current) return
            apply(
              session,
              closeSessionTab({ tabs: current, preview: ephemeral.sessionTabPreview[session] }, normalize(tab)),
            )
          },
          move(tab: string, to: number) {
            const session = key()
            const current = store.sessionTabs[session]
            if (!current) return
            const index = current.all.findIndex((f) => f === tab)
            if (index === -1) return
            setStore(
              "sessionTabs",
              session,
              "all",
              produce((opened) => {
                opened.splice(to, 0, opened.splice(index, 1)[0])
              }),
            )
          },
        }
      },
    }
  },
})
