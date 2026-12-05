import type { AsyncStorage } from "@solid-primitives/storage"

export type BlobReference = { id: string; url: string }

type Driver = {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
  putBlob(blob: Blob): Promise<string>
  getBlob(id: string): Promise<Blob | null>
}

export type DraftStore = AsyncStorage & {
  putBlob(blob: Blob): Promise<BlobReference>
  /** Commit pending debounced writes immediately (unload, tests). */
  flush(): Promise<void>
}
const urls = new Map<string, string>()

const DRAFT_WRITE_DEBOUNCE_MS = 500

function blobUrl(id: string, blob: Blob) {
  const existing = urls.get(id)
  if (existing) return existing
  const url = URL.createObjectURL(blob)
  urls.set(id, url)
  return url
}

async function blobID(blob: Blob) {
  const id = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
  return id
}

export async function createBlobReference(blob: Blob): Promise<BlobReference> {
  const id = await blobID(blob)
  return { id, url: blobUrl(id, blob) }
}

export function createDraftStore(driver: Driver): DraftStore {
  type Mutation = { value: string | null }
  type Entry = { latest: Mutation; pending?: Mutation; running?: Promise<void>; timer?: ReturnType<typeof setTimeout> }
  const entries = new Map<string, Entry>()
  const putBlob = async (blob: Blob) => {
    const id = await driver.putBlob(blob)
    return { id, url: blobUrl(id, blob) }
  }
  // A flush is a durability barrier, including writes already encoding or
  // waiting on the driver. Serialize each key (including deletes), retain a
  // failed latest mutation for retry, and coalesce newer queued edits.
  const drain = (key: string, entry: Entry): Promise<void> => {
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = undefined
    if (entry.running) return entry.running.then(() => entry.pending ? drain(key, entry) : undefined)
    const running = Promise.resolve().then(async () => {
      while (entry.pending) {
        const mutation = entry.pending
        entry.pending = undefined
        try {
          if (mutation.value === null) await driver.remove(key)
          else {
            const encoded = JSON.stringify(await encode(JSON.parse(mutation.value)))
            if (entry.latest === mutation) await driver.set(key, encoded)
          }
        } catch (error) {
          // A newer mutation is authoritative. Otherwise retry the same value
          // on the next explicit flush or user edit instead of losing it.
          entry.pending ??= mutation
          throw error
        }
      }
    }).finally(() => {
      entry.running = undefined
      if (!entry.pending && entries.get(key) === entry) {
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        entries.delete(key)
      }
    })
    entry.running = running
    return running
  }
  const enqueue = (key: string, value: string | null) => {
    const mutation = { value }
    const entry = entries.get(key) ?? { latest: mutation }
    entry.latest = mutation
    entry.pending = mutation
    entries.set(key, entry)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void drain(key, entry).catch(() => undefined)
    }, DRAFT_WRITE_DEBOUNCE_MS)
    return entry
  }
  const flush = async () => {
    await Promise.all([...entries].map(([key, entry]) => drain(key, entry)))
  }
  const encode = async (value: unknown): Promise<unknown> => {
    if (Array.isArray(value)) return Promise.all(value.map(encode))
    if (!value || typeof value !== "object") return value
    const item = value as Record<string, unknown>
    if (item.type === "image" && typeof item.dataUrl === "string") {
      const blob = await fetch(item.dataUrl).then((response) => response.blob())
      const { dataUrl: _, ...rest } = item
      return { ...rest, blob: { id: await driver.putBlob(blob) } }
    }
    if ("blob" in item && item.blob && typeof item.blob === "object") {
      const blob = item.blob as Record<string, unknown>
      if (typeof blob.id === "string" && blob.id.startsWith("data:")) {
        const data = await fetch(blob.id).then((response) => response.blob())
        return { ...item, blob: { id: await driver.putBlob(data) } }
      }
      return { ...item, blob: { id: blob.id } }
    }
    return Object.fromEntries(
      await Promise.all(Object.entries(item).map(async ([key, entry]) => [key, await encode(entry)])),
    )
  }
  const decode = async (value: unknown): Promise<unknown> => {
    if (Array.isArray(value)) return Promise.all(value.map(decode))
    if (!value || typeof value !== "object") return value
    const item = value as Record<string, unknown>
    if (item.blob && typeof item.blob === "object") {
      const ref = item.blob as Record<string, unknown>
      if (typeof ref.id === "string") {
        const blob = await driver.getBlob(ref.id)
        if (blob) return { ...item, blob: { id: ref.id, url: blobUrl(ref.id, blob) } }
      }
    }
    return Object.fromEntries(
      await Promise.all(Object.entries(item).map(async ([key, entry]) => [key, await decode(entry)])),
    )
  }
  return {
    getItem: async (key) => {
      const queued = entries.get(key)
      if (queued) return queued.latest.value
      const value = await driver.get(key)
      const decoded = value === null ? null : JSON.stringify(await decode(JSON.parse(value)))
      const current = entries.get(key)
      return current ? current.latest.value : decoded
    },
    setItem: async (key, value) => {
      enqueue(key, value)
    },
    removeItem: async (key) => {
      await drain(key, enqueue(key, null))
    },
    putBlob,
    flush,
  }
}

export function createBrowserDraftStore(): DraftStore {
  const request = indexedDB.open("opencode-drafts", 1)
  request.addEventListener("upgradeneeded", () => {
    request.result.createObjectStore("documents")
    request.result.createObjectStore("blobs")
  })
  const db = new Promise<IDBDatabase>((resolve, reject) => {
    request.addEventListener("success", () => {
      const database = request.result
      const transaction = database.transaction(["documents", "blobs"], "readwrite")
      const documents = transaction.objectStore("documents").getAll()
      documents.addEventListener("success", () => {
        const used = new Set<string>()
        JSON.parse(`[${documents.result.join(",")}]`, (_key, item) => {
          if (item?.blob && typeof item.blob.id === "string") used.add(item.blob.id)
          return item
        })
        const blobs = transaction.objectStore("blobs").openKeyCursor()
        blobs.addEventListener("success", () => {
          const cursor = blobs.result
          if (!cursor) return
          if (!used.has(String(cursor.key))) cursor.delete()
          cursor.continue()
        })
      })
      transaction.addEventListener("complete", () => resolve(database))
      transaction.addEventListener("abort", () => resolve(database))
    })
    request.addEventListener("error", () => reject(request.error))
  })
  const get = async (store: string, key: string) => {
    const result = (await db).transaction(store).objectStore(store).get(key)
    return new Promise<unknown>((resolve, reject) => {
      result.addEventListener("success", () => resolve(result.result))
      result.addEventListener("error", () => reject(result.error))
    })
  }
  const write = async (store: string, key: string, value?: unknown) => {
    const transaction = (await db).transaction(store, "readwrite")
    if (value === undefined) transaction.objectStore(store).delete(key)
    else transaction.objectStore(store).put(value, key)
    return new Promise<void>((resolve, reject) => {
      transaction.addEventListener("complete", () => resolve())
      transaction.addEventListener("error", () => reject(transaction.error))
      transaction.addEventListener("abort", () => reject(transaction.error ?? new Error("Draft transaction aborted")))
    })
  }
  const store = createDraftStore({
    get: async (key) => ((await get("documents", key)) as string | undefined) ?? null,
    set: (key, value) => write("documents", key, value),
    remove: (key) => write("documents", key),
    putBlob: async (blob) => {
      const id = await blobID(blob)
      await write("blobs", id, blob)
      return id
    },
    getBlob: async (id) => ((await get("blobs", id)) as Blob | undefined) ?? null,
  })
  attachDraftFlush(store)
  return store
}

export function attachDraftFlush(store: DraftStore) {
  const flush = () => void store.flush().catch(() => undefined)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush()
  })
  globalThis.addEventListener("pagehide", flush)
  globalThis.addEventListener("beforeunload", flush)
}

export async function blobDataUrl(blob: BlobReference, mime: string) {
  const data = await fetch(blob.url).then((response) => response.blob())
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.addEventListener("error", () => reject(reader.error))
    reader.addEventListener("load", () => {
      const value = typeof reader.result === "string" ? reader.result : ""
      resolve(`data:${mime};base64,${value.slice(value.indexOf(",") + 1)}`)
    })
    reader.readAsDataURL(data)
  })
}

export function createLegacyBlobReference(dataUrl: string): BlobReference {
  return { id: dataUrl, url: dataUrl }
}
