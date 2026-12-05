import { OxpLedger } from "../../src/oxp-activity/ledger"

const main = process.argv[2]
if (!main) throw new Error("Missing test SQLite pathname")
try {
  if (process.argv[3] === "crash") {
    // This is a disposable TEST-only child. Deliberately exit the OS
    // process without running the scoped release/finalizer, while the
    // on-disk heartbeat is still very fresh (< 60 seconds).
    await OxpLedger.acquireExclusiveOwner(main)
    process.stdout.write("CRASHED_OWNER\n")
    process.exit(73)
  }
  await OxpLedger.withExclusiveOwner(main, async () => {
    process.stdout.write("ACQUIRED\n")
  })
} catch (error) {
  if (error instanceof OxpLedger.LedgerOwnerUnavailable) {
    process.stdout.write("DENIED\n")
    process.exitCode = 3
  } else {
    process.stderr.write((error instanceof Error ? error.message : "unexpected") + "\n")
    process.exitCode = 2
  }
}
