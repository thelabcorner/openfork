/**
 * Cross-process proof for the V1 exact-turn completion waiter.
 *
 * Two real Bun child processes share one disposable file-backed, WAL-mode
 * SQLite database under the OS temp directory:
 *   - publisher: creates/migrates the DB, commits the admission and the typed
 *     MessageUpdated backlog, then commits the exact terminal assistant.
 *   - waiter: opens the same DB later and runs the real
 *     `makeLiveTurnCompletionSource` + `runTurnCompletionWait` with the
 *     production `DEFAULT_RECONCILE_MS` (250ms).
 *
 * EventV2's durable wake is process-local. The waiter process performs no
 * publish, so its subscription wake must stay at zero; a completion discovered
 * only through the revision-gated reconciliation is genuine cross-process
 * visibility. The test also records the Drizzle `LIMIT` page sizes of the
 * production typed replay, so the >4097-event claim is a real file-backed
 * pagination proof rather than a synthetic in-memory harness.
 *
 * No production DB, Electron/OXP process, sidecar, network, or repo-wide
 * mutation is involved. The temp directory and both children are torn down in
 * every test.
 */
import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DEFAULT_RECONCILE_MS } from "../../src/oxp/session-turn-completion"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")
const PUBLISHER = join(PACKAGE_ROOT, "test", "fixtures", "session-turn-completion-publisher-child.ts")
const WAITER = join(PACKAGE_ROOT, "test", "fixtures", "session-turn-completion-waiter-child.ts")
const MAX_STDOUT_BYTES = 2 * 1024 * 1024
const MAX_STDERR_BYTES = 128 * 1024
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000
const NOISE_EVENTS = 4_200
const PROTOCOL_PREFIX = "@@openfork-exact-waiter@@"

type ChildEvent = { readonly type: string; readonly [key: string]: unknown }

type ChildHandle = {
  readonly label: string
  readonly all: readonly ChildEvent[]
  send(command: string): void
  next(timeoutMs?: number): Promise<ChildEvent>
  exited(): Promise<number>
  stderr(): string
  terminate(): Promise<void>
}

const stderrTail = (text: string) => (text.length > MAX_STDERR_BYTES ? text.slice(-MAX_STDERR_BYTES) : text)

const startChild = (label: string, fixture: string, input: unknown): ChildHandle => {
  const proc = spawn(process.execPath, [fixture, JSON.stringify(input)], {
    cwd: PACKAGE_ROOT,
    stdio: "pipe",
  })
  const stdout = proc.stdout
  const stdin = proc.stdin
  if (!stdout || !stdin) throw new Error(`failed to open stdio for ${label} child`)

  const pending: ChildEvent[] = []
  const all: ChildEvent[] = []
  const waiters: Array<(event: ChildEvent | null) => void> = []
  const stderrChunks: Buffer[] = []
  let stderrBytes = 0
  let stdoutBytes = 0
  let stdoutLog = ""
  let parseFailure: Error | undefined

  const fail = (error: Error) => {
    if (parseFailure === undefined) parseFailure = error
    for (const waiter of waiters.splice(0)) waiter(null)
  }

  let buffer = ""
  stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length
    if (stdoutBytes > MAX_STDOUT_BYTES) {
      fail(new Error(`${label} child exceeded ${MAX_STDOUT_BYTES} stdout bytes`))
      return
    }
    buffer += chunk.toString("utf8")
    for (;;) {
      const index = buffer.indexOf("\n")
      if (index < 0) break
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length === 0) continue
      // SQLite worker / Effect diagnostics may still reach stdout despite the
      // child's LogToStderr service. Only the explicit protocol prefix is JSON;
      // everything else is bounded diagnostic text.
      if (!line.startsWith(PROTOCOL_PREFIX)) {
        if (stdoutLog.length < MAX_STDERR_BYTES) stdoutLog += line + "\n"
        continue
      }
      try {
        const event = JSON.parse(line.slice(PROTOCOL_PREFIX.length)) as ChildEvent
        all.push(event)
        const waiter = waiters.shift()
        if (waiter) waiter(event)
        else pending.push(event)
      } catch {
        fail(new Error(`${label} child emitted malformed protocol stdout: ${line.slice(0, 500)}`))
      }
    }
  })
  stdout.on("end", () => {
    for (const waiter of waiters.splice(0)) waiter(null)
  })

  proc.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return
    const copy = Buffer.from(chunk)
    stderrBytes += copy.length
    stderrChunks.push(copy)
  })

  const stderr = () =>
    stderrTail(
      [
        Buffer.concat(stderrChunks)
          .toString("utf8")
          .split("\n")
          .filter((line) => !line.includes("ChunkDB sealer started") && !line.includes("delta writer is retired"))
          .join("\n"),
        stdoutLog,
      ]
        .filter((text) => text.length > 0)
        .join("\n"),
    )

  const exitCode = new Promise<number>((resolveExit) => proc.on("close", (code) => resolveExit(code ?? 1)))

  const nextLine = () =>
    new Promise<ChildEvent | null>((resolveNext) => {
      if (parseFailure) {
        resolveNext(null)
        return
      }
      const queued = pending.shift()
      if (queued !== undefined) resolveNext(queued)
      else waiters.push(resolveNext)
    })

  const terminate = async () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return
    const closed = new Promise<void>((resolveClosed) => proc.once("close", () => resolveClosed()))
    if (process.platform !== "win32" || !proc.pid) {
      proc.kill()
      await closed
      return
    }
    await new Promise<void>((resolveKill) => {
      const killer = spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" })
      killer.on("close", () => {
        proc.kill()
        resolveKill()
      })
      killer.on("error", () => {
        proc.kill()
        resolveKill()
      })
    })
    await closed
  }

  return {
    label,
    all,
    send: (command) => {
      stdin.write(command + "\n")
    },
    next: (timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) =>
      new Promise<ChildEvent>((resolveNext, rejectNext) => {
        const timer = setTimeout(() => {
          rejectNext(
            new Error(
              `${label} child timed out after ${timeoutMs}ms waiting for stdout` +
                (parseFailure ? `\nparse failure: ${parseFailure.message}` : "") +
                (stderr().length > 0 ? `\nstderr:\n${stderr()}` : ""),
            ),
          )
        }, timeoutMs)
        void nextLine().then((event) => {
          clearTimeout(timer)
          if (event === null) {
            rejectNext(
              new Error(
                `${label} child closed stdout unexpectedly` +
                  (parseFailure ? `\nparse failure: ${parseFailure.message}` : "") +
                  (stderr().length > 0 ? `\nstderr:\n${stderr()}` : ""),
              ),
            )
            return
          }
          resolveNext(event)
        })
      }),
    exited: () => exitCode,
    stderr,
    terminate,
  }
}

const expectEvent = async (
  handle: ChildHandle,
  type: string,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
): Promise<ChildEvent> => {
  const event = await handle.next(timeoutMs)
  if (event.type !== type) {
    throw new Error(
      `${handle.label} child expected ${type}, got ${JSON.stringify(event)}` +
        (handle.stderr().length > 0 ? `\nstderr:\n${handle.stderr()}` : ""),
    )
  }
  return event
}

const makeRoot = async () => {
  const root = await mkdtemp(join(tmpdir(), "openfork-exact-waiter-cross-process-"))
  return { root, db: join(root, "openfork.db") }
}

const removeRoot = async (root: string) => {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(root, { recursive: true, force: true })
      return
    } catch (cause) {
      if (attempt >= 20) throw cause
      await Bun.sleep(100)
    }
  }
}

const samePath = (left: string, right: string) =>
  resolve(left).toLowerCase() === resolve(right).toLowerCase()

const expectWal = async (db: string) => {
  const wal = await stat(`${db}-wal`)
  expect(wal.size).toBeGreaterThan(0)
}

const expectDisposableWal = (ready: ChildEvent, db: string) => {
  expect(ready.role === "publisher" || ready.role === "waiter").toBe(true)
  expect(ready.journalMode).toBe("wal")
  expect(typeof ready.sqliteVersion).toBe("string")
  expect(String(ready.sqliteVersion).length).toBeGreaterThan(0)
  expect(Number(ready.busyTimeout)).toBeGreaterThan(0)
  expect(samePath(String(ready.filename), db)).toBe(true)
  expect(samePath(String(ready.requestedDB), db)).toBe(true)
  expect(typeof ready.pid).toBe("number")
}

const statsOf = (event: ChildEvent) => {
  const stats = event.stats as
    | {
        readonly revisionCalls: number
        readonly eventCalls: number
        readonly wakeCount: number
        readonly publishCalls: number
        readonly subscribed: boolean
        readonly unsubscribed: boolean
        readonly unsubscribeCount: number
        readonly scans: ReadonlyArray<{
          readonly after: number
          readonly until: number
          readonly rows: number
          readonly pages: number
          readonly pageSizes: readonly number[]
          readonly at: number
        }>
        readonly revisionLog: ReadonlyArray<{ readonly at: number; readonly revision: number }>
      }
    | undefined
  if (stats === undefined) throw new Error(`event ${JSON.stringify(event)} has no stats`)
  return stats
}

const exitBoth = async (publisher: ChildHandle, waiter: ChildHandle) => {
  waiter.send("exit")
  publisher.send("exit")
  expect(await waiter.exited()).toBe(0)
  expect(await publisher.exited()).toBe(0)
}

describe("V1 exact-turn completion across two OS processes on one disposable WAL", () => {
  test(
    ">4097 typed-event pagination, 250ms peer fallback, exact completed terminal, writer-lock read",
    async () => {
      const { root, db } = await makeRoot()
      let publisher: ChildHandle | undefined
      let waiter: ChildHandle | undefined
      try {
        publisher = startChild("publisher", PUBLISHER, { db })
        const publisherReady = await expectEvent(publisher, "ready")
        expectDisposableWal(publisherReady, db)

        publisher.send("admission")
        const admission = await expectEvent(publisher, "admission")
        expect(admission.journalMode).toBe("wal")
        expect(typeof admission.seq).toBe("number")

        publisher.send(`noise ${NOISE_EVENTS}`)
        const noise = await expectEvent(publisher, "noise", 120_000)
        expect(noise.count).toBe(NOISE_EVENTS)
        expect(Number(noise.lastSeq) - Number(noise.firstSeq) + 1).toBe(NOISE_EVENTS)
        expect(Number(noise.incompleteMatching)).toBeGreaterThan(0)
        expect(Number(noise.unrelatedCompleted)).toBeGreaterThan(0)

        publisher.send("special")
        await expectEvent(publisher, "special")

        waiter = startChild("waiter", WAITER, {
          db,
          sessionID: publisherReady.sessionID,
          parentMessageID: publisherReady.parentMessageID,
          afterSeq: admission.seq,
        })
        const waiterReady = await expectEvent(waiter, "ready")
        expectDisposableWal(waiterReady, db)
        expect(waiterReady.reconcileMs).toBe(DEFAULT_RECONCILE_MS)
        expect(DEFAULT_RECONCILE_MS).toBe(250)

        const enrolled = await expectEvent(waiter, "enrolled")
        expect(enrolled.reconcileMs).toBe(DEFAULT_RECONCILE_MS)

        const initial = await expectEvent(waiter, "initial-scan", 120_000)
        const scan = initial.scan as {
          after: number
          until: number
          rows: number
          pages: number
          pageSizes: readonly number[]
        }
        expect(scan.rows).toBeGreaterThan(4097)
        expect(scan.pages).toBeGreaterThanOrEqual(17)
        expect(scan.pageSizes.length).toBe(scan.pages)
        expect(scan.pageSizes.every((size) => size === 256)).toBe(true)
        expect(scan.until).toBeGreaterThanOrEqual(NOISE_EVENTS)
        expect(waiter.all.some((event) => event.type === "completed")).toBe(false)

        await expectWal(db)

        // A peer writer lock must not produce a false completion or a local
        // wake. The waiter is already open; its read-only revision poll runs
        // against the WAL snapshot while the publisher holds BEGIN IMMEDIATE.
        //
        // Residual gate (reported to runtime-harness/integration-auditor):
        // opening the waiter process while BEGIN IMMEDIATE is already held
        // still fails inside Database.layerFromPath's CREATE TABLE IF NOT
        // EXISTS migration bootstrap (~14.9s then fatal). This phase proves
        // the already-open read path under the lock; it does not close that
        // separate DB-layer startup case.
        publisher.send("hold-lock")
        const lock = await expectEvent(publisher, "lock-held")
        await Bun.sleep(650)
        waiter.send("snapshot")
        const lockedSnapshot = await expectEvent(waiter, "snapshot", 10_000)
        const lockedStats = statsOf(lockedSnapshot)
        expect(lockedStats.wakeCount).toBe(0)
        expect(lockedStats.revisionLog.some((entry) => entry.at >= Number(lock.at))).toBe(true)
        expect(waiter.all.some((event) => event.type === "completed")).toBe(false)

        publisher.send("release-lock")
        await expectEvent(publisher, "lock-released")

        publisher.send("terminal")
        const terminal = await expectEvent(publisher, "terminal")
        expect(terminal.terminal).toBe("completed")
        expect(terminal.messageID).toBe("msg_exact")

        publisher.send("after")
        const after = await expectEvent(publisher, "after")
        expect(after.messageID).toBe("msg_after_unrelated")
        expect(Number(after.seq)).toBeGreaterThan(Number(terminal.seq))

        const completed = await expectEvent(waiter, "completed", 10_000)
        const result = completed.result as { readonly paused: boolean; readonly messageID?: string; readonly failed?: boolean }
        expect(result.paused).toBe(false)
        expect(result.messageID).toBe(String(terminal.messageID))
        expect(result.failed).toBe(false)

        const stats = statsOf(completed)
        expect(stats.wakeCount).toBe(0)
        expect(stats.publishCalls).toBe(0)
        expect(stats.subscribed).toBe(true)
        expect(stats.unsubscribed).toBe(true)
        expect(stats.unsubscribeCount).toBe(1)
        expect(stats.revisionLog.length).toBeGreaterThanOrEqual(2)
        expect(stats.revisionLog.some((entry) => entry.at >= Number(terminal.publishedAt))).toBe(true)

        const terminalScan = stats.scans.at(-1)
        expect(terminalScan).toBeDefined()
        expect(terminalScan!.after).toBeGreaterThanOrEqual(scan.until)
        expect(terminalScan!.after).toBeLessThanOrEqual(Number(terminal.seq))
        expect(terminalScan!.until).toBeGreaterThanOrEqual(Number(terminal.seq))
        expect(terminalScan!.rows).toBeGreaterThanOrEqual(1)
        expect(terminalScan!.pageSizes.every((size) => size === 256)).toBe(true)

        const latency = Number(completed.completedAt) - Number(terminal.publishedAt)
        expect(latency).toBeGreaterThanOrEqual(0)
        expect(latency).toBeLessThan(3_000)

        await expectWal(db)

        waiter.send("exit")
        publisher.send("exit")
        expect(await waiter.exited()).toBe(0)
        expect(await publisher.exited()).toBe(0)
        expect(waiter.all.some((event) => event.type === "fatal")).toBe(false)
        expect(publisher.all.some((event) => event.type === "fatal")).toBe(false)
      } finally {
        await waiter?.terminate().catch(() => undefined)
        await publisher?.terminate().catch(() => undefined)
        await removeRoot(root)
      }
    },
    180_000,
  )

  test(
    "error-only assistant (error set, completed time absent) is an exact terminal across processes",
    async () => {
      const { root, db } = await makeRoot()
      let publisher: ChildHandle | undefined
      let waiter: ChildHandle | undefined
      try {
        publisher = startChild("publisher", PUBLISHER, { db })
        const publisherReady = await expectEvent(publisher, "ready")
        expectDisposableWal(publisherReady, db)

        publisher.send("admission")
        const admission = await expectEvent(publisher, "admission")
        publisher.send("noise 20")
        await expectEvent(publisher, "noise")
        publisher.send("special")
        await expectEvent(publisher, "special")

        waiter = startChild("waiter", WAITER, {
          db,
          sessionID: publisherReady.sessionID,
          parentMessageID: publisherReady.parentMessageID,
          afterSeq: admission.seq,
        })
        await expectEvent(waiter, "ready")
        await expectEvent(waiter, "enrolled")
        await expectEvent(waiter, "initial-scan")
        expect(waiter.all.some((event) => event.type === "completed")).toBe(false)

        publisher.send("terminal-error")
        const terminal = await expectEvent(publisher, "terminal")
        expect(terminal.terminal).toBe("error")
        expect(terminal.messageID).toBe("msg_exact_error")

        const completed = await expectEvent(waiter, "completed", 10_000)
        const result = completed.result as { readonly paused: boolean; readonly messageID?: string; readonly failed?: boolean }
        expect(result.paused).toBe(false)
        expect(result.messageID).toBe(String(terminal.messageID))
        expect(result.failed).toBe(true)

        const stats = statsOf(completed)
        expect(stats.wakeCount).toBe(0)
        expect(stats.publishCalls).toBe(0)
        expect(stats.unsubscribed).toBe(true)
        expect(Number(completed.completedAt) - Number(terminal.publishedAt)).toBeLessThan(3_000)

        await exitBoth(publisher, waiter)
        expect(waiter.all.some((event) => event.type === "fatal")).toBe(false)
      } finally {
        await waiter?.terminate().catch(() => undefined)
        await publisher?.terminate().catch(() => undefined)
        await removeRoot(root)
      }
    },
    90_000,
  )

  test(
    "already-aborted signal cancels before any scan, unsubscribes, and never completes on a later peer terminal",
    async () => {
      const { root, db } = await makeRoot()
      let publisher: ChildHandle | undefined
      let waiter: ChildHandle | undefined
      try {
        publisher = startChild("publisher", PUBLISHER, { db })
        const publisherReady = await expectEvent(publisher, "ready")
        expectDisposableWal(publisherReady, db)

        publisher.send("admission")
        const admission = await expectEvent(publisher, "admission")
        publisher.send("noise 20")
        await expectEvent(publisher, "noise")

        waiter = startChild("waiter", WAITER, {
          db,
          sessionID: publisherReady.sessionID,
          parentMessageID: publisherReady.parentMessageID,
          afterSeq: admission.seq,
          abortBefore: true,
        })
        await expectEvent(waiter, "ready")
        const cancelled = await expectEvent(waiter, "cancelled", 10_000)
        expect(cancelled.reason).toBe("TurnWaitCancelled")
        expect(cancelled.messageID).toBe(publisherReady.parentMessageID)
        const stats = statsOf(cancelled)
        expect(stats.revisionCalls).toBe(0)
        expect(stats.scans).toHaveLength(0)
        expect(stats.subscribed).toBe(true)
        expect(stats.unsubscribed).toBe(true)
        expect(stats.wakeCount).toBe(0)
        expect(stats.publishCalls).toBe(0)
        expect(waiter.all.some((event) => event.type === "completed")).toBe(false)

        publisher.send("terminal")
        const terminal = await expectEvent(publisher, "terminal")
        expect(terminal.messageID).toBe("msg_exact")

        waiter.send("snapshot")
        const snapshot = await expectEvent(waiter, "snapshot", 10_000)
        const after = statsOf(snapshot)
        expect(after.revisionCalls).toBe(0)
        expect(after.scans).toHaveLength(0)
        expect(after.wakeCount).toBe(0)
        expect(after.unsubscribed).toBe(true)
        expect(waiter.all.some((event) => event.type === "completed")).toBe(false)

        await exitBoth(publisher, waiter)
        expect(waiter.all.some((event) => event.type === "fatal")).toBe(false)
      } finally {
        await waiter?.terminate().catch(() => undefined)
        await publisher?.terminate().catch(() => undefined)
        await removeRoot(root)
      }
    },
    90_000,
  )

  test(
    "second process opening while a peer holds BEGIN IMMEDIATE fails closed with SQLITE_BUSY and does not wedge the first",
    async () => {
      const { root, db } = await makeRoot()
      let publisher: ChildHandle | undefined
      let waiter: ChildHandle | undefined
      try {
        publisher = startChild("publisher", PUBLISHER, { db })
        const publisherReady = await expectEvent(publisher, "ready")
        expectDisposableWal(publisherReady, db)

        publisher.send("admission")
        await expectEvent(publisher, "admission")
        publisher.send("hold-lock")
        await expectEvent(publisher, "lock-held")

        // Residual cross-process startup gate (reported to runtime-harness and
        // integration-auditor): Database.layerFromPath's CREATE TABLE IF NOT
        // EXISTS migration bootstrap contends with the peer's BEGIN IMMEDIATE.
        // The opener must fail closed with a typed SQLITE_BUSY rather than
        // corrupting or wedging the existing writer. If the Database owner
        // later makes concurrent bootstrap safe, the ready branch requires a
        // clean cancellation instead.
        waiter = startChild("waiter", WAITER, {
          db,
          sessionID: publisherReady.sessionID,
          parentMessageID: publisherReady.parentMessageID,
          afterSeq: 0,
          abortBefore: true,
        })
        const outcome = await waiter.next(60_000)
        if (outcome.type === "ready") {
          const cancelled = await expectEvent(waiter, "cancelled", 10_000)
          expect(cancelled.reason).toBe("TurnWaitCancelled")
          waiter.send("exit")
          expect(await waiter.exited()).toBe(0)
        } else {
          expect(outcome.type).toBe("fatal")
          expect(outcome.sqliteBusy).toBe(true)
          expect(String(outcome.message)).toMatch(/SQLITE_BUSY|database is locked/i)
          expect(await waiter.exited()).not.toBe(0)
        }

        // The holder must remain healthy and durable after the opener's failure.
        publisher.send("release-lock")
        await expectEvent(publisher, "lock-released")
        publisher.send("terminal")
        const terminal = await expectEvent(publisher, "terminal")
        expect(terminal.messageID).toBe("msg_exact")
        publisher.send("exit")
        expect(await publisher.exited()).toBe(0)
      } finally {
        await waiter?.terminate().catch(() => undefined)
        await publisher?.terminate().catch(() => undefined)
        await removeRoot(root)
      }
    },
    120_000,
  )

  test(
    "abort after enrollment freezes observer work while the peer continues to commit",
    async () => {
      const { root, db } = await makeRoot()
      let publisher: ChildHandle | undefined
      let waiter: ChildHandle | undefined
      try {
        publisher = startChild("publisher", PUBLISHER, { db })
        const publisherReady = await expectEvent(publisher, "ready")
        expectDisposableWal(publisherReady, db)

        publisher.send("admission")
        const admission = await expectEvent(publisher, "admission")
        publisher.send("noise 100")
        await expectEvent(publisher, "noise")
        publisher.send("special")
        await expectEvent(publisher, "special")

        waiter = startChild("waiter", WAITER, {
          db,
          sessionID: publisherReady.sessionID,
          parentMessageID: publisherReady.parentMessageID,
          afterSeq: admission.seq,
        })
        await expectEvent(waiter, "ready")
        await expectEvent(waiter, "enrolled")
        await expectEvent(waiter, "initial-scan")

        waiter.send("abort")
        const cancelled = await expectEvent(waiter, "cancelled", 10_000)
        expect(cancelled.reason).toBe("TurnWaitCancelled")
        const cancelledStats = statsOf(cancelled)
        expect(cancelledStats.subscribed).toBe(true)
        expect(cancelledStats.unsubscribed).toBe(true)
        expect(cancelledStats.wakeCount).toBe(0)
        expect(cancelledStats.publishCalls).toBe(0)
        expect(cancelledStats.revisionCalls).toBeGreaterThanOrEqual(1)
        expect(cancelledStats.scans.length).toBeGreaterThanOrEqual(1)

        // The admitted work is not the observer: the publisher's terminal and
        // unrelated follow-up commits must still land durably after abort.
        publisher.send("terminal")
        const terminal = await expectEvent(publisher, "terminal")
        expect(terminal.messageID).toBe("msg_exact")
        publisher.send("delayed-after 650")
        const delayedFirst = await expectEvent(publisher, "delayed-after", 10_000)
        expect(delayedFirst.messageID).not.toBe(terminal.messageID)

        waiter.send("snapshot")
        const snapshotOne = await expectEvent(waiter, "snapshot", 10_000)
        const one = statsOf(snapshotOne)
        expect(one.revisionCalls).toBe(cancelledStats.revisionCalls)
        expect(one.scans.length).toBe(cancelledStats.scans.length)
        expect(one.wakeCount).toBe(0)
        expect(one.unsubscribed).toBe(true)

        // A second bounded peer commit anchors the later reconcile boundary;
        // counters must still be identical, not merely unchanged for one sleep.
        publisher.send("delayed-after 650")
        const delayedSecond = await expectEvent(publisher, "delayed-after", 10_000)
        expect(Number(delayedSecond.seq)).toBeGreaterThan(Number(delayedFirst.seq))
        waiter.send("snapshot")
        const snapshotTwo = await expectEvent(waiter, "snapshot", 10_000)
        const two = statsOf(snapshotTwo)
        expect(two.revisionCalls).toBe(cancelledStats.revisionCalls)
        expect(two.eventCalls).toBe(cancelledStats.eventCalls)
        expect(two.scans.length).toBe(cancelledStats.scans.length)
        expect(two.wakeCount).toBe(0)
        expect(two.publishCalls).toBe(0)
        expect(Number(snapshotTwo.at) - Number(snapshotOne.at)).toBeGreaterThanOrEqual(500)
        expect(waiter.all.some((event) => event.type === "completed")).toBe(false)

        await exitBoth(publisher, waiter)
        expect(waiter.all.some((event) => event.type === "fatal")).toBe(false)
        expect(publisher.all.some((event) => event.type === "fatal")).toBe(false)
      } finally {
        await waiter?.terminate().catch(() => undefined)
        await publisher?.terminate().catch(() => undefined)
        await removeRoot(root)
      }
    },
    90_000,
  )
})
