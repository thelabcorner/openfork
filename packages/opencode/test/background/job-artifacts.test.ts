import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "child_process"
import * as nodeFs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"
import { Effect, Exit, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import {
  JobArtifacts,
  acquireJobArtifactLease,
  artifactPaths,
  cleanupJobArtifacts,
  finalizeJobArtifacts,
  listJobArtifactFiles,
  prepareJobArtifacts,
  readJobArtifact,
  readJobArtifactFile,
  validJobID,
  writeJobArtifactMetadata,
  type JobArtifactMetadata,
} from "../../src/background/job-artifacts"
import { TRUNCATION_DIR } from "../../src/tool/truncation-dir"

const layer = Layer.mergeAll(LayerNode.compile(FSUtil.node), NodeFileSystem.layer)

function live<A, E, R>(
  name: string,
  body: Effect.Effect<A, E, R> | (() => Effect.Effect<A, E, R>),
  timeout?: number,
): void {
  test(name, async () => {
    const effect = (Effect.isEffect(body) ? body : body()) as Effect.Effect<A, E, R>
    await Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E>)
  }, timeout)
}

const it = { live }
const prefix = `artifacttest_${process.pid}_${Date.now().toString(36)}`
let sequence = 0
const createdFiles = new Set<string>()
const createdDirectories = new Set<string>()

function uniqueID(label: string): string {
  return `${prefix}_${label}_${++sequence}`
}

function markFile(...files: string[]): void {
  for (const file of files) createdFiles.add(file)
}

function markDirectory(...directories: string[]): void {
  for (const directory of directories) createdDirectories.add(directory)
}

async function exists(file: string): Promise<boolean> {
  return nodeFs.lstat(file).then(() => true).catch(() => false)
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await nodeFs.readFile(file, "utf8")) as Record<string, unknown>
}

async function waitForFile(file: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await exists(file)) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for ${file}`)
}

afterEach(async () => {
  for (const file of Array.from(createdFiles).reverse()) {
    await nodeFs.lstat(file).then(
      (info) => info.isDirectory() && !info.isSymbolicLink() ? nodeFs.rmdir(file) : nodeFs.unlink(file),
      () => undefined,
    )
  }
  for (const directory of Array.from(createdDirectories).reverse()) {
    await nodeFs.rmdir(directory).catch(() => undefined)
  }
  createdFiles.clear()
  createdDirectories.clear()
  for (const directory of [TRUNCATION_DIR, path.join(TRUNCATION_DIR, "job-output")]) {
    const names = await nodeFs.readdir(directory).catch(() => [] as string[])
    for (const name of names) {
      if (!name.includes(prefix) && !name.startsWith(`.job-artifact-${process.pid}-`)) continue
      const file = path.join(directory, name)
      await nodeFs.lstat(file).then(
        (info) => info.isDirectory() && !info.isSymbolicLink() ? nodeFs.rmdir(file) : nodeFs.unlink(file),
        () => undefined,
      )
    }
  }
})

type SeedOptions = {
  legacy?: boolean
  log?: boolean
  metadata?: Record<string, unknown> | string | false
  logContent?: string
}

function terminalMetadata(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    formatVersion: 1,
    state: "completed",
    startedAt: Date.now() - 120_000,
    terminalAt: Date.now() - 120_000,
    exitCode: 0,
    ...overrides,
  }
}

async function seed(id: string, options: SeedOptions = {}) {
  const paths = artifactPaths(id)
  const logPath = options.legacy ? paths.legacyLogPath : paths.logPath
  const metaPath = options.legacy ? paths.legacyMetaPath : paths.metaPath
  markFile(logPath, metaPath)
  await nodeFs.mkdir(path.dirname(metaPath), { recursive: true })
  if (options.log !== false) await nodeFs.writeFile(logPath, options.logContent ?? "output\n")
  if (options.metadata !== false) {
    const metadata = options.metadata ?? terminalMetadata(id)
    await nodeFs.writeFile(metaPath, typeof metadata === "string" ? metadata : JSON.stringify(metadata, null, 2))
  }
  return paths
}

describe("job artifact identity and preparation", () => {
  test("bounded log pages recover long Unicode lines with exact byte continuation", async () => {
    const id = uniqueID("log_pages")
    const content = "first\n" + "a".repeat(32761) + "☃".repeat(24000) + "\nlast\n"
    const paths = await seed(id, { logContent: content })
    let byteOffset = 0
    let recovered = ""
    for (let pageIndex = 0; pageIndex < 8; pageIndex++) {
      const page = await Effect.runPromise(JobArtifacts.readJobLogPage(id, paths.logPath, { byteOffset }))
      if (page.state !== "ok") throw new Error("Expected log page")
      expect(page.lossy).toBe(false)
      expect(page.startByteOffset).toBe(byteOffset)
      expect(page.endByteOffset - byteOffset).toBeLessThanOrEqual(32768)
      recovered += page.text
      byteOffset = page.endByteOffset
      if (!page.more) break
    }
    expect(recovered).toBe(content)
    const line = await Effect.runPromise(JobArtifacts.readJobLogPage(id, paths.logPath, { offset: 3, limit: 1 }))
    expect(line).toMatchObject({ state: "ok", text: "last\n", more: false, lossy: false })
    const past = await Effect.runPromise(JobArtifacts.readJobLogPage(id, paths.logPath, { byteOffset: byteOffset + 1 }))
    expect(past.state).toBe("past-end")
  })

  test("log pages distinguish missing/empty, reject noncanonical paths, and support legacy logs", async () => {
    const id = uniqueID("log_missing")
    const paths = await seed(id, { log: false, legacy: true })
    expect(await Effect.runPromise(JobArtifacts.readJobLogPage(id, paths.legacyLogPath, {}))).toEqual({ state: "missing" })
    await nodeFs.writeFile(paths.legacyLogPath, "")
    expect(await Effect.runPromise(JobArtifacts.readJobLogPage(id, paths.legacyLogPath, {}))).toMatchObject({ state: "ok", snapshotBytes: 0, text: "", more: false })
    const rejected = await Effect.runPromiseExit(JobArtifacts.readJobLogPage(id, paths.legacyMetaPath, {}))
    expect(Exit.isFailure(rejected)).toBe(true)
    await nodeFs.writeFile(paths.legacyLogPath, "x".repeat(JobArtifacts.MAX_JOB_LOG_LINE_SCAN_BYTES + 1) + "\nnext")
    expect(await Effect.runPromise(JobArtifacts.readJobLogPage(id, paths.legacyLogPath, { offset: 2 }))).toMatchObject({ state: "scan-limit" })
  })

  test("validates IDs and preserves custom job_ aliases", () => {
    expect(validJobID("foo")).toBe(true)
    expect(validJobID("job_foo")).toBe(true)
    expect(validJobID("a".repeat(128))).toBe(true)
    expect(validJobID("")).toBe(false)
    expect(validJobID("job_")).toBe(false)
    expect(validJobID("a".repeat(129))).toBe(false)
    expect(validJobID("foo/bar")).toBe(false)
    expect(validJobID("foo\\bar")).toBe(false)
    expect(validJobID("..")).toBe(false)
    expect(validJobID("foo\nbar")).toBe(false)
    expect(validJobID("foo\u0000bar")).toBe(false)
    expect(artifactPaths("foo")).toEqual(artifactPaths("job_foo"))
    expect(JobArtifacts.validJobID).toBe(validJobID)
  })

  it.live("prepares exclusive logs and forced active v1 metadata", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("prepare")
      const prepared = yield* prepareJobArtifacts(fs, id, {
        startedAt: 123,
        formatVersion: 99,
        state: "completed",
        command: "printf test",
      })
      markFile(prepared.paths.logPath, prepared.paths.metaPath)
      expect(prepared.paths).toEqual(artifactPaths(id))
      expect(yield* Effect.promise(() => nodeFs.readFile(prepared.paths.logPath, "utf8"))).toBe("")
      expect(yield* Effect.promise(() => readJson(prepared.paths.metaPath))).toEqual({
        startedAt: 123,
        command: "printf test",
        id,
        formatVersion: 1,
        state: "active",
        logPath: prepared.paths.logPath,
      })
      expect(yield* readJobArtifact(fs, id)).toEqual({ metadata: prepared.metadata, logPath: prepared.paths.logPath })
    }),
  )

  it.live("rejects every pre-existing canonical or legacy path without removing it", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      for (const key of ["logPath", "metaPath", "legacyLogPath", "legacyMetaPath"] as const) {
        const id = uniqueID(`existing_${key}`)
        const paths = artifactPaths(id)
        const target = paths[key]
        markFile(target)
        yield* Effect.promise(async () => {
          await nodeFs.mkdir(path.dirname(target), { recursive: true })
          await nodeFs.writeFile(target, "keep")
        })
        const error = yield* Effect.flip(prepareJobArtifacts(fs, id, { startedAt: 1 }))
        expect(error).toBeInstanceOf(Error)
        expect(yield* Effect.promise(() => nodeFs.readFile(target, "utf8"))).toBe("keep")
        for (const file of [paths.logPath, paths.metaPath, paths.legacyLogPath, paths.legacyMetaPath]) {
          if (file !== target) expect(yield* Effect.promise(() => exists(file))).toBe(false)
        }
      }
    }),
  )

  it.live("rolls back only the log created by a failed preparation", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("rollback")
      const paths = artifactPaths(id)
      const init: Record<string, unknown> = { startedAt: 1 }
      init.self = init
      const exit = yield* Effect.exit(prepareJobArtifacts(fs, id, init))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(yield* Effect.promise(() => exists(paths.logPath))).toBe(false)
      expect(yield* Effect.promise(() => exists(paths.metaPath))).toBe(false)
    }),
  )

  it.live("finalizes terminal receipts best-effort", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("finalize")
      const prepared = yield* prepareJobArtifacts(fs, id, { startedAt: 1 })
      markFile(prepared.paths.logPath, prepared.paths.metaPath)
      yield* finalizeJobArtifacts(fs, prepared.paths, prepared.metadata, {
        status: "error",
        at: 1234,
        exitCode: 2,
        error: "failed",
      })
      expect(yield* readJobArtifactFile(fs, prepared.paths.metaPath)).toMatchObject({
        formatVersion: 1,
        state: "error",
        terminalAt: 1234,
        exitCode: 2,
        error: "failed",
      })

      const circular = { ...prepared.metadata } as Record<string, unknown>
      circular.self = circular
      yield* finalizeJobArtifacts(fs, prepared.paths, circular as JobArtifactMetadata, { status: "cancelled", at: 9999 })
      expect((yield* readJobArtifactFile(fs, prepared.paths.metaPath)).state).toBe("error")
    }),
  )
})

describe("job artifact reads and enumeration", () => {
  it.live("prefers nested artifacts, ignores metadata logPath, and accepts foo/job_foo aliases", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("precedence")
      const nested = yield* Effect.promise(() =>
        seed(id, { metadata: terminalMetadata(id, { command: "nested", logPath: "/not-authority" }) }),
      )
      const legacy = yield* Effect.promise(() => seed(id, { legacy: true, metadata: { id, command: "legacy", startedAt: 1 } }))
      const read = yield* readJobArtifact(fs, id)
      expect(read?.metadata.command).toBe("nested")
      expect(read?.logPath).toBe(nested.logPath)
      expect(yield* readJobArtifact(fs, `job_${id}`)).toEqual(read)
      expect(yield* listJobArtifactFiles(fs)).toEqual([nested.metaPath, legacy.legacyMetaPath].sort())
    }),
  )

  it.live("returns unknown state for legacy receipts without format or state", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("legacy_unknown")
      const paths = yield* Effect.promise(() => seed(id, { legacy: true, metadata: { id, startedAt: 1 } }))
      const read = yield* readJobArtifact(fs, id)
      expect(read?.metadata.state).toBe("unknown")
      expect(read?.logPath).toBe(paths.legacyLogPath)
    }),
  )

  it.live("lists only direct regular metadata files and rejects symlink reads", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const validID = uniqueID("listed")
      const valid = yield* Effect.promise(() => seed(validID))
      const linkID = uniqueID("linked")
      const linkPaths = artifactPaths(linkID)
      const target = path.join(TRUNCATION_DIR, `.target-${linkID}.json`)
      markFile(linkPaths.metaPath, target)
      yield* Effect.promise(async () => {
        await nodeFs.mkdir(path.dirname(linkPaths.metaPath), { recursive: true })
        await nodeFs.writeFile(target, JSON.stringify(terminalMetadata(linkID)))
        await nodeFs.symlink(target, linkPaths.metaPath, "file")
      })
      const directoryID = uniqueID("directory")
      const directoryPaths = artifactPaths(directoryID)
      markDirectory(directoryPaths.metaPath)
      yield* Effect.promise(() => nodeFs.mkdir(directoryPaths.metaPath, { recursive: true }))

      expect(yield* listJobArtifactFiles(fs)).toEqual([valid.metaPath])
      const error = yield* Effect.flip(readJobArtifactFile(fs, linkPaths.metaPath))
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toContain("symlink")
    }),
  )

  it.live("rejects oversized metadata reads", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("oversize_read")
      const paths = yield* Effect.promise(() => seed(id))
      yield* Effect.promise(() => nodeFs.writeFile(paths.metaPath, "x".repeat(64 * 1024 + 1)))
      const error = yield* Effect.flip(readJobArtifactFile(fs, paths.metaPath))
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toContain("64 KiB")
    }),
  )
})

describe("job artifact cleanup", () => {
  it.live("removes old nested terminal receipts", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("old_nested")
      const paths = yield* Effect.promise(() => seed(id))
      const result = yield* cleanupJobArtifacts(fs, Date.now(), 60_000)
      expect(result.removed).toBe(1)
      expect(result.removedLogs).toBe(1)
      expect(result.removedMetadata).toBe(1)
      expect(result.skipped).toBe(0)
      expect(yield* Effect.promise(() => exists(paths.logPath))).toBe(false)
      expect(yield* Effect.promise(() => exists(paths.metaPath))).toBe(false)
    }),
  )

  it.live("retains recent terminal receipts by terminalAt rather than mtime", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("recent")
      const now = Date.now()
      const paths = yield* Effect.promise(() => seed(id, { metadata: terminalMetadata(id, { terminalAt: now - 1_000 }) }))
      const old = new Date(now - 120_000)
      yield* Effect.promise(async () => {
        await nodeFs.utimes(paths.logPath, old, old)
        await nodeFs.utimes(paths.metaPath, old, old)
      })
      const result = yield* cleanupJobArtifacts(fs, now, 60_000)
      expect(result.removed).toBe(0)
      expect(result.skipReasons["recent-terminal"]).toBe(1)
      expect(yield* Effect.promise(() => exists(paths.logPath))).toBe(true)
      expect(yield* Effect.promise(() => exists(paths.metaPath))).toBe(true)
    }),
  )

  it.live("preserves old active receipts", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("active")
      const paths = yield* Effect.promise(() => seed(id, { metadata: terminalMetadata(id, { state: "active", terminalAt: 1 }) }))
      const result = yield* cleanupJobArtifacts(fs, Date.now(), 60_000)
      expect(result.removed).toBe(0)
      expect(result.skipReasons.active).toBe(1)
      expect(yield* Effect.promise(() => exists(paths.metaPath))).toBe(true)
    }),
  )

  it.live("skips artifacts protected by a live lease", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("held")
      const paths = yield* Effect.promise(() => seed(id))
      const lease = yield* acquireJobArtifactLease(id)
      try {
        const held = yield* cleanupJobArtifacts(fs, Date.now(), 60_000)
        expect(held.removed).toBe(0)
        expect(held.skipReasons.held).toBe(1)
        expect(yield* Effect.promise(() => exists(paths.metaPath))).toBe(true)
      } finally {
        yield* Effect.promise(() => lease.release())
      }
      const released = yield* cleanupJobArtifacts(fs, Date.now(), 60_000)
      expect(released.removed).toBe(1)
    }),
  )

  it.live("preserves legacy unknown receipts and removes legacy terminal receipts", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const unknownID = uniqueID("legacy_keep")
      const unknown = yield* Effect.promise(() => seed(unknownID, { legacy: true, metadata: { id: unknownID, startedAt: 1 } }))
      const terminalID = uniqueID("legacy_remove")
      const terminal = yield* Effect.promise(() => seed(terminalID, { legacy: true }))
      const result = yield* cleanupJobArtifacts(fs, Date.now(), 60_000)
      expect(result.removed).toBe(1)
      expect(result.skipReasons["legacy-unknown"]).toBe(1)
      expect(yield* Effect.promise(() => exists(unknown.legacyMetaPath))).toBe(true)
      expect(yield* Effect.promise(() => exists(unknown.legacyLogPath))).toBe(true)
      expect(yield* Effect.promise(() => exists(terminal.legacyMetaPath))).toBe(false)
      expect(yield* Effect.promise(() => exists(terminal.legacyLogPath))).toBe(false)
    }),
  )

  it.live("skips duplicate, partial, malformed, oversized, mismatched, symlink, and hardlink artifacts", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const duplicateID = uniqueID("duplicate")
      const duplicate = yield* Effect.promise(async () => {
        const nested = await seed(duplicateID)
        await seed(duplicateID, { legacy: true })
        return nested
      })
      const metadataOnly = yield* Effect.promise(() => seed(uniqueID("metadata_only"), { log: false }))
      const logOnly = yield* Effect.promise(() => seed(uniqueID("log_only"), { metadata: false }))
      const malformed = yield* Effect.promise(() => seed(uniqueID("malformed"), { metadata: "{" }))
      const malformedName = path.join(TRUNCATION_DIR, `job_bad.name-${uniqueID("name")}.json`)
      markFile(malformedName)
      yield* Effect.promise(() => nodeFs.writeFile(malformedName, "{}"))
      const oversized = yield* Effect.promise(() => seed(uniqueID("oversize")))
      yield* Effect.promise(() => nodeFs.writeFile(oversized.metaPath, "x".repeat(64 * 1024 + 1)))
      const mismatchID = uniqueID("mismatch")
      const mismatch = yield* Effect.promise(() => seed(mismatchID, { metadata: terminalMetadata(uniqueID("other")) }))
      const symlinkID = uniqueID("symlink")
      const symlinkPaths = artifactPaths(symlinkID)
      const symlinkTarget = path.join(TRUNCATION_DIR, `.target-${symlinkID}.json`)
      markFile(symlinkPaths.logPath, symlinkPaths.metaPath, symlinkTarget)
      yield* Effect.promise(async () => {
        await nodeFs.mkdir(path.dirname(symlinkPaths.metaPath), { recursive: true })
        await nodeFs.writeFile(symlinkPaths.logPath, "output")
        await nodeFs.writeFile(symlinkTarget, JSON.stringify(terminalMetadata(symlinkID)))
        await nodeFs.symlink(symlinkTarget, symlinkPaths.metaPath, "file")
      })
      const hardlinkID = uniqueID("hardlink")
      const hardlinkPaths = artifactPaths(hardlinkID)
      const hardlinkTarget = path.join(TRUNCATION_DIR, `.target-${hardlinkID}.json`)
      markFile(hardlinkPaths.logPath, hardlinkPaths.metaPath, hardlinkTarget)
      yield* Effect.promise(async () => {
        await nodeFs.mkdir(path.dirname(hardlinkPaths.metaPath), { recursive: true })
        await nodeFs.writeFile(hardlinkPaths.logPath, "output")
        await nodeFs.writeFile(hardlinkTarget, JSON.stringify(terminalMetadata(hardlinkID)))
        await nodeFs.link(hardlinkTarget, hardlinkPaths.metaPath)
      })

      const result = yield* cleanupJobArtifacts(fs, Date.now(), 60_000)
      expect(result.removed).toBe(0)
      expect(result.skipReasons.duplicate).toBe(1)
      expect(result.skipReasons.partial).toBe(2)
      expect(result.skipReasons.malformed).toBe(1)
      expect(result.skipReasons["malformed-name"]).toBe(1)
      expect(result.skipReasons.oversize).toBe(1)
      expect(result.skipReasons["path-mismatch"]).toBe(1)
      expect(result.skipReasons.symlink).toBe(1)
      expect(result.skipReasons.hardlink).toBe(1)
      for (const file of [
        duplicate.metaPath,
        duplicate.legacyMetaPath,
        metadataOnly.metaPath,
        logOnly.logPath,
        malformed.metaPath,
        malformedName,
        oversized.metaPath,
        mismatch.metaPath,
        symlinkPaths.metaPath,
        symlinkTarget,
        hardlinkPaths.metaPath,
        hardlinkTarget,
      ]) {
        expect(yield* Effect.promise(() => exists(file))).toBe(true)
      }
    }),
  )

  it.live("resumes deleting tombstones after the log is already absent", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("tombstone")
      const paths = yield* Effect.promise(() =>
        seed(id, { log: false, metadata: terminalMetadata(id, { state: "deleting", terminalAt: 1 }) }),
      )
      const result = yield* cleanupJobArtifacts(fs, Date.now(), 60_000)
      expect(result.removed).toBe(1)
      expect(result.removedLogs).toBe(0)
      expect(result.removedMetadata).toBe(1)
      expect(yield* Effect.promise(() => exists(paths.metaPath))).toBe(false)
    }),
  )

  it.live("treats foo and job_foo as one artifact and lock identity", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("alias")
      const prepared = yield* prepareJobArtifacts(fs, id, { startedAt: 1 })
      markFile(prepared.paths.logPath, prepared.paths.metaPath)
      const collision = yield* Effect.exit(prepareJobArtifacts(fs, `job_${id}`, { startedAt: 2 }))
      expect(Exit.isFailure(collision)).toBe(true)
      expect(yield* readJobArtifact(fs, `job_${id}`)).toEqual(yield* readJobArtifact(fs, id))
      yield* finalizeJobArtifacts(fs, prepared.paths, prepared.metadata, { status: "completed", at: 1 })
      const lease = yield* acquireJobArtifactLease(id)
      try {
        const held = yield* cleanupJobArtifacts(fs, Date.now(), 60_000)
        expect(held.skipReasons.held).toBe(1)
        expect(held.removed).toBe(0)
      } finally {
        yield* Effect.promise(() => lease.release())
      }
      const removed = yield* cleanupJobArtifacts(fs, Date.now(), 60_000)
      expect(removed.removed).toBe(1)
    }),
  )

  it.live("keeps metadata atomically readable during repeated replacements", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const id = uniqueID("atomic")
      const prepared = yield* prepareJobArtifacts(fs, id, { startedAt: 1 })
      markFile(prepared.paths.logPath, prepared.paths.metaPath)
      let reads = 0
      const writer = Effect.gen(function* () {
        for (let index = 0; index < 80; index++) {
          yield* writeJobArtifactMetadata(fs, prepared.paths, {
            ...prepared.metadata,
            state: index % 2 === 0 ? "active" : "completed",
            terminalAt: index,
          })
        }
      })
      const reader = Effect.gen(function* () {
        for (let index = 0; index < 160; index++) {
          const metadata = yield* readJobArtifactFile(fs, prepared.paths.metaPath)
          expect(metadata.formatVersion).toBe(1)
          expect(metadata.state === "active" || metadata.state === "completed").toBe(true)
          reads++
        }
      })
      yield* Effect.all([writer, reader] as const, { concurrency: "unbounded" })
      expect(reads).toBe(160)
      const names = yield* Effect.promise(() => nodeFs.readdir(path.dirname(prepared.paths.metaPath)))
      expect(names.filter((name) => name.startsWith(".job-artifact-") && name.endsWith(".tmp"))).toEqual([])
    }),
  )

  test("honors a foreign process lease and removes artifacts after release", async () => {
      const fs = await Effect.runPromise(FSUtil.Service.pipe(Effect.provide(layer)))
      const id = uniqueID("foreign")
      const paths = await seed(id)
      const ready = path.join(TRUNCATION_DIR, `.ready-${id}`)
      const release = path.join(TRUNCATION_DIR, `.release-${id}`)
      markFile(ready, release)
      const moduleURL = pathToFileURL(path.resolve(import.meta.dir, "../../src/background/job-artifacts.ts")).href
      const script = `
import * as nodeFs from "fs/promises"
import { Effect } from "effect"
import { JobArtifacts } from ${JSON.stringify(moduleURL)}
const lease = await Effect.runPromise(JobArtifacts.acquireJobArtifactLease(process.env.JOB_ARTIFACT_TEST_ID))
await nodeFs.writeFile(process.env.JOB_ARTIFACT_TEST_READY, "ready")
while (true) {
  try {
    await nodeFs.access(process.env.JOB_ARTIFACT_TEST_RELEASE)
    break
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 20))
}
await lease.release()
`
      const child = spawn(process.execPath, ["-e", script], {
        cwd: path.resolve(import.meta.dir, "../.."),
        env: {
          ...process.env,
          JOB_ARTIFACT_TEST_ID: id,
          JOB_ARTIFACT_TEST_READY: ready,
          JOB_ARTIFACT_TEST_RELEASE: release,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stderr = ""
      child.stderr?.on("data", (chunk) => {
        stderr += chunk.toString()
      })
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
      try {
        await waitForFile(ready)
        const held = await Effect.runPromise(cleanupJobArtifacts(fs, Date.now(), 60_000))
        expect(held.removed).toBe(0)
        expect(held.skipReasons.held).toBe(1)
        expect(await exists(paths.metaPath)).toBe(true)
      } finally {
        await nodeFs.writeFile(release, "release").catch(() => undefined)
        const exited = await Promise.race([
          closed.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
        ])
        if (!exited && child.exitCode === null) child.kill()
        await closed
      }
      expect(stderr).toBe("")
      const removed = await Effect.runPromise(cleanupJobArtifacts(fs, Date.now(), 60_000))
      expect(removed.removed).toBe(1)
  }, 15_000)
})
