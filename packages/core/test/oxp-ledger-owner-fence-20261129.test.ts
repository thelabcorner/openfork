import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { Database as NativeSQLite } from "bun:sqlite"
import { link, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { Flock } from "@opencode-ai/core/util/flock"
import { Hash } from "@opencode-ai/core/util/hash"

const child = join(import.meta.dir, "fixtures", "oxp-ledger-owner-child.ts")

describe("single OXP physical ledger writer cross-process fence", () => {
  test("second process must fail before opening WAL; release admits a new owner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-ledger-owner-"))
    const main = join(dir, "native.db")
    const native = new NativeSQLite(main, { create: true })
    const ledger = new NativeSQLite(OxpLedger.filename(main), { create: true })
    native.exec("CREATE TABLE main_probe (value INTEGER)")
    ledger.exec("CREATE TABLE ledger_probe (value INTEGER)")
    native.close()
    ledger.close()
    let ready!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => {
      ready = resolve
    })
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      const first = OxpLedger.withExclusiveOwner(main, async (ledger) => {
        expect(ledger).toBe(await realpath(OxpLedger.filename(await realpath(main))))
        ready()
        await hold
      })
      await entered

      const denied = spawnSync(process.execPath, [child, main], {
        cwd: import.meta.dir,
        encoding: "utf8",
        timeout: 10_000,
      })
      expect(denied.error).toBeUndefined()
      expect(denied.status).toBe(3)
      expect(denied.stdout).toContain("DENIED")
      expect(denied.stdout).not.toContain("ACQUIRED")

      await expect(OxpLedger.withExclusiveOwner(main, async () => "bad")).rejects.toBeInstanceOf(
        OxpLedger.LedgerOwnerUnavailable,
      )

      release()
      await first
      const accepted = spawnSync(process.execPath, [child, main], {
        cwd: import.meta.dir,
        encoding: "utf8",
        timeout: 10_000,
      })
      expect(accepted.error).toBeUndefined()
      expect(accepted.status).toBe(0)
      expect(accepted.stdout).toContain("ACQUIRED")
    } finally {
      release()
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 35_000)

  test("never treats an in-memory database or a main/ledger filename alias as a production lease", async () => {
    await expect(OxpLedger.withExclusiveOwner(":memory:", async () => true)).rejects.toThrow("file-backed")
    expect(() => OxpLedger.filename(join(tmpdir(), OxpLedger.BASENAME))).toThrow("alias")
  })

  test("rejects hardlinked files that name the exact same physical WAL before leasing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-ledger-alias-"))
    const main = join(dir, "native.db")
    try {
      const native = new NativeSQLite(main, { create: true })
      native.exec("CREATE TABLE main_probe (value INTEGER)")
      native.close()
      await link(main, OxpLedger.filename(main))
      await expect(OxpLedger.withExclusiveOwner(main, async () => true)).rejects.toThrow("physically aliases")
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  })

  test("abrupt child process exit with a FRESH heartbeat permits one immediate successor, never two", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-p8-dead-owner-"))
    const main = join(dir, "native.db")
    try {
      const native = new NativeSQLite(main, { create: true })
      native.exec("PRAGMA journal_mode=WAL")
      native.close()
      const privateFile = new NativeSQLite(OxpLedger.filename(main), { create: true })
      privateFile.exec("PRAGMA journal_mode=WAL")
      privateFile.close()
      const killed = spawnSync(process.execPath, [child, main, "crash"], {
        cwd: import.meta.dir, encoding: "utf8", timeout: 10_000,
      })
      expect(killed.error).toBeUndefined()
      expect(killed.status).toBe(73)
      expect(killed.stdout).toContain("CRASHED_OWNER")
      // Twelve races across the async owner-acquisition boundary compete
      // for one newly-dead, not-yet-stale process lock. No SQLite writer may
      // be activated by two successors, even while a breaker is reclaiming.
      const entries = await Promise.allSettled(
        Array.from({ length: 12 }, () => OxpLedger.acquireExclusiveOwner(main)),
      )
      const winners = entries.flatMap((entry) =>
        entry.status === "fulfilled" ? [entry.value] : [],
      )
      try {
        expect(winners).toHaveLength(1)
        expect(entries.filter((entry) => entry.status === "rejected")).toHaveLength(11)
        expect(entries.filter((entry) => entry.status === "rejected").every((entry) =>
          entry.status === "rejected" && entry.reason instanceof OxpLedger.LedgerOwnerUnavailable,
        )).toBe(true)
      } finally {
        await Promise.all(winners.map((owner) => owner.release()))
      }
      const next = spawnSync(process.execPath, [child, main], {
        cwd: import.meta.dir, encoding: "utf8", timeout: 10_000,
      })
      expect(next.error).toBeUndefined()
      expect(next.status).toBe(0)
      expect(next.stdout).toContain("ACQUIRED")
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 35_000)

  test("fresh crashed-owner lock with a recycled PID recovers only on independently proved process birth", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-p8-recycled-owner-"))
    const key = "p8-recycled-owner-probe"
    const locks = join(dir, "slots")
    const lockDir = join(locks, Hash.fast(key) + ".lock")
    const options = {
      dir: locks, staleMs: 120_000,
      protectLiveProcess: true, recoverDeadOwnerImmediately: true,
    }
    try {
      await mkdir(lockDir, { recursive: true })
      // A newly started process happens to receive a recently crashed owner's
      // PID. Its genuine birth time is newer than this forged old lock. The
      // heartbeat is FRESH, so age-based stale cleanup alone cannot recover it.
      await writeFile(join(lockDir, "meta.json"), JSON.stringify({
        pid: process.pid, hostname: hostname(),
        createdAt: new Date(performance.timeOrigin - 15_000).toISOString(),
      }))
      await writeFile(join(lockDir, "heartbeat"), "")
      const lease = await Flock.tryAcquire(key, options)
      expect(lease).toBeDefined()
      await lease?.release()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 25_000)

  test("new, incomplete, foreign-host or LIVE process metadata cannot be immediately reclaimed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-p8-owner-protection-"))
    const key = "p8-crash-recovery-probe"
    const slots = join(dir, "slots")
    const lockDir = join(slots, Hash.fast(key) + ".lock")
    const options = {
      dir: slots, staleMs: 60_000,
      protectLiveProcess: true, recoverDeadOwnerImmediately: true,
    }
    try {
      await mkdir(lockDir, { recursive: true })
      expect(await Flock.tryAcquire(key, options)).toBeUndefined()
      await writeFile(join(lockDir, "meta.json"), JSON.stringify({
        pid: 99999999, hostname: "untrusted-foreign-host",
        createdAt: new Date().toISOString(),
      }))
      expect(await Flock.tryAcquire(key, options)).toBeUndefined()
      await writeFile(join(lockDir, "meta.json"), JSON.stringify({
        pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString(),
      }))
      expect(await Flock.tryAcquire(key, options)).toBeUndefined()
      // Age-based stale recovery must STILL protect a proven-live owner.
      await writeFile(join(lockDir, "heartbeat"), "")
      const past = new Date(Date.now() - 120_000)
      await utimes(join(lockDir, "heartbeat"), past, past)
      expect(await Flock.tryAcquire(key, options)).toBeUndefined()
      await rm(lockDir, { recursive: true, force: true })
      const acquired = await Flock.tryAcquire(key, options)
      expect(acquired).toBeDefined()
      await acquired?.release()
      await expect(Flock.tryAcquire(key + "invalid", {
        dir: slots, recoverDeadOwnerImmediately: true,
      })).rejects.toThrow("requires live-process protection")
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 25_000)
})
