import { createHash, randomUUID } from "node:crypto"
import { createReadStream, existsSync } from "node:fs"
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises"
import path from "node:path"

export type CacheStamp = { revision: 1; fingerprint: string; artifactHash?: string }
const OMIT = new Set(["node_modules", "dist", "out", ".git", ".cache", ".turbo", "coverage"])

/** Never recurse through symlinks/junctions, including accidentally copied caches. */
export async function collectInputs(roots: readonly string[]): Promise<string[]> {
  const files: string[] = []
  async function visit(target: string): Promise<void> {
    const info = await stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw error
    })
    if (!info) {
      files.push(target) // missing required input invalidates previous signatures
      return
    }
    if (info.isFile()) {
      files.push(target)
      return
    }
    if (!info.isDirectory()) return
    for (const entry of await readdir(target, { withFileTypes: true })) {
      if (OMIT.has(entry.name) || entry.isSymbolicLink()) continue
      if (entry.isFile()) files.push(path.join(target, entry.name))
      else if (entry.isDirectory()) await visit(path.join(target, entry.name))
    }
  }
  for (const root of roots) await visit(root)
  return [...new Set(files)].sort()
}

/**
 * Source-content fingerprint, not HEAD/mtime. Includes dirty and untracked files.
 * Bounded concurrency; a missing file changes the digest instead of disappearing.
 */
export async function fingerprintInputs(roots: readonly string[], extra = ""): Promise<string> {
  const files = await collectInputs(roots)
  const values = new Array<string>(files.length)
  let position = 0
  await Promise.all(Array.from({ length: Math.min(8, Math.max(1, files.length)) }, async () => {
    while (position < files.length) {
      const index = position++
      const file = files[index]!
      const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined
        throw error
      })
      if (!info) {
        values[index] = "<missing>"
      } else if (info.size > 8 * 1024 * 1024) {
        values[index] = await sha256File(file)
      } else {
        values[index] = createHash("sha256").update(await readFile(file)).digest("hex")
      }
    }
  }))
  const h = createHash("sha256")
  h.update("openfork-build-cache-v1\0")
  h.update(extra)
  for (let i = 0; i < files.length; i++) {
    h.update("\0")
    h.update(path.normalize(files[i]!).toLowerCase())
    h.update("\0")
    h.update(values[i]!)
  }
  return h.digest("hex")
}

/** Directory membership catches newly-created files used by import.meta.glob.
 * Contents are hashed only for the target's actual resolved dependency graph. */
export async function fingerprintFileNames(roots: readonly string[]): Promise<string> {
  const names = await collectInputs(roots)
  return createHash("sha256").update(names.map((name) => path.normalize(name).toLowerCase()).join("\n")).digest("hex")
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256")
  for await (const chunk of createReadStream(file)) h.update(chunk)
  return h.digest("hex")
}

export async function readStamp(file: string): Promise<CacheStamp | undefined> {
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as Partial<CacheStamp>
    return value.revision === 1 && typeof value.fingerprint === "string" ? value as CacheStamp : undefined
  } catch {
    return
  }
}

export async function saveStamp(file: string, value: CacheStamp): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n")
  await rename(temp, file)
}

export async function reusableArtifact(stampFile: string, fingerprint: string, artifact: string): Promise<boolean> {
  const stamp = await readStamp(stampFile)
  if (!stamp || stamp.fingerprint !== fingerprint || !stamp.artifactHash || !existsSync(artifact)) return false
  return (await sha256File(artifact)) === stamp.artifactHash
}

export async function artifactStamp(fingerprint: string, artifact: string): Promise<CacheStamp> {
  return { revision: 1, fingerprint, artifactHash: await sha256File(artifact) }
}

export async function outputFilesExist(...files: string[]): Promise<boolean> {
  for (const file of files) {
    const info = await stat(file).catch(() => undefined)
    if (!info?.isFile() || info.size === 0) return false
  }
  return true
}

/**
 * Single-writer admission for CLI and installer builds, with crash recovery.
 * Never override a live owner, and only delete a lock if its token is unchanged.
 */
export async function withBuildLock<T>(file: string, task: () => Promise<T>, timeoutMs = 600_000): Promise<T> {
  await mkdir(path.dirname(file), { recursive: true })
  const token = `${process.pid}:${randomUUID()}`
  const start = Date.now()
  while (true) {
    try {
      const handle = await open(file, "wx")
      try { await handle.writeFile(token) } finally { await handle.close() }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const owner = await readFile(file, "utf8").catch(() => "")
      // A process killed between exclusive-create and writing its token can
      // leave an empty lock. Only reclaim it after a conservative grace period.
      if (!owner) {
        const info = await stat(file).catch(() => undefined)
        if (info && Date.now() - info.mtimeMs > 10_000) {
          if ((await readFile(file, "utf8").catch(() => "<changed>")) === "") {
            await unlink(file).catch(() => undefined)
          }
        }
      }
      const pid = Number(owner.split(":")[0])
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0)
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code === "ESRCH") {
            if ((await readFile(file, "utf8").catch(() => "")) === owner) {
              await unlink(file).catch(() => undefined)
            }
          }
        }
      }
      if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for build lock: ${file}`)
      await new Promise((resolve) => setTimeout(resolve, 350))
    }
  }
  try {
    return await task()
  } finally {
    if ((await readFile(file, "utf8").catch(() => "")) === token) {
      await unlink(file).catch(() => undefined)
    }
  }
}
