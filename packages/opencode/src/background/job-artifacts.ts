import { randomUUID } from "crypto"
import { constants, type Stats } from "fs"
import * as nodeFs from "fs/promises"
import path from "path"
import { Effect, Schedule } from "effect"
import { PlatformError } from "effect/PlatformError"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Flock } from "@opencode-ai/core/util/flock"
import { JOB_SUBDIR, jobFileStem, jobLogPath, jobLogPathLegacy, jobMetaPath, jobMetaPathLegacy } from "@/background/shell-jobs"
import { TRUNCATION_DIR } from "@/tool/truncation-dir"

const MAX_METADATA_BYTES = 64 * 1024
const MAX_DIRECTORY_ENTRIES = 4096
const LEGACY_DIRECTORY = TRUNCATION_DIR
const NESTED_DIRECTORY = path.join(TRUNCATION_DIR, JOB_SUBDIR)
const ARTIFACT_DIRECTORIES = [LEGACY_DIRECTORY, NESTED_DIRECTORY] as const

export type JobArtifactPaths = {
  stem: string
  logPath: string
  metaPath: string
  legacyLogPath: string
  legacyMetaPath: string
}

export type JobArtifactState = "active" | "completed" | "error" | "cancelled" | "deleting" | "unknown"

export type JobArtifactMetadata = Record<string, unknown> & {
  formatVersion?: 1
  state: JobArtifactState
  id?: unknown
  command?: unknown
  shell?: unknown
  cwd?: unknown
  startedAt?: unknown
  kind?: unknown
  delivery?: unknown
  description?: unknown
  timeoutMs?: unknown
  ownerSessionID?: unknown
  notify?: unknown
  terminalAt?: unknown
  exitCode?: unknown
  error?: unknown
}

export type JobArtifactTerminal = {
  status: "completed" | "error" | "cancelled"
  at: number
  exitCode?: number
  error?: string
}

export type JobArtifactRead = {
  metadata: JobArtifactMetadata
  logPath: string
}

export type JobArtifactCleanupSkipReason =
  | "active"
  | "changed"
  | "delete-failed"
  | "duplicate"
  | "hardlink"
  | "held"
  | "legacy-unknown"
  | "malformed"
  | "malformed-name"
  | "missing"
  | "oversize"
  | "partial"
  | "path-mismatch"
  | "recent-terminal"
  | "scan-limit"
  | "symlink"
  | "symlink-directory"
  | "uncertain-lock"
  | "unknown-type"
  | "unsupported-format"
  | "io-error"

export type JobArtifactCleanupResult = {
  removed: number
  removedLogs: number
  removedMetadata: number
  skipped: number
  skipReasons: Record<JobArtifactCleanupSkipReason, number>
}

type ArtifactErrorReason =
  | "changed"
  | "exists"
  | "hardlink"
  | "invalid-id"
  | "io"
  | "malformed"
  | "missing"
  | "oversize"
  | "path-mismatch"
  | "scan-limit"
  | "symlink"
  | "unknown-type"
  | "unsafe-directory"
  | "unsupported-format"

class ArtifactError extends Error {
  constructor(
    readonly reason: ArtifactErrorReason,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = "JobArtifactError"
  }
}

type ArtifactLocation = "legacy" | "nested"

type ScanEntry = {
  file: string
  kind: "log" | "metadata"
  location: ArtifactLocation
  info?: Stats
  issue?: "changed" | "hardlink" | "missing" | "symlink" | "unknown-type"
}

type ScanGroup = {
  stem: string
  entries: ScanEntry[]
}

type CleanupScan = {
  groups: ScanGroup[]
  skipped: JobArtifactCleanupSkipReason[]
}

type CleanupOutcome = {
  removed: boolean
  removedLogs: number
  removedMetadata: number
  skip?: JobArtifactCleanupSkipReason
}

const skipReasonNames: JobArtifactCleanupSkipReason[] = [
  "active",
  "changed",
  "delete-failed",
  "duplicate",
  "hardlink",
  "held",
  "legacy-unknown",
  "malformed",
  "malformed-name",
  "missing",
  "oversize",
  "partial",
  "path-mismatch",
  "recent-terminal",
  "scan-limit",
  "symlink",
  "symlink-directory",
  "uncertain-lock",
  "unknown-type",
  "unsupported-format",
  "io-error",
]

function emptySkipReasons(): Record<JobArtifactCleanupSkipReason, number> {
  return Object.fromEntries(skipReasonNames.map((reason) => [reason, 0])) as Record<JobArtifactCleanupSkipReason, number>
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}

function canonicalKey(stem: string): string {
  return process.platform === "win32" ? stem.toLowerCase() : stem
}

function validStem(stem: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(stem) && Buffer.byteLength(stem, "utf8") <= 128
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  const code = error.code
  return typeof code === "string" ? code : undefined
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function typedErrors<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | Error, R> {
  return effect.pipe(Effect.catchDefect((defect) => Effect.fail(asError(defect))))
}

function typedEffectFn<Args extends unknown[], A, E, R>(
  fn: (...args: Args) => Effect.Effect<A, E, R>,
): (...args: Args) => Effect.Effect<A, E | Error, R> {
  return (...args) => fn(...args).pipe(typedErrors)
}

function nodeOperation<A>(label: string, run: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof ArtifactError ? cause : new ArtifactError("io", `${label}: ${cause instanceof Error ? cause.message : String(cause)}`, cause),
  })
}

async function lstatOptionalNode(file: string): Promise<Stats | undefined> {
  try {
    return await nodeFs.lstat(file)
  } catch (cause) {
    const code = errorCode(cause)
    if (code === "ENOENT" || code === "ENOTDIR") return undefined
    throw cause
  }
}

async function unlinkOptionalNode(file: string): Promise<boolean> {
  try {
    await nodeFs.unlink(file)
    return true
  } catch (cause) {
    const code = errorCode(cause)
    if (code === "ENOENT" || code === "ENOTDIR") return false
    throw cause
  }
}

function assertRealDirectory(info: Stats | undefined, directory: string): asserts info is Stats {
  if (!info) throw new ArtifactError("missing", `Job artifact directory is missing: ${directory}`)
  if (info.isSymbolicLink()) throw new ArtifactError("symlink", `Job artifact directory is a symlink: ${directory}`)
  if (!info.isDirectory()) throw new ArtifactError("unsafe-directory", `Job artifact path is not a directory: ${directory}`)
}

async function ensureRealDirectoryNode(directory: string): Promise<void> {
  const before = await lstatOptionalNode(directory)
  if (before) {
    assertRealDirectory(before, directory)
    return
  }

  try {
    await nodeFs.mkdir(directory, { mode: 0o700 })
  } catch (cause) {
    if (errorCode(cause) !== "EEXIST") throw cause
  }

  assertRealDirectory(await lstatOptionalNode(directory), directory)
}

function assertRegularFile(info: Stats | undefined, file: string): asserts info is Stats {
  if (!info) throw new ArtifactError("missing", `Job artifact file is missing: ${file}`)
  if (info.isSymbolicLink()) throw new ArtifactError("symlink", `Job artifact file is a symlink: ${file}`)
  if (!info.isFile()) throw new ArtifactError("unknown-type", `Job artifact path is not a regular file: ${file}`)
  if (info.nlink !== 1) throw new ArtifactError("hardlink", `Job artifact file has multiple hardlinks: ${file}`)
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.nlink === right.nlink
}

function pathsForStem(stem: string): JobArtifactPaths {
  return {
    stem,
    logPath: path.join(NESTED_DIRECTORY, `job_${stem}.log`),
    metaPath: path.join(NESTED_DIRECTORY, `job_${stem}.json`),
    legacyLogPath: path.join(LEGACY_DIRECTORY, `job_${stem}.log`),
    legacyMetaPath: path.join(LEGACY_DIRECTORY, `job_${stem}.json`),
  }
}

function validatedPaths(paths: JobArtifactPaths): JobArtifactPaths {
  if (!paths || typeof paths !== "object" || !validStem(paths.stem)) throw new ArtifactError("invalid-id", "Invalid job artifact stem")
  const expected = pathsForStem(paths.stem)
  if (
    !samePath(paths.logPath, expected.logPath) ||
    !samePath(paths.metaPath, expected.metaPath) ||
    !samePath(paths.legacyLogPath, expected.legacyLogPath) ||
    !samePath(paths.legacyMetaPath, expected.legacyMetaPath)
  ) {
    throw new ArtifactError("path-mismatch", "Job artifact paths do not match their canonical stem")
  }
  return expected
}

function parseArtifactFilename(name: string, kind: "log" | "metadata"): string | undefined {
  const suffix = kind === "metadata" ? ".json" : ".log"
  if (!name.startsWith("job_") || !name.endsWith(suffix)) return undefined
  const stem = name.slice("job_".length, -suffix.length)
  return validStem(stem) ? stem : undefined
}

function artifactLocation(file: string): { location: ArtifactLocation; stem: string } | undefined {
  const directory = path.dirname(file)
  const name = path.basename(file)
  const stem = parseArtifactFilename(name, "metadata")
  if (!stem) return undefined
  if (samePath(directory, LEGACY_DIRECTORY)) return { location: "legacy", stem }
  if (samePath(directory, NESTED_DIRECTORY)) return { location: "nested", stem }
  return undefined
}

function validateMetadataIdentity(raw: Record<string, unknown>, stem: string): void {
  if (!("id" in raw)) return
  if (typeof raw.id !== "string" || !validJobID(raw.id) || canonicalKey(jobFileStem(raw.id)) !== canonicalKey(stem)) {
    throw new ArtifactError("path-mismatch", `Job artifact metadata id does not match filename stem: ${stem}`)
  }
}

function isArtifactState(value: unknown): value is Exclude<JobArtifactState, "unknown"> {
  return value === "active" || value === "completed" || value === "error" || value === "cancelled" || value === "deleting"
}

function decodeMetadata(text: string, stem: string, location: ArtifactLocation): JobArtifactMetadata {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (cause) {
    throw new ArtifactError("malformed", `Job artifact metadata is invalid JSON: ${stem}`, cause)
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ArtifactError("malformed", `Job artifact metadata is not an object: ${stem}`)
  }

  const raw = value as Record<string, unknown>
  validateMetadataIdentity(raw, stem)
  if (raw.formatVersion !== undefined && raw.formatVersion !== 1) {
    throw new ArtifactError("unsupported-format", `Job artifact metadata has an unsupported format: ${stem}`)
  }
  if (raw.state !== undefined && !isArtifactState(raw.state)) {
    throw new ArtifactError("malformed", `Job artifact metadata has an invalid state: ${stem}`)
  }

  if (location === "legacy") {
    const state = raw.formatVersion === 1 && isArtifactState(raw.state) ? raw.state : "unknown"
    return { ...raw, state }
  }

  if (raw.formatVersion !== 1) throw new ArtifactError("unsupported-format", `Job artifact metadata has no supported format: ${stem}`)
  if (!isArtifactState(raw.state)) throw new ArtifactError("malformed", `Job artifact metadata has no state: ${stem}`)
  return { ...raw, formatVersion: 1, state: raw.state }
}

const readBoundedRegularEffect = Effect.fn("JobArtifacts.readBoundedRegular")(function* (file: string) {
  const before = yield* nodeOperation("lstat", () => lstatOptionalNode(file))
  if (!before) return undefined
  assertRegularFile(before, file)
  if (before.size > MAX_METADATA_BYTES) throw new ArtifactError("oversize", `Job artifact metadata exceeds 64 KiB: ${file}`)

  const read = yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => nodeFs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)),
      catch: (cause) => new ArtifactError("io", `Unable to open job artifact metadata: ${file}`, cause),
    }),
    (handle) =>
      Effect.gen(function* () {
        const opened = yield* Effect.tryPromise({
          try: () => handle.stat(),
          catch: (cause) => new ArtifactError("io", `Unable to inspect job artifact metadata: ${file}`, cause),
        })
        assertRegularFile(opened, file)
        if (opened.size > MAX_METADATA_BYTES) throw new ArtifactError("oversize", `Job artifact metadata exceeds 64 KiB: ${file}`)
        const bytes = yield* Effect.tryPromise({
          try: () => handle.readFile(),
          catch: (cause) => new ArtifactError("io", `Unable to read job artifact metadata: ${file}`, cause),
        })
        if (bytes.byteLength > MAX_METADATA_BYTES) throw new ArtifactError("oversize", `Job artifact metadata exceeds 64 KiB: ${file}`)
        const after = yield* Effect.tryPromise({
          try: () => handle.stat(),
          catch: (cause) => new ArtifactError("io", `Unable to recheck job artifact metadata: ${file}`, cause),
        })
        if (!sameFile(opened, after)) throw new ArtifactError("changed", `Job artifact metadata changed while reading: ${file}`)
        return bytes.toString("utf8")
      }),
    (handle) => Effect.promise(() => handle.close()).pipe(Effect.ignore),
  )
  return read
})

function platformNotFound(error: FSUtil.Error): boolean {
  return error instanceof PlatformError && error.reason._tag === "NotFound"
}

function lockKey(stem: string): string {
  return `job-artifacts:v1:${canonicalKey(stem)}`
}

export function validJobID(id: string): boolean {
  return typeof id === "string" && id.length > 0 && validStem(id) && jobFileStem(id).length > 0 && Buffer.byteLength(id, "utf8") <= 128
}

export function artifactPaths(id: string): JobArtifactPaths {
  if (!validJobID(id)) throw new ArtifactError("invalid-id", `Invalid job id: ${String(id)}`)
  return {
    stem: jobFileStem(id),
    logPath: jobLogPath(id),
    metaPath: jobMetaPath(id),
    legacyLogPath: jobLogPathLegacy(id),
    legacyMetaPath: jobMetaPathLegacy(id),
  }
}

export const acquireJobArtifactLease = typedEffectFn(Effect.fn("JobArtifacts.acquireJobArtifactLease")(function* (id: string, signal?: AbortSignal) {
  const paths = artifactPaths(id)
  return yield* Effect.tryPromise({
    try: async (fiberSignal) => {
      if (!signal) return await Flock.acquire(lockKey(paths.stem), { signal: fiberSignal, protectLiveProcess: true })
      signal.throwIfAborted()
      fiberSignal.throwIfAborted()
      const controller = new AbortController()
      const abortCaller = () => controller.abort(signal.reason)
      const abortFiber = () => controller.abort(fiberSignal.reason)
      signal.addEventListener("abort", abortCaller, { once: true })
      fiberSignal.addEventListener("abort", abortFiber, { once: true })
      try {
        return await Flock.acquire(lockKey(paths.stem), { signal: controller.signal, protectLiveProcess: true })
      } finally {
        signal.removeEventListener("abort", abortCaller)
        fiberSignal.removeEventListener("abort", abortFiber)
      }
    },
    catch: (cause) => new ArtifactError("io", `Unable to acquire job artifact lease: ${asError(cause).message}`, cause),
  })
}))

export const writeJobArtifactMetadata = typedEffectFn(Effect.fn("JobArtifacts.writeJobArtifactMetadata")(function* (
  fs: FSUtil.Interface,
  paths: JobArtifactPaths,
  metadata: JobArtifactMetadata,
) {
  const canonical = validatedPaths(paths)
  validateMetadataIdentity(metadata, canonical.stem)
  assertRealDirectory(yield* nodeOperation("lstat", () => lstatOptionalNode(path.dirname(canonical.metaPath))), path.dirname(canonical.metaPath))
  const existing = yield* nodeOperation("lstat", () => lstatOptionalNode(canonical.metaPath))
  if (existing) assertRegularFile(existing, canonical.metaPath)

  const content = yield* Effect.try({
    try: () => `${JSON.stringify(metadata, null, 2)}\n`,
    catch: (cause) => new ArtifactError("malformed", "Job artifact metadata is not serializable", cause),
  })
  const temporary = path.join(path.dirname(canonical.metaPath), `.job-artifact-${process.pid}-${randomUUID()}.tmp`)
  let temporaryCreated = false

  return yield* Effect.gen(function* () {
    yield* fs.writeFileString(temporary, content, { flag: "wx", mode: 0o600 })
    temporaryCreated = true
    yield* fs.rename(temporary, canonical.metaPath).pipe(
      Effect.retry({ times: 20, schedule: Schedule.spaced("20 millis") }),
    )
    temporaryCreated = false
  }).pipe(
    Effect.mapError(asError),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        if (temporaryCreated) yield* nodeOperation("unlink", () => unlinkOptionalNode(temporary)).pipe(Effect.ignore)
        return yield* Effect.failCause(cause)
      }),
    ),
  )
}))

export const prepareJobArtifacts = typedEffectFn(Effect.fn("JobArtifacts.prepareJobArtifacts")(function* (
  fs: FSUtil.Interface,
  id: string,
  init: Record<string, unknown>,
) {
  const paths = artifactPaths(id)
  const files = [paths.logPath, paths.metaPath, paths.legacyLogPath, paths.legacyMetaPath]
  let logCreated = false
  let metadataCreated = false

  return yield* Effect.gen(function* () {
    for (const file of files) {
      const info = yield* nodeOperation("lstat", () => lstatOptionalNode(file))
      if (info) throw new ArtifactError("exists", `Job id "${id}" is already in use (a stale log exists on disk; pick a new id)`)
    }

    yield* nodeOperation("mkdir", () => ensureRealDirectoryNode(LEGACY_DIRECTORY))
    yield* nodeOperation("mkdir", () => ensureRealDirectoryNode(NESTED_DIRECTORY))

    for (const file of files) {
      const info = yield* nodeOperation("lstat", () => lstatOptionalNode(file))
      if (info) throw new ArtifactError("exists", `Job id "${id}" is already in use (a stale log exists on disk; pick a new id)`)
    }

    yield* fs.writeFileString(paths.logPath, "", { flag: "wx", mode: 0o600 })
    logCreated = true

    const metadata: JobArtifactMetadata = {
      ...init,
      id,
      formatVersion: 1,
      state: "active",
      logPath: paths.logPath,
    }
    yield* writeJobArtifactMetadata(fs, paths, metadata)
    metadataCreated = true
    return { paths, metadata }
  }).pipe(
    Effect.mapError(asError),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        if (metadataCreated) yield* nodeOperation("unlink", () => unlinkOptionalNode(paths.metaPath)).pipe(Effect.ignore)
        if (logCreated) yield* nodeOperation("unlink", () => unlinkOptionalNode(paths.logPath)).pipe(Effect.ignore)
        return yield* Effect.failCause(cause)
      }),
    ),
  )
}))

export const finalizeJobArtifacts = Effect.fn("JobArtifacts.finalizeJobArtifacts")(function* (
  fs: FSUtil.Interface,
  paths: JobArtifactPaths,
  metadata: JobArtifactMetadata,
  terminal: JobArtifactTerminal,
) {
  const receipt: JobArtifactMetadata = {
    ...metadata,
    formatVersion: 1,
    state: terminal.status,
    terminalAt: terminal.at,
    ...(terminal.exitCode !== undefined ? { exitCode: terminal.exitCode } : {}),
    ...(terminal.error !== undefined ? { error: terminal.error } : {}),
  }
  yield* writeJobArtifactMetadata(fs, paths, receipt).pipe(
    Effect.catchDefect(() => Effect.void),
    Effect.catch(() => Effect.void),
  )
})

export function logPathForMetaFile(file: string): string | undefined {
  const meta = parseArtifactFilename(path.basename(file), "metadata")
  if (!meta) return undefined
  if (samePath(path.dirname(file), LEGACY_DIRECTORY)) return path.join(LEGACY_DIRECTORY, `job_${meta}.log`)
  if (samePath(path.dirname(file), NESTED_DIRECTORY)) return path.join(NESTED_DIRECTORY, `job_${meta}.log`)
  return undefined
}

export const readJobArtifactFile = typedEffectFn(Effect.fn("JobArtifacts.readJobArtifactFile")(function* (fs: FSUtil.Interface, file: string) {
  const location = artifactLocation(file)
  if (!location) throw new ArtifactError("path-mismatch", `Job artifact metadata path is not canonical: ${file}`)
  const directory = path.dirname(file)
  assertRealDirectory(yield* nodeOperation("lstat", () => lstatOptionalNode(directory)), directory)
  const text = yield* readBoundedRegularEffect(file)
  if (text === undefined) throw new ArtifactError("missing", `Job artifact metadata is missing: ${file}`)
  return decodeMetadata(text, location.stem, location.location)
}))

export const readJobArtifact = typedEffectFn(Effect.fn("JobArtifacts.readJobArtifact")(function* (fs: FSUtil.Interface, id: string) {
  const paths = artifactPaths(id)
  const candidates = [
    { location: "nested" as const, metaPath: paths.metaPath, logPath: paths.logPath },
    { location: "legacy" as const, metaPath: paths.legacyMetaPath, logPath: paths.legacyLogPath },
  ]

  for (const candidate of candidates) {
    const metaInfo = yield* nodeOperation("lstat", () => lstatOptionalNode(candidate.metaPath))
    if (!metaInfo) continue
    const metadata = yield* readJobArtifactFile(fs, candidate.metaPath)
    if (metadata.state === "deleting") return undefined
    const logInfo = yield* nodeOperation("lstat", () => lstatOptionalNode(candidate.logPath))
    if (!logInfo) return { metadata, logPath: candidate.logPath }
    assertRegularFile(logInfo, candidate.logPath)
    return { metadata, logPath: candidate.logPath }
  }

  return undefined
}))

export const MAX_JOB_LOG_PAGE_BYTES = 32 * 1024
export const MAX_JOB_LOG_LINE_SCAN_BYTES = 8 * 1024 * 1024

type LogPage =
  | { state: "missing" }
  | { state: "past-end" | "scan-limit"; snapshotBytes: number }
  | { state: "ok"; text: string; startByteOffset: number; endByteOffset: number; snapshotBytes: number; more: boolean; lossy: boolean }

// A byte cursor can resume in the middle of a long line without reading the
// entire log or discarding its suffix. Never split a valid UTF-8 code point.
function utf8PageEnd(bytes: Buffer, end: number): number {
  let lead = end - 1
  while (lead >= 0 && end - lead <= 3 && (bytes[lead]! & 0xc0) === 0x80) lead--
  if (lead < 0) return end
  const value = bytes[lead]!
  const width = value >= 0xc2 && value <= 0xdf ? 2 : value >= 0xe0 && value <= 0xef ? 3 : value >= 0xf0 && value <= 0xf4 ? 4 : 1
  return width > end - lead ? lead : end
}

/** Read only a canonical job log, with bounded memory and seek/scan work. */
export function readJobLogPage(
  id: string,
  logPath: string,
  options: { offset?: number; byteOffset?: number; limit?: number; maxBytes?: number; signal?: AbortSignal },
): Effect.Effect<LogPage, Error> {
  return Effect.tryPromise({
    try: async (fiberSignal) => {
      const checkAbort = () => {
        fiberSignal.throwIfAborted()
        options.signal?.throwIfAborted()
      }
      checkAbort()
      const paths = artifactPaths(id)
      const canonical = [paths.logPath, paths.legacyLogPath].find((file) => samePath(file, logPath))
      if (!canonical) throw new ArtifactError("path-mismatch", "Job log path does not match its canonical id")
      if (options.offset !== undefined && options.byteOffset !== undefined) throw new Error("read accepts either offset (lines) or byteOffset, not both")
      const offset = Math.max(1, options.offset ?? 1)
      const limit = Math.min(2000, options.limit ?? 2000)
      const maxBytes = Math.min(MAX_JOB_LOG_PAGE_BYTES, options.maxBytes ?? MAX_JOB_LOG_PAGE_BYTES)
      const start = options.byteOffset ?? 0
      if (![offset, limit, maxBytes, start].every(Number.isSafeInteger) || limit < 1 || maxBytes < 4 || start < 0) {
        throw new Error("Job log offsets and limits must be safe integers; maxBytes must be at least 4")
      }
      const directory = path.dirname(canonical)
      const dirInfo = await lstatOptionalNode(directory)
      if (!dirInfo) return { state: "missing" }
      assertRealDirectory(dirInfo, directory)
      const before = await lstatOptionalNode(canonical)
      if (!before) return { state: "missing" }
      assertRegularFile(before, canonical)
      const handle = await nodeFs.open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const opened = await handle.stat()
        assertRegularFile(opened, canonical)
        if (before.dev !== opened.dev || before.ino !== opened.ino) throw new ArtifactError("changed", "Job log changed before it was opened")
        const snapshotBytes = opened.size
        let position = start
        if (options.byteOffset === undefined && offset > 1) {
          let line = 1
          const scratch = Buffer.allocUnsafe(MAX_JOB_LOG_PAGE_BYTES)
          const scanEnd = Math.min(snapshotBytes, MAX_JOB_LOG_LINE_SCAN_BYTES)
          while (position < scanEnd && line < offset) {
            checkAbort()
            const { bytesRead } = await handle.read(scratch, 0, Math.min(scratch.length, scanEnd - position), position)
            if (!bytesRead) throw new ArtifactError("changed", "Job log shrank during line seek")
            let i = 0
            for (; i < bytesRead && line < offset; i++) if (scratch[i] === 10) line++
            position += i
          }
          if (line < offset) return { state: scanEnd < snapshotBytes ? "scan-limit" : "past-end", snapshotBytes }
        }
        if (position > snapshotBytes) return { state: "past-end", snapshotBytes }
        const buffer = Buffer.allocUnsafe(Math.min(maxBytes, snapshotBytes - position))
        let size = 0
        while (size < buffer.length) {
          checkAbort()
          const { bytesRead } = await handle.read(buffer, size, buffer.length - size, position + size)
          if (!bytesRead) throw new ArtifactError("changed", "Job log shrank during page read")
          size += bytesRead
        }
        let lines = 0
        let end = 0
        for (; end < size && lines < limit; end++) if (buffer[end] === 10) lines++
        if (position + end < snapshotBytes) end = utf8PageEnd(buffer, end)
        const after = await handle.stat()
        assertRegularFile(after, canonical)
        if (after.size < snapshotBytes) throw new ArtifactError("changed", "Job log shrank during page read")
        checkAbort()
        const bytes = buffer.subarray(0, end)
        const text = bytes.toString("utf8")
        return {
          state: "ok", text, startByteOffset: position, endByteOffset: position + end,
          snapshotBytes, more: position + end < snapshotBytes,
          lossy: !Buffer.from(text, "utf8").equals(bytes),
        }
      } finally {
        await handle.close()
      }
    },
    catch: asError,
  })
}

export const listJobArtifactFiles = typedEffectFn(Effect.fn("JobArtifacts.listJobArtifactFiles")(function* (fs: FSUtil.Interface) {
  const files: string[] = []
  for (const directory of ARTIFACT_DIRECTORIES) {
    const info = yield* nodeOperation("lstat", () => lstatOptionalNode(directory))
    if (!info || info.isSymbolicLink() || !info.isDirectory()) continue
    const names = yield* fs.readDirectory(directory).pipe(
      Effect.catchIf(platformNotFound, () => Effect.succeed([])),
      Effect.mapError((cause) => new ArtifactError("io", `Unable to scan job artifact directory: ${directory}`, cause)),
    )
    if (names.length > MAX_DIRECTORY_ENTRIES) throw new ArtifactError("scan-limit", `Job artifact directory scan is too large: ${directory}`)
    names.sort(compareText)
    for (const name of names) {
      if (!parseArtifactFilename(name, "metadata")) continue
      const file = path.join(directory, name)
      const fileInfo = yield* nodeOperation("lstat", () => lstatOptionalNode(file))
      if (fileInfo?.isFile() && !fileInfo.isSymbolicLink()) files.push(file)
    }
  }
  return files.sort(compareText)
}))

function scanIssue(info: Stats | undefined): ScanEntry["issue"] {
  if (!info) return "missing"
  if (info.isSymbolicLink()) return "symlink"
  if (!info.isFile()) return "unknown-type"
  if (info.nlink !== 1) return "hardlink"
  return undefined
}

function metadataSkipReason(error: unknown, entry: ScanEntry): JobArtifactCleanupSkipReason {
  if (entry.info && entry.info.size > MAX_METADATA_BYTES) return "oversize"
  if (error instanceof ArtifactError) {
    if (error.reason === "oversize") return "oversize"
    if (error.reason === "path-mismatch") return "path-mismatch"
    if (error.reason === "unsupported-format") return "unsupported-format"
    if (error.reason === "symlink") return "symlink"
    if (error.reason === "hardlink") return "hardlink"
    if (error.reason === "unknown-type") return "unknown-type"
    if (error.reason === "changed" || error.reason === "missing") return "changed"
  }
  return "malformed"
}

async function scanCleanupGroups(fs: FSUtil.Interface): Promise<CleanupScan> {
  const groups = new Map<string, ScanGroup>()
  const skipped: JobArtifactCleanupSkipReason[] = []
  for (const directory of ARTIFACT_DIRECTORIES) {
    const location: ArtifactLocation = directory === LEGACY_DIRECTORY ? "legacy" : "nested"
    const info = await lstatOptionalNode(directory)
    if (!info) continue
    if (info.isSymbolicLink()) {
      skipped.push("symlink-directory")
      continue
    }
    if (!info.isDirectory()) {
      skipped.push("unknown-type")
      continue
    }
    const names = await Effect.runPromise(fs.readDirectory(directory))
    if (names.length > MAX_DIRECTORY_ENTRIES) throw new ArtifactError("scan-limit", `Job artifact directory scan is too large: ${directory}`)
    names.sort(compareText)
    for (const name of names) {
      const metadataStem = parseArtifactFilename(name, "metadata")
      const logStem = parseArtifactFilename(name, "log")
      if (!metadataStem && !logStem) {
        if ((name.startsWith("job_") && name.endsWith(".json")) || (name.startsWith("job_") && name.endsWith(".log"))) {
          skipped.push("malformed-name")
        }
        continue
      }
      const stem = metadataStem ?? logStem!
      const kind = metadataStem ? "metadata" : "log"
      const file = path.join(directory, name)
      const fileInfo = await lstatOptionalNode(file)
      const key = canonicalKey(stem)
      let group = groups.get(key)
      if (!group) {
        group = { stem, entries: [] }
        groups.set(key, group)
      }
      group.entries.push({ file, kind, location, info: fileInfo, issue: scanIssue(fileInfo) })
    }
  }
  return { groups: Array.from(groups.values()).sort((left, right) => compareText(left.stem, right.stem)), skipped }
}

function unchangedGroup(group: ScanGroup): boolean {
  const identities = new Set<string>()
  for (const entry of group.entries) {
    const identity = `${entry.location}:${entry.kind}`
    if (identities.has(identity)) return false
    identities.add(identity)
  }
  return new Set(group.entries.map((entry) => entry.location)).size === 1
}

async function revalidateGroup(group: ScanGroup): Promise<boolean> {
  const paths = pathsForStem(group.stem)
  const expected: ScanEntry[] = [
    { file: paths.legacyLogPath, kind: "log", location: "legacy" },
    { file: paths.legacyMetaPath, kind: "metadata", location: "legacy" },
    { file: paths.logPath, kind: "log", location: "nested" },
    { file: paths.metaPath, kind: "metadata", location: "nested" },
  ]

  for (const directory of ARTIFACT_DIRECTORIES) {
    const info = await lstatOptionalNode(directory)
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return false
  }

  for (const target of expected) {
    const before = group.entries.find((entry) => entry.file === target.file)
    const after = await lstatOptionalNode(target.file)
    if (!before) {
      if (after) return false
      continue
    }
    if (!before.info || !after || !sameFile(before.info, after)) return false
  }
  return true
}

function terminalAgeValid(metadata: JobArtifactMetadata): metadata is JobArtifactMetadata & { terminalAt: number } {
  return typeof metadata.terminalAt === "number" && Number.isSafeInteger(metadata.terminalAt) && metadata.terminalAt >= 0
}

async function cleanupGroup(fs: FSUtil.Interface, group: ScanGroup, nowMs: number, retentionMs: number): Promise<CleanupOutcome> {
  const issue = group.entries.find((entry) => entry.issue)?.issue
  if (issue === "symlink") return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "symlink" }
  if (issue === "hardlink") return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "hardlink" }
  if (issue === "unknown-type") return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "unknown-type" }
  if (issue === "missing" || issue === "changed") return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "changed" }
  if (!unchangedGroup(group)) return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "duplicate" }

  const metadataEntry = group.entries.find((entry) => entry.kind === "metadata")
  const logEntries = group.entries.filter((entry) => entry.kind === "log")
  if (!metadataEntry) return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "partial" }
  if (logEntries.length > 1) return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "duplicate" }

  let metadata: JobArtifactMetadata
  try {
    metadata = await Effect.runPromise(readJobArtifactFile(fs, metadataEntry.file))
  } catch (error) {
    return { removed: false, removedLogs: 0, removedMetadata: 0, skip: metadataSkipReason(error, metadataEntry) }
  }

  if (!logEntries.length && metadata.state !== "deleting") {
    return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "partial" }
  }
  if (metadata.formatVersion !== 1) {
    return {
      removed: false,
      removedLogs: 0,
      removedMetadata: 0,
      skip: metadataEntry.location === "legacy" ? "legacy-unknown" : "unsupported-format",
    }
  }
  if (metadata.state === "active") return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "active" }
  if (metadata.state === "unknown") return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "legacy-unknown" }
  if (metadata.state !== "deleting") {
    if (!terminalAgeValid(metadata)) return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "malformed" }
    if (metadata.terminalAt >= nowMs - retentionMs) {
      return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "recent-terminal" }
    }
  }

  let lease: Flock.Lease | undefined
  try {
    lease = await Flock.tryAcquire(lockKey(group.stem), { protectLiveProcess: true })
  } catch {
    return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "uncertain-lock" }
  }
  if (!lease) return { removed: false, removedLogs: 0, removedMetadata: 0, skip: "held" }

  let removedLogs = 0
  let removedMetadata = 0
  try {
    try {
      if (!(await revalidateGroup(group))) return { removed: false, removedLogs, removedMetadata, skip: "changed" }
      const current = await Effect.runPromise(readJobArtifactFile(fs, metadataEntry.file))
      if (JSON.stringify(current) !== JSON.stringify(metadata)) {
        return { removed: false, removedLogs, removedMetadata, skip: "changed" }
      }

      if (metadata.state !== "deleting") {
        await Effect.runPromise(writeJobArtifactMetadata(fs, pathsForStem(group.stem), { ...metadata, state: "deleting" }))
        if (logEntries.length) {
          if (await unlinkOptionalNode(logEntries[0].file)) removedLogs++
        }
      }

      if (await unlinkOptionalNode(metadataEntry.file)) removedMetadata++
      return { removed: true, removedLogs, removedMetadata }
    } catch {
      return { removed: false, removedLogs, removedMetadata, skip: "delete-failed" }
    }
  } finally {
    await lease.release().catch(() => undefined)
  }
}

export const cleanupJobArtifacts = typedEffectFn(Effect.fn("JobArtifacts.cleanupJobArtifacts")(function* (
  fs: FSUtil.Interface,
  nowMs: number,
  retentionMs: number,
) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new ArtifactError("invalid-id", "cleanup nowMs must be a non-negative safe integer")
  if (!Number.isSafeInteger(retentionMs) || retentionMs < 0) {
    throw new ArtifactError("invalid-id", "cleanup retentionMs must be a non-negative safe integer")
  }

  const result: JobArtifactCleanupResult = {
    removed: 0,
    removedLogs: 0,
    removedMetadata: 0,
    skipped: 0,
    skipReasons: emptySkipReasons(),
  }
  const skip = (reason: JobArtifactCleanupSkipReason) => {
    result.skipped++
    result.skipReasons[reason]++
  }

  let scan: CleanupScan
  try {
    scan = yield* nodeOperation("scan", () => scanCleanupGroups(fs))
  } catch (error) {
    skip(error instanceof ArtifactError && error.reason === "scan-limit" ? "scan-limit" : "io-error")
    return result
  }
  for (const reason of scan.skipped) skip(reason)

  for (const group of scan.groups) {
    const outcome = yield* nodeOperation("cleanup", () => cleanupGroup(fs, group, nowMs, retentionMs))
    if (outcome.removed) result.removed++
    result.removedLogs += outcome.removedLogs
    result.removedMetadata += outcome.removedMetadata
    if (outcome.skip) skip(outcome.skip)
  }
  return result
}))

export * as JobArtifacts from "./job-artifacts"
