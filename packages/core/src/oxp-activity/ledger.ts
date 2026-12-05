/**
 * Physical OXP ledger boundary, staged behind the migration/cutover gate.
 *
 * OXP's permanent invocation history is NOT part of a native Session's
 * transactional state. Two extra SQLite handles on the native Session WAL
 * still compete for ONE native writer lock. This owner gives OXP an independent
 * WAL, EventV2 sequence space, activity index and inspection graph.
 *
 * Do NOT substitute this graph into the connected host until its old OXP
 * aggregates have been migrated/reconciled and every read, delete, event
 * notification, writer and external host has passed the single-owner cutover.
 */
export * as OxpLedger from "./ledger"

import { dirname, isAbsolute, join, resolve } from "node:path"
import { AppNodeBuilder } from "../effect/app-node-builder"
import { LayerNode } from "../effect/layer-node"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { OxpActivity } from "./activity"
import { OxpActivityInspection } from "./inspection"
import { OxpHistoryProjector } from "./projector"
import { Flock } from "../util/flock"
import { RUNTIME_LOCK_DIRNAME } from "../storage-identity"
import { lstat, realpath, stat } from "node:fs/promises"

export const BASENAME = "openfork-oxp-ledger.sqlite"

/**
 * Physical separation is the guarantee: different SQLite database FILES,
 * not merely different connections or semaphore permits to the same WAL.
 * A real production path may never fall back from a failed OXP ledger open
 * to the main Session database or silently create a new empty ledger.
 */
export function filename(main: string): string {
  if (main === ":memory:") return main
  if (!isAbsolute(main)) throw new Error("OXP ledger requires an absolute main database pathname")
  const resolved = resolve(main)
  const ledger = resolve(join(dirname(resolved), BASENAME))
  if (ledger === resolved) throw new Error("OXP ledger must not alias the native Session database")
  return ledger
}

/** Independent Core domain layer, NOT an activated production route.
 * Builds the normal EventV2/ChunkDB and OXP activity/inspection/projector
 * owners on a distinct physical SQLite WAL; no new identity/authority model.
 *
 * Only use in disposable acceptance tests until migration/cutover is
 * independently certified. The Layer's lifetime owns all SQLite handles.
 */
export function isolatedLayer(main: string) {
  return AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      EventV2.node,
      OxpActivity.node,
      OxpActivityInspection.node,
      OxpHistoryProjector.node,
    ]),
    [[Database.node, Database.layerFromPath(filename(main))]],
  )
}

export class LedgerOwnerUnavailable extends Error {
  readonly _tag = "OXP_LEDGER_OWNER_UNAVAILABLE"
  constructor() {
    super("Independent OXP ledger already has a live writer owner; activation refused")
    this.name = "LedgerOwnerUnavailable"
  }
}

/**
 * Cross-process physical writer arbitration for a *single ledger file*.
 *
 * The lease stays alive for the entire callback, not for one SQLite
 * transaction. A second writer fails before opening the ledger, rather than
 * joining a competing 30-second permit queue. The lock key is bound to the
 * absolute ledger identity and stored beside the database, even when Desktop
 * and ACP have different application state roots.
 *
 * This is one necessary owner constraint, NOT the activation decision. A
 * pre-cutover/old binary does not honor this new lock, so rollout still
 * requires a generation fence, verified migration, and old-host exclusion.
 */
export async function acquireExclusiveOwner(
  main: string,
): Promise<{ readonly filename: string; readonly release: () => Promise<void> }> {
  if (main === ":memory:") throw new Error("Cross-process OXP ledger owner requires a file-backed database")
  // No create-on-read. Canonicalize the native source first; otherwise two
  // symlink/8.3 aliases could compute different ledger paths and writer locks.
  const native = await realpath(main)
  const ledger = filename(native)
  if (ledger === ":memory:") throw new Error("Cross-process OXP ledger owner requires a file-backed database")
  // A missing ledger is a MIGRATION REQUIRED error, not permission to create
  // a new empty history. Never accept a symlink or hardlink to the native
  // database: distinct names can still refer to one physical WAL.
  const targetLink = await lstat(ledger)
  if (targetLink.isSymbolicLink()) throw new Error("OXP ledger symlink is not an authorized physical store")
  const ledgerReal = await realpath(ledger)
  // Windows/NTFS file IDs are 64-bit. The default Number-valued fs.stat()
  // loses low bits above MAX_SAFE_INTEGER, and two DIFFERENT files can then
  // compare as the same inode. Compare exact native bigint identity instead:
  // never weaken the hardlink/alias rejection or trust filename inequality.
  const sourceStat = await stat(native, { bigint: true })
  const targetStat = await stat(ledgerReal, { bigint: true })
  if (sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino) {
    throw new Error("OXP ledger physically aliases the native Session database")
  }
  const lease = await Flock.tryAcquire(`oxp-ledger-writer:${ledgerReal}`, {
    dir: join(dirname(ledgerReal), RUNTIME_LOCK_DIRNAME),
    protectLiveProcess: true,
    // An abrupt process exit cannot release its lock directory. Once its
    // complete local owner identity is PROVEN dead, reclaim without an
    // otherwise unnecessary 60-second heartbeat grace period. Still-live
    // processes and partial/foreign lock records remain strictly fenced.
    recoverDeadOwnerImmediately: true,
    staleMs: 60_000,
    timeoutMs: 0,
    baseDelayMs: 15,
    maxDelayMs: 15,
  })
  if (!lease) throw new LedgerOwnerUnavailable()
  return { filename: ledgerReal, release: () => lease.release() }
}

export async function withExclusiveOwner<A>(main: string, body: (ledgerFilename: string) => Promise<A>): Promise<A> {
  const lease = await acquireExclusiveOwner(main)
  try {
    return await body(lease.filename)
  } finally {
    await lease.release()
  }
}
