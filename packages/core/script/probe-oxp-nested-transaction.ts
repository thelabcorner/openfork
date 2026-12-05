/**
 * Disposable semantic probe: can a nested OXP activity begin participate in
 * an outer EventV2-owned SQL transaction via the existing Core APIs?
 * No user database is opened or mutated.
 */
import { Effect } from "effect"
import { Database } from "../src/database/database"
import { OxpActivity } from "../src/oxp-activity/activity"
import { OxpLedger } from "../src/oxp-activity/ledger"

const result = await Effect.runPromise(
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const activity = yield* OxpActivity.Service
    return yield* db.transaction(
      () =>
        activity.begin({
          correlation: { scheme: "mcp-session-id", digest: "nested-sqlite-transaction-probe", scope: "unknown" },
          hostRunID: "nested-transaction-probe",
          plane: "augmentation",
          tool: "read",
        }),
      { behavior: "immediate" },
    )
  }).pipe(Effect.provide(OxpLedger.isolatedLayer(":memory:")), Effect.exit),
)
console.log(
  JSON.stringify({
    tag: result._tag,
    ...(result._tag === "Success"
      ? { activityID: result.value.activityID, invocationID: result.value.invocationID }
      : { error: String(result.cause).slice(0, 1000) }),
  }),
)
