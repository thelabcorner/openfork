/**
 * Child-process helper for the §18 multi-process reservation stress test.
 * Usage: bun reserve-child.ts <dbFile> <sessionID> <boundary> <bytes> <limit> [callKey]
 * Prints the durable receipt JSON on stdout.
 */
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { RecoveryBudget } from "../../src/session/recovery-budget"
import { RecoveryBudgetDurable } from "../../src/session/recovery-budget-durable"

const [file, sessionID, boundary, byteArg, limitArg, callKey, modeArg] = process.argv.slice(2)
const bytes = Number(byteArg)
const limit = Number(limitArg)
const output = JSON.stringify({ text: "x".repeat(bytes) })

const receipt =
  modeArg === "memory"
    ? RecoveryBudget.admit({
        epoch: { sessionID: sessionID!, boundary: boundary! },
        output,
        limitBytes: limit,
        ...(callKey ? { idempotencyKey: callKey } : {}),
      })
    : await Effect.runPromise(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          return yield* RecoveryBudgetDurable.reserve({
            db,
            epoch: { sessionID: sessionID!, boundary: boundary! },
            output,
            limitBytes: limit,
            ...(callKey ? { callKey } : {}),
          })
        }).pipe(Effect.provide(Database.layerFromPath(file!)), Effect.scoped),
      )
console.log(JSON.stringify(receipt))
