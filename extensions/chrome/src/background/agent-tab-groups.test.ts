import { describe, expect, test } from "bun:test"
import { AgentTabGroups, mayActivateAgentTab, shortGroupTitle, FOREGROUND_OPT_IN_KEY } from "./agent-tab-groups"

function fixture() {
  const session = new Map<string, unknown>()
  const local = new Map<string, unknown>()
  const groups = new Map<number, { id: number; windowId: number; title: string }>()
  const calls: Array<{ tabId: number; groupId?: number }> = []
  let nextGroupId = 90
  const tabs = new Map<number, number>([[1, 7], [2, 7], [3, 7], [4, 8], [5, 7]])
  const api = {
    storage: {
      session: {
        get: async (key: string) => session.has(key) ? { [key]: session.get(key) } : {},
        set: async (entries: Record<string, unknown>) => { for (const [k, v] of Object.entries(entries)) session.set(k, v) },
      },
      local: {
        get: async (key: string) => local.has(key) ? { [key]: local.get(key) } : {},
        set: async (entries: Record<string, unknown>) => { for (const [k, v] of Object.entries(entries)) local.set(k, v) },
      },
    },
    tabs: {
      group: async ({ tabIds, groupId }: { tabIds: number; groupId?: number }) => {
        calls.push({ tabId: tabIds, groupId })
        if (groupId !== undefined) {
          if (!groups.has(groupId)) throw new Error("group has been removed")
          return groupId
        }
        const id = ++nextGroupId
        groups.set(id, { id, windowId: tabs.get(tabIds) ?? 7, title: "" })
        return id
      },
    },
    tabGroups: {
      get: async (id: number) => {
        const group = groups.get(id)
        if (!group) throw new Error("group not found")
        return group
      },
      update: async (id: number, values: { title?: string; color?: string }) => {
        const group = groups.get(id)
        if (!group) throw new Error("group not found")
        if (values.title) group.title = values.title
      },
    },
  }
  return { api, session, local, groups, calls }
}

describe("agent Chrome tabs: no focus theft and stable workflow grouping", () => {
  test("foreground request is denied until the human opts in explicitly", async () => {
    const { api, local } = fixture()
    expect(await mayActivateAgentTab(api, undefined)).toBe(false)
    expect(await mayActivateAgentTab(api, true)).toBe(false)
    local.set(FOREGROUND_OPT_IN_KEY, true)
    expect(await mayActivateAgentTab(api, false)).toBe(false)
    expect(await mayActivateAgentTab(api, true)).toBe(true)
    local.set(FOREGROUND_OPT_IN_KEY, "true")
    expect(await mayActivateAgentTab(api, true)).toBe(false)
    const unavailable = { storage: { local: { get: async () => { throw new Error("storage failed") } } } }
    expect(await mayActivateAgentTab(unavailable, true)).toBe(false)
  })

  test("one Chrome group is reused for multiple tabs from the same principal and window", async () => {
    const { api, calls, groups } = fixture()
    const manager = new AgentTabGroups(api)
    await manager.add({ id: 1, windowId: 7 }, "external:conversation-A", "Engineering", "https://example.com")
    await manager.add({ id: 2, windowId: 7 }, "external:conversation-A", "Engineering", "https://docs.example.com")
    expect(calls).toHaveLength(2)
    expect(calls[0]?.groupId).toBeUndefined()
    expect(calls[1]?.groupId).toBe(91)
    expect(groups.size).toBe(1)
    expect(groups.get(91)?.title).toBe("Engineering")
  })

  test("different principals or windows never share a group", async () => {
    const { api, calls, groups } = fixture()
    const manager = new AgentTabGroups(api)
    await manager.add({ id: 1, windowId: 7 }, "session:A", "Docs", "https://a.example")
    await manager.add({ id: 2, windowId: 7 }, "session:B", "Docs", "https://a.example")
    await manager.add({ id: 4, windowId: 8 }, "session:A", "Docs", "https://a.example")
    expect(groups.size).toBe(3)
    expect(calls.every(({ groupId }) => groupId === undefined)).toBe(true)
  })

  test("short descriptive names replace the fallback but do not overwrite manual renames", async () => {
    const { api, groups } = fixture()
    const manager = new AgentTabGroups(api)
    await manager.add({ id: 1, windowId: 7 }, "session:labels", undefined, "https://example.com")
    expect(groups.get(91)?.title).toBe("example")
    await manager.add({ id: 2, windowId: 7 }, "session:labels", " Docs & research ", "https://example.com")
    expect(groups.get(91)?.title).toBe("Docs & research")
    groups.get(91)!.title = "My label"
    await manager.add({ id: 3, windowId: 7 }, "session:labels", "Docs & research", "https://example.com")
    expect(groups.get(91)?.title).toBe("My label")
    expect(shortGroupTitle("  This is a remarkably long group title", "")).toHaveLength(18)
  })

  test("concurrent opens create only one group and a restarted worker reuses it", async () => {
    const { api, calls, groups } = fixture()
    const manager = new AgentTabGroups(api)
    await Promise.all([1, 2, 3, 5].map((id) =>
      manager.add({ id, windowId: 7 }, "external:concurrent", "Research", "https://example.com")))
    expect(groups.size).toBe(1)
    expect(calls.filter((call) => call.groupId === undefined)).toHaveLength(1)
    await new AgentTabGroups(api).add({ id: 2, windowId: 7 }, "external:concurrent", "Research", "https://example.com")
    expect(groups.size).toBe(1)
  })

  test("when Chrome closes a group the next open creates a fresh group", async () => {
    const { api, groups } = fixture()
    const manager = new AgentTabGroups(api)
    await manager.add({ id: 1, windowId: 7 }, "session:closed", "Docs", "https://example.com")
    groups.delete(91)
    await manager.add({ id: 2, windowId: 7 }, "session:closed", "Docs", "https://example.com")
    expect(groups.has(92)).toBe(true)
    expect(groups.get(92)?.title).toBe("Docs")
  })
})
