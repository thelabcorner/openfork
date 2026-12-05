import { randomUUID } from "node:crypto"
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { GO_CATALOG_URL } from "./go-catalog"

const VERSION = 1
const MAX_BYTES = 2_100_000
type Stored = { fetchedAt: number; raw: unknown }

function disabled() {
  return process.env.NODE_ENV === "test" || !!process.env.BUN_TEST ||
    !!process.env.OPENCODE_TEST_HOME || !!process.env.VITEST
}

/** Public, credential-free economics cache. Atomic replacement only. */
export function createCatalogStore(file = () => path.join(Global.Path.cache, "go-catalog-v1.json")) {
  return {
    async load(): Promise<Stored | undefined> {
      if (disabled()) return undefined
      let handle: Awaited<ReturnType<typeof open>> | undefined
      try {
        handle = await open(file(), "r")
        const buffer = Buffer.alloc(MAX_BYTES + 1)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        if (bytesRead > MAX_BYTES) return undefined
        const value = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"))
        if (value?.version !== VERSION || value?.source !== GO_CATALOG_URL ||
          typeof value?.fetchedAt !== "number" || !("raw" in value)) return undefined
        return { fetchedAt: value.fetchedAt, raw: value.raw }
      } catch {
        return undefined
      } finally {
        await handle?.close().catch(() => {})
      }
    },
    async save(value: Stored): Promise<void> {
      if (disabled()) return
      const destination = file()
      const temp = destination + "." + randomUUID() + ".tmp"
      const json = JSON.stringify({ version: VERSION, source: GO_CATALOG_URL, ...value })
      if (Buffer.byteLength(json) > MAX_BYTES) return
      try {
        await mkdir(path.dirname(destination), { recursive: true })
        await writeFile(temp, json, { mode: 0o600, flag: "wx" })
        await rename(temp, destination)
      } finally {
        await unlink(temp).catch(() => {})
      }
    },
  }
}
