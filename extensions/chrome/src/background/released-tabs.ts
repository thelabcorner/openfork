/**
 * Human handoff is never an implicit claim capability. Session storage
 * protects a tab across MV3 worker suspension; local storage remembers that
 * a handoff was unresolved across a full Chrome/profile restart.
 *
 * Chrome's numeric tab IDs are NOT durable identities. If a browser restarts
 * with unresolved handoffs, the only defensible default is a conservative
 * claim quarantine for existing tabs (including delayed restored tabs).
 * A broker-authenticated, human-originated set_tab_owner may individually
 * authorize the current tab. An agent-created NEW tab is unaffected.
 */
export interface TabGuardStorage {
  /** null is the Chrome storage API's extension-scoped all-keys read. */
  get(key: string | null): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
  remove(key: string): Promise<void>
}

const releaseKey = (tabId: number) => `openfork:human-release:${tabId}`
const assignedKey = (tabId: number) => `openfork:human-reassigned:${tabId}`
const EPOCH_KEY = "openfork:human-release:epoch"
const QUARANTINE_KEY = "openfork:human-release:cold-restart-quarantine"
const DURABLE_KEY = "openfork:human-release:unresolved-v1"
const MAX_TOMBSTONES = 2048

export class ReleasedTabGuard {
  private tail: Promise<void> = Promise.resolve()
  private initialized = false
  private quarantine = false

  constructor(
    private readonly session: TabGuardStorage,
    private readonly durable?: TabGuardStorage,
  ) {}

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.catch(() => undefined).then(operation)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  private async tombstones(): Promise<number[]> {
    if (!this.durable) return []
    const stored = (await this.durable.get(DURABLE_KEY))[DURABLE_KEY]
    if (stored === undefined) return []
    if (!Array.isArray(stored) || stored.length > MAX_TOMBSTONES ||
      stored.some((value) => !Number.isSafeInteger(value) || value < 0) ||
      new Set(stored).size !== stored.length) {
      throw new Error("Invalid durable human-release journal")
    }
    return stored
  }

  private async saveTombstones(values: number[]): Promise<void> {
    if (!this.durable) return
    if (values.length > MAX_TOMBSTONES) throw new Error("Human-release journal capacity exceeded")
    if (values.length) await this.durable.set({ [DURABLE_KEY]: values })
    else await this.durable.remove(DURABLE_KEY)
  }

  private async init(): Promise<void> {
    if (this.initialized) return
    if (this.durable) {
      const epoch = (await this.session.get(EPOCH_KEY))[EPOCH_KEY]
      if (epoch !== true) {
        // Session storage cleared, unlike the local journal. Treat all claims
        // as unsafe if unresolved releases existed before this browser launch.
        const unresolved = await this.tombstones()
        // One-time upgrade migration from the prior session-only guard. An
        // active MV3 session may contain human-release flags but no persistent
        // journal yet; missing them would lose the fence on the next reboot.
        // Chrome storage is extension-private. Never read other profiles.
        const all = await this.session.get(null)
        const legacy = Object.entries(all).flatMap(([key, value]) => {
          if (value !== true) return []
          const match = /^openfork:human-release:(\d+)$/.exec(key)
          if (!match) return []
          const id = Number(match[1])
          return Number.isSafeInteger(id) && id >= 0 ? [id] : []
        })
        const merged = [...new Set([...unresolved, ...legacy])]
        if (merged.length !== unresolved.length) await this.saveTombstones(merged)
        const quarantine = unresolved.length > 0
        await this.session.set({ [EPOCH_KEY]: true, [QUARANTINE_KEY]: quarantine })
        this.quarantine = quarantine
      } else {
        const stored = (await this.session.get(QUARANTINE_KEY))[QUARANTINE_KEY]
        if (typeof stored !== "boolean") throw new Error("Missing human-release quarantine state")
        this.quarantine = stored
      }
    }
    this.initialized = true
  }

  async mark(tabId: number): Promise<void> {
    await this.serialize(async () => {
      await this.init()
      const key = releaseKey(tabId)
      // Durable-first, including retries after an interrupted assignment.
      // In cold-restart quarantine the EXISTING durable journal already
      // restricts every tab, so never accumulate recycled numeric IDs forever.
      const old = await this.tombstones()
      if (this.durable && !this.quarantine && !old.includes(tabId))
        await this.saveTombstones([...old, tabId])
      await this.session.set({ [key]: true, [assignedKey(tabId)]: false })
    })
  }

  /** Storage failure is not authority to claim. */
  async isBlocked(tabId: number): Promise<boolean> {
    try {
      return await this.serialize(async () => {
        await this.init()
        const key = releaseKey(tabId)
        if ((await this.session.get(key))[key] === true) return true
        // Catch a crash or failed write BETWEEN the durable-first mark and
        // session.set, and a failed cleanup during explicit reassignment.
        // A pending durable tombstone remains restrictive even before reboot.
        if (!this.quarantine) return (await this.tombstones()).includes(tabId)
        return (await this.session.get(assignedKey(tabId)))[assignedKey(tabId)] !== true
      })
    } catch {
      return true
    }
  }

  /** Only a broker-authenticated human reassignment can authorize this tab. */
  async assign(tabId: number): Promise<void> {
    await this.serialize(async () => {
      await this.init()
      // In quarantine, numeric IDs are insufficient to retire old releases.
      await this.session.set({ [assignedKey(tabId)]: true })
      await this.session.remove(releaseKey(tabId))
      if (!this.quarantine) {
        await this.saveTombstones((await this.tombstones()).filter((id) => id !== tabId))
      }
    })
  }

  /** Tab closure revokes per-tab exceptions before an ID may be recycled. */
  async forget(tabId: number): Promise<void> {
    await this.serialize(async () => {
      await this.init()
      await this.session.remove(assignedKey(tabId))
      await this.session.remove(releaseKey(tabId))
      if (!this.quarantine) {
        await this.saveTombstones((await this.tombstones()).filter((id) => id !== tabId))
      }
    })
  }

  /** Compatibility with session-only callers, for human reassignment only. */
  async clear(tabId: number): Promise<void> {
    await this.assign(tabId)
  }
}
