// Session-scoped Chrome group identity, independent of its human-readable title.
// chrome.storage.session survives MV3 service-worker suspension without carrying
// stale numeric Chrome group IDs across full browser restarts.
const PREFIX = "agent-tab-group:"
export const FOREGROUND_OPT_IN_KEY = "allowAgentTabForeground"
const locks = new Map<string, Promise<unknown>>()

export function shortGroupTitle(suggested: unknown, url: string): string {
  let fallback = "Browsing"
  try {
    const host = new URL(url).hostname.replace(/^www\./i, "")
    fallback = host.split(".").slice(0, -1).pop() || host || fallback
  } catch {}
  const title = (typeof suggested === "string" ? suggested : fallback)
    .replace(/[\r\n\t]/g, " ").replace(/\s+/g, " ").trim().slice(0, 18).trim()
  return title || fallback
}

export async function mayActivateAgentTab(api: any, requested: unknown): Promise<boolean> {
  if (requested !== true) return false
  try {
    const values = await api.storage?.local?.get(FOREGROUND_OPT_IN_KEY)
    return values?.[FOREGROUND_OPT_IN_KEY] === true
  } catch {
    // Fail closed. Agent-supplied activate:true is never itself user consent.
    return false
  }
}

export class AgentTabGroups {
  constructor(private readonly api: any) {}

  async add(tab: { id?: number; windowId?: number }, principalKey: string, name: unknown, url: string): Promise<void> {
    if (!Number.isSafeInteger(tab.id) || !Number.isSafeInteger(tab.windowId) || !principalKey ||
      !this.api.tabs?.group || !this.api.tabGroups?.get || !this.api.storage?.session) return
    const key = `${PREFIX}${principalKey}:${tab.windowId}`
    const predecessor = locks.get(key) ?? Promise.resolve()
    const flight = predecessor.catch(() => undefined).then(async () => {
      const saved = await this.api.storage.session.get(key)
      const previous = saved?.[key]?.groupId
      if (Number.isSafeInteger(previous)) {
        try {
          const existing = await this.api.tabGroups.get(previous)
          if (existing?.windowId === tab.windowId) {
            await this.api.tabs.group({ tabIds: tab.id, groupId: previous })
            const title = shortGroupTitle(name, url)
            if (typeof name === "string" && name.trim() && saved[key]?.title !== title) {
              await this.api.tabGroups.update(previous, { title })
              await this.api.storage.session.set({ [key]: { groupId: previous, title } })
            }
            return
          }
        } catch { /* closed or invalid group: create a fresh one */ }
      }
      const groupId = await this.api.tabs.group({ tabIds: tab.id })
      // Persist before decorating: a transient title failure must not create
      // a fresh group for every subsequent tab.
      const title = shortGroupTitle(name, url)
      await this.api.storage.session.set({ [key]: { groupId, title } })
      await this.api.tabGroups.update(groupId, { title, color: "blue" })
    })
    locks.set(key, flight)
    try { await flight } finally { if (locks.get(key) === flight) locks.delete(key) }
  }
}
