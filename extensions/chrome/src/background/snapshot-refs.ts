export interface SnapshotLocator {
  type: "css" | "text" | "role" | "testid" | "xpath" | "placeholder" | "label" | "name"
  value: string
  exact?: boolean
}

export interface SnapshotRefRecord {
  x: number
  y: number
  selector: string
  /** Page-document WeakMap identity; replacing a DOM node invalidates its ref. */
  identity: string
  locator?: SnapshotLocator
}

export interface SnapshotRefState {
  version: number
  /** CDP top-frame loaderId: an opaque document identity across navigations. */
  documentId: string
  refs: Record<string, SnapshotRefRecord>
}

export interface SnapshotElementLike {
  ref?: unknown
  identity?: unknown
  center?: { x?: unknown; y?: unknown }
  selector?: { value?: unknown }
  locator?: unknown
}

export interface StorageAreaLike {
  get(key: string): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
  remove?(key: string): Promise<void>
}

const KEY_PREFIX = "opencode:snapshot-refs:"

/**
 * Versioned, session-lifetime snapshot bindings for the Chrome lane.
 *
 * `chrome.storage.session` survives MV3 service-worker suspension but is
 * cleared with the browser session. That is exactly the desired lifetime for
 * snapshot refs: a worker restart must not silently invalidate valid refs, but
 * a browser restart must force a fresh snapshot.
 */
export class SnapshotRefRegistry {
  private readonly cache = new Map<number, SnapshotRefState>()
  private readonly epochs = new Map<number, number>()
  private readonly invalidated = new Set<number>()
  private readonly writes = new Map<number, Promise<void>>()
  private sequence = 0

  constructor(
    private readonly storage?: StorageAreaLike,
    private readonly now: () => number = Date.now,
  ) {}

  async replace(tabId: number, elements: readonly SnapshotElementLike[], documentId: string): Promise<SnapshotRefState> {
    if (typeof documentId !== "string" || !documentId) throw new Error("Snapshot requires an actual CDP document identity")
    const epoch = this.epochs.get(tabId) ?? 0
    const previous = await this.get(tabId)
    if ((this.epochs.get(tabId) ?? 0) !== epoch) throw new Error("Snapshot invalidated during capture")
    const candidate = this.now() * 1_000 + (this.sequence++ % 1_000)
    const version = Math.max(candidate, (previous?.version ?? 0) + 1)
    const refs: Record<string, SnapshotRefRecord> = {}

    for (const element of elements) {
      if (typeof element.ref !== "string" || !element.ref) continue
      const x = Number(element.center?.x)
      const y = Number(element.center?.y)
      const selector = element.selector?.value
      const identity = element.identity
      if (!Number.isFinite(x) || !Number.isFinite(y) || typeof selector !== "string" || !selector ||
        typeof identity !== "string" || !identity) continue
      refs[element.ref] = {
        x: Math.round(x),
        y: Math.round(y),
        selector,
        identity,
        ...(isLocator(element.locator) ? { locator: element.locator } : {}),
      }
    }

    const state = { version, documentId, refs }
    this.cache.set(tabId, state)
    try {
      await this.queue(tabId, async () => {
        if ((this.epochs.get(tabId) ?? 0) !== epoch) return
        await this.storage?.set({ [key(tabId)]: state })
      })
    } catch (error) {
      if (this.cache.get(tabId) === state) this.cache.delete(tabId)
      this.invalidated.add(tabId)
      throw error
    }
    if ((this.epochs.get(tabId) ?? 0) !== epoch) throw new Error("Snapshot invalidated during capture")
    this.invalidated.delete(tabId)
    return state
  }

  async get(tabId: number): Promise<SnapshotRefState | undefined> {
    if (this.invalidated.has(tabId)) return undefined
    const cached = this.cache.get(tabId)
    if (cached) return cached
    if (!this.storage) return undefined
    const epoch = this.epochs.get(tabId) ?? 0
    const stored = (await this.storage.get(key(tabId)))[key(tabId)]
    if (this.invalidated.has(tabId) || (this.epochs.get(tabId) ?? 0) !== epoch) return undefined
    if (!isState(stored)) return undefined
    this.cache.set(tabId, stored)
    return stored
  }

  async clear(tabId: number): Promise<void> {
    this.epochs.set(tabId, (this.epochs.get(tabId) ?? 0) + 1)
    this.invalidated.add(tabId)
    this.cache.delete(tabId)
    await this.queue(tabId, async () => this.storage?.remove?.(key(tabId)))
  }

  private queue(tabId: number, task: () => Promise<void>): Promise<void> {
    const before = this.writes.get(tabId) ?? Promise.resolve()
    const write = before.catch(() => undefined).then(task)
    this.writes.set(tabId, write)
    void write.finally(() => {
      if (this.writes.get(tabId) === write) this.writes.delete(tabId)
    }).catch(() => undefined)
    return write
  }
}

const key = (tabId: number) => `${KEY_PREFIX}${tabId}`

const isLocator = (value: unknown): value is SnapshotLocator => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.value === "string" &&
    ["css", "text", "role", "testid", "xpath", "placeholder", "label", "name"].includes(String(candidate.type)) &&
    (candidate.exact === undefined || typeof candidate.exact === "boolean")
}

const isState = (value: unknown): value is SnapshotRefState => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  if (!Number.isSafeInteger(candidate.version) || Number(candidate.version) < 1) return false
  if (typeof candidate.documentId !== "string" || !candidate.documentId) return false
  if (!candidate.refs || typeof candidate.refs !== "object" || Array.isArray(candidate.refs)) return false
  for (const ref of Object.values(candidate.refs as Record<string, unknown>)) {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) return false
    const record = ref as Record<string, unknown>
    if (!Number.isFinite(record.x) || !Number.isFinite(record.y) || typeof record.selector !== "string" || !record.selector) return false
    if (typeof record.identity !== "string" || !record.identity) return false
    if (record.locator !== undefined && !isLocator(record.locator)) return false
  }
  return true
}
