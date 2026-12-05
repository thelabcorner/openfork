import { describe, expect, test } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { randomBytes } from "node:crypto"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDatabase } from "@opencode-ai/core/oxp-activity/ledger-database"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerExecutionIntent } from "@opencode-ai/core/oxp-activity/ledger-execution-intent"

const makeInput = (name: string) => ({
  invocationID: OxpActivitySchema.nextInvocationID(),
  startedAt: Date.now(),
  correlation: { scheme: "mcp-session-id", digest: "dispatch-test-" + name, scope: "unknown" as const },
  hostRunID: "trusted-ledger-host",
  plane: "augmentation" as const,
  tool: "write",
  action: "write",
  rootID: "approved-root",
})
const token = () => randomBytes(32).toString("hex")
const makeExecution = (
  input: ReturnType<typeof makeInput>,
  args: Readonly<Record<string, unknown>> = { raw: "never-persist-these-arguments" },
) =>
  OxpLedgerExecutionIntent.prepare({
    hostRunID: input.hostRunID,
    plane: input.plane,
    tool: input.tool,
    action: input.action,
    rootID: input.rootID,
    args,
  })
const app = (expected: OxpLedgerGeneration.Expected) =>
  AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]), [
    [Database.node, OxpLedgerDatabase.existingLayer(expected)],
  ])

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "oxp-claim-fence-"))
  const main = join(dir, "native.db")
  const source = new Native(main, { create: true })
  source.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_session_probe(value INTEGER)")
  const canonical = await realpath(main)
  const ledger = OxpLedger.filename(main)
  const db = new Native(ledger, { create: true })
  db.exec("PRAGMA journal_mode=WAL")
  for (const step of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(step.sql)
  for (const step of OxpLedgerDispatch.REVIEWED_DDL) db.exec(step.sql)
  db.exec("INSERT INTO event_payload_contract (id,enabled,contract_version) VALUES (1,0,3)")
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  const expected = { canonicalMainFilename: canonical, manifestDigest: "dc".repeat(32), generation: 3 }
  db.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES (1,1,3,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonical), expected.manifestDigest)
  db.close()
  source.exec("BEGIN IMMEDIATE; INSERT INTO native_session_probe(value) VALUES(1)")
  return {
    expected,
    source,
    ledger,
    async close() {
      source.exec("ROLLBACK")
      source.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    },
  }
}

describe("P4 durable OXP dispatch transition (not installed)", () => {
  test("native WAL locked: exactly one of 12 claims permits execution; restart remains claimed", async () => {
    const f = await fixture()
    const input = makeInput("race")
    const prepared = OxpLedgerDispatch.prepareRequest({ exactly: "once" })
    const execution = makeExecution(input)
    const makeClaim = () => ({
      invocationID: input.invocationID,
      hostRunID: input.hostRunID,
      plane: input.plane,
      tool: input.tool,
      action: input.action,
      rootID: input.rootID,
      token: token(),
      claimedAt: Date.now(),
      prepared,
      execution,
    })
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const { db } = yield* Database.Service
          yield* activity.beginReservedWithHistory(input, (handle, writer) =>
            OxpLedgerDispatch.admitReserved(
              writer,
              f.expected,
              events,
              {
                ...handle,
                ...input,
                turnKind: "attributed",
              },
              prepared,
              execution,
            ),
          )
          expect(yield* OxpLedgerDispatch.inspect(db, f.expected, input.invocationID)).toEqual({
            state: "admitted",
            dispatchPermitted: false,
          })
          const claims = yield* Effect.forEach(
            Array.from({ length: 12 }, () => 0),
            () => OxpLedgerDispatch.claim(db, f.expected, makeClaim()),
            { concurrency: 12 },
          )
          expect(claims.filter((x) => x.dispatchPermitted)).toHaveLength(1)
          expect(claims.filter((x) => x.state === "already_claimed")).toHaveLength(11)
          expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation"))?.count).toBe(1)
          expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event"))?.count).toBe(1)
          expect(
            (yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_ledger_dispatch_claim"))?.count,
          ).toBe(1)
          const durable = yield* db.get<{ request_digest: string; execution_digest: string }>(
            "SELECT request_digest,execution_digest FROM oxp_ledger_dispatch_claim",
          )
          expect(durable?.execution_digest).toBe(execution.digest)
          expect(durable?.request_digest).toBe(prepared.digest)
          expect(JSON.stringify(durable)).not.toContain("never-persist-these-arguments")
          expect(yield* OxpLedgerDispatch.inspect(db, f.expected, input.invocationID)).toEqual({
            state: "claimed",
            dispatchPermitted: false,
          })
          const reset = yield* Effect.exit(
            db.run("UPDATE oxp_ledger_dispatch_claim SET state='admitted',claim_token=NULL,claimed_at=NULL"),
          )
          expect(reset._tag).toBe("Failure")
        }).pipe(Effect.provide(app(f.expected)), Effect.timeout("25 seconds")),
      )
      await Effect.runPromise(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          expect(yield* OxpLedgerDispatch.inspect(db, f.expected, input.invocationID)).toEqual({
            state: "claimed",
            dispatchPermitted: false,
          })
          expect(yield* OxpLedgerDispatch.claim(db, f.expected, makeClaim())).toEqual({
            state: "already_claimed",
            dispatchPermitted: false,
          })
        }).pipe(Effect.provide(app(f.expected)), Effect.timeout("15 seconds")),
      )
    } finally {
      await f.close()
    }
  }, 45_000)

  test("rollback removes reserved dispatch row; migrated history without reservation is never claimable", async () => {
    const f = await fixture()
    const input = makeInput("rollback")
    const prepared = OxpLedgerDispatch.prepareRequest({ original: true })
    const execution = makeExecution(input)
    const makeClaim = () => ({
      invocationID: input.invocationID,
      hostRunID: input.hostRunID,
      plane: input.plane,
      tool: input.tool,
      action: input.action,
      rootID: input.rootID,
      token: token(),
      claimedAt: Date.now(),
      prepared,
      execution,
    })
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const { db } = yield* Database.Service
          const failed = yield* Effect.exit(
            activity.beginReservedWithHistory(input, (handle, writer) =>
              Effect.gen(function* () {
                yield* OxpLedgerDispatch.admitReserved(
                  writer,
                  f.expected,
                  events,
                  {
                    ...handle,
                    ...input,
                    turnKind: "attributed",
                  },
                  prepared,
                  execution,
                )
                return yield* Effect.fail(new Error("before-outer-commit"))
              }),
            ),
          )
          expect(failed._tag).toBe("Failure")
          for (const table of ["oxp_invocation", "event", "oxp_history_payload", "oxp_ledger_dispatch_claim"]) {
            expect((yield* db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM "${table}"`))?.count).toBe(0)
          }
          expect(yield* OxpLedgerDispatch.claim(db, f.expected, makeClaim())).toEqual({
            state: "missing",
            dispatchPermitted: false,
          })
          // A valid legacy history publication does not implicitly gain a
          // dispatch reservation after migration or restart.
          yield* activity.beginReservedWithHistory(input, (handle) =>
            OxpHistoryRecorder.admitDeferred(events, {
              ...handle,
              ...input,
              request: { old: true },
              turnKind: "attributed",
            }),
          )
          expect(yield* OxpLedgerDispatch.claim(db, f.expected, makeClaim())).toEqual({
            state: "missing",
            dispatchPermitted: false,
          })
        }).pipe(Effect.provide(app(f.expected)), Effect.timeout("15 seconds")),
      )
    } finally {
      await f.close()
    }
  }, 30_000)

  test("lost CLAIM acknowledgment, wrong authority and stale generation never authorize a second execution", async () => {
    const f = await fixture()
    const input = makeInput("lost-ack")
    const prepared = OxpLedgerDispatch.prepareRequest({ stable: true })
    const execution = makeExecution(input)
    const makeClaim = (overrides: Record<string, unknown> = {}) => ({
      invocationID: input.invocationID,
      hostRunID: input.hostRunID,
      plane: input.plane,
      tool: input.tool,
      action: input.action,
      rootID: input.rootID,
      token: token(),
      claimedAt: Date.now(),
      prepared,
      execution,
      ...overrides,
    })
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const { db } = yield* Database.Service
          yield* activity.beginReservedWithHistory(input, (handle, writer) =>
            OxpLedgerDispatch.admitReserved(
              writer,
              f.expected,
              events,
              {
                ...handle,
                ...input,
                turnKind: "attributed",
              },
              prepared,
              execution,
            ),
          )
          expect(yield* OxpLedgerDispatch.claim(db, f.expected, makeClaim({ hostRunID: "other-host" }))).toEqual({
            state: "unverified",
            dispatchPermitted: false,
          })
          expect(yield* OxpLedgerDispatch.claim(db, f.expected, makeClaim({ rootID: "other-root" }))).toEqual({
            state: "unverified",
            dispatchPermitted: false,
          })
          // Same sanitized history and same host/tool/root, but the actual
          // executable arguments differ. This must not consume the claim.
          expect(
            yield* OxpLedgerDispatch.claim(
              db,
              f.expected,
              makeClaim({ execution: makeExecution(input, { raw: "substituted-arguments" }) }),
            ),
          ).toEqual({ state: "unverified", dispatchPermitted: false })
          expect(yield* OxpLedgerDispatch.inspect(db, f.expected, input.invocationID)).toEqual({
            state: "admitted",
            dispatchPermitted: false,
          })
          // Same tool/root/host but a different original request body is still
          // forbidden. The trusted publisher and claim share exact JSON bytes.
          expect(
            yield* OxpLedgerDispatch.claim(
              db,
              f.expected,
              makeClaim({ prepared: OxpLedgerDispatch.prepareRequest({ stable: false }) }),
            ),
          ).toEqual({ state: "unverified", dispatchPermitted: false })
          expect(
            (yield* Effect.exit(OxpLedgerDispatch.claim(db, f.expected, makeClaim({ token: "bad-token" }))))._tag,
          ).toBe("Failure")
          expect(
            (yield* Effect.exit(OxpLedgerDispatch.claim(db, { ...f.expected, generation: 99 }, makeClaim())))._tag,
          ).toBe("Failure")
          // COMMIT succeeded; caller lost acknowledgment before dispatch.
          // A subsequent attempt, even retaining its original token, is denied.
          const original = makeClaim()
          const lost = yield* Effect.exit(
            OxpLedgerDispatch.claim(db, f.expected, original).pipe(
              Effect.flatMap(() => Effect.fail(new Error("simulated-lost-network-ack"))),
            ),
          )
          expect(lost._tag).toBe("Failure")
          expect(yield* OxpLedgerDispatch.inspect(db, f.expected, input.invocationID)).toEqual({
            state: "claimed",
            dispatchPermitted: false,
          })
          expect(yield* OxpLedgerDispatch.claim(db, f.expected, original)).toEqual({
            state: "already_claimed",
            dispatchPermitted: false,
          })
        }).pipe(Effect.provide(app(f.expected)), Effect.timeout("18 seconds")),
      )
    } finally {
      await f.close()
    }
  }, 30_000)

  test("missing ledger-specific irreversible-claim trigger is rejected before service activation", async () => {
    const f = await fixture()
    try {
      const damaged = new Native(f.ledger, { create: false })
      damaged.exec("DROP TRIGGER oxp_ledger_dispatch_no_claim_reset")
      damaged.close()
      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            yield* Database.Service
          }).pipe(Effect.provide(OxpLedgerDatabase.existingLayer(f.expected))),
        ),
      ).rejects.toThrow("physical schema")
    } finally {
      await f.close()
    }
  }, 25_000)

  test("missing EventV2 admitted pointer blocks claim even with correct host, token and body", async () => {
    const f = await fixture()
    const input = makeInput("missing-original-event")
    const prepared = OxpLedgerDispatch.prepareRequest({ original: "must-remain-exact" })
    const execution = makeExecution(input)
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const { db } = yield* Database.Service
          yield* activity.beginReservedWithHistory(input, (handle, writer) =>
            OxpLedgerDispatch.admitReserved(
              writer,
              f.expected,
              events,
              {
                ...handle,
                ...input,
                turnKind: "attributed",
              },
              prepared,
              execution,
            ),
          )
          // Disposable fault injection after admission; physical WAL remains
          // valid, but the canonical admitted event/pointer no longer agrees.
          yield* db.run("UPDATE oxp_history_payload SET admitted_seq=98765").pipe(Effect.orDie)
          expect(
            yield* OxpLedgerDispatch.claim(db, f.expected, {
              invocationID: input.invocationID,
              hostRunID: input.hostRunID,
              plane: input.plane,
              tool: input.tool,
              action: input.action,
              rootID: input.rootID,
              token: token(),
              claimedAt: Date.now(),
              prepared,
              execution,
            }),
          ).toEqual({ state: "unverified", dispatchPermitted: false })
          expect(yield* OxpLedgerDispatch.inspect(db, f.expected, input.invocationID)).toEqual({
            state: "admitted",
            dispatchPermitted: false,
          })
        }).pipe(Effect.provide(app(f.expected)), Effect.timeout("18 seconds")),
      )
    } finally {
      await f.close()
    }
  }, 30_000)

  test("executeOnce uses only frozen executable args and cannot run twice after the first acknowledged claim", async () => {
    const f = await fixture()
    const input = makeInput("execute-once")
    const raw = { privateValue: "pre-admission-only" }
    const execution = makeExecution(input, raw)
    const prepared = OxpLedgerDispatch.prepareRequest({ privateValue: "[redacted]" })
    raw.privateValue = "caller-mutated-after-admission"
    let executions = 0
    let authorizations = 0
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const { db } = yield* Database.Service
          yield* activity.beginReservedWithHistory(input, (handle, writer) =>
            OxpLedgerDispatch.admitReserved(
              writer,
              f.expected,
              events,
              { ...handle, ...input, turnKind: "attributed" },
              prepared,
              execution,
            ),
          )
          const claim = {
            invocationID: input.invocationID,
            hostRunID: input.hostRunID,
            plane: input.plane,
            tool: input.tool,
            action: input.action,
            rootID: input.rootID,
            claimedAt: Date.now(),
            token: token(),
            prepared,
            execution,
          }
          const authorize = () =>
            Effect.sync(() => {
              authorizations++
              return true
            })
          const execute = (args: Readonly<Record<string, unknown>>) =>
            Effect.sync(() => {
              executions++
              return args
            })
          const result = yield* OxpLedgerDispatch.executeOnce(db, f.expected, claim, authorize, execute)
          expect(result).toEqual({
            state: "executed",
            dispatchPermitted: false,
            result: { privateValue: "pre-admission-only" },
          })
          expect(executions).toBe(1)
          expect(authorizations).toBe(2)
          expect(yield* OxpLedgerDispatch.executeOnce(db, f.expected, claim, authorize, execute)).toEqual({
            state: "already_claimed",
            dispatchPermitted: false,
          })
          expect(executions).toBe(1)
          const row = yield* db.get<{ execution_digest: string }>(
            "SELECT execution_digest FROM oxp_ledger_dispatch_claim",
          )
          expect(row?.execution_digest).toBe(execution.digest)
          expect(JSON.stringify(row)).not.toContain("pre-admission-only")
        }).pipe(Effect.provide(app(f.expected)), Effect.timeout("20 seconds")),
      )
    } finally {
      await f.close()
    }
  }, 30_000)

  test("permission revocation after claim denies execution and permanently consumes its claim", async () => {
    const f = await fixture()
    const input = makeInput("revoked")
    const execution = makeExecution(input)
    const prepared = OxpLedgerDispatch.prepareRequest({ redacted: true })
    let checks = 0
    let executed = 0
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const { db } = yield* Database.Service
          yield* activity.beginReservedWithHistory(input, (handle, writer) =>
            OxpLedgerDispatch.admitReserved(
              writer,
              f.expected,
              events,
              { ...handle, ...input, turnKind: "attributed" },
              prepared,
              execution,
            ),
          )
          const claim = {
            invocationID: input.invocationID,
            hostRunID: input.hostRunID,
            plane: input.plane,
            tool: input.tool,
            action: input.action,
            rootID: input.rootID,
            claimedAt: Date.now(),
            token: token(),
            prepared,
            execution,
          }
          const verify = () => Effect.sync(() => ++checks === 1)
          const execute = () =>
            Effect.sync(() => {
              executed++
              return "must-not-run"
            })
          expect(yield* OxpLedgerDispatch.executeOnce(db, f.expected, claim, verify, execute)).toEqual({
            state: "revoked_after_claim",
            dispatchPermitted: false,
          })
          expect(executed).toBe(0)
          expect(yield* OxpLedgerDispatch.inspect(db, f.expected, input.invocationID)).toEqual({
            state: "claimed",
            dispatchPermitted: false,
          })
          expect(
            yield* OxpLedgerDispatch.executeOnce(db, f.expected, claim, () => Effect.succeed(true), execute),
          ).toEqual({ state: "already_claimed", dispatchPermitted: false })
          expect(executed).toBe(0)
        }).pipe(Effect.provide(app(f.expected)), Effect.timeout("20 seconds")),
      )
    } finally {
      await f.close()
    }
  }, 30_000)

  test("an uncertain external executor failure cannot be replayed by a second claim", async () => {
    const f = await fixture()
    const input = makeInput("ambiguous-execution")
    const prepared = OxpLedgerDispatch.prepareRequest({ safeHistory: "[redacted]" })
    const execution = makeExecution(input, { original: "opaque-executable-argument" })
    let executions = 0
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const { db } = yield* Database.Service
          yield* activity.beginReservedWithHistory(input, (handle, writer) =>
            OxpLedgerDispatch.admitReserved(
              writer,
              f.expected,
              events,
              { ...handle, ...input, turnKind: "attributed" },
              prepared,
              execution,
            ),
          )
          const claim = {
            invocationID: input.invocationID,
            hostRunID: input.hostRunID,
            plane: input.plane,
            tool: input.tool,
            action: input.action,
            rootID: input.rootID,
            claimedAt: Date.now(),
            token: token(),
            prepared,
            execution,
          }
          const uncertain = yield* Effect.exit(
            OxpLedgerDispatch.executeOnce(
              db,
              f.expected,
              claim,
              () => Effect.succeed(true),
              () =>
                Effect.gen(function* () {
                  executions++
                  return yield* Effect.fail(new Error("external response lost; mutation outcome unknown"))
                }),
            ),
          )
          expect(uncertain._tag).toBe("Failure")
          expect(executions).toBe(1)
          expect(yield* OxpLedgerDispatch.inspect(db, f.expected, input.invocationID)).toEqual({
            state: "claimed",
            dispatchPermitted: false,
          })
          expect(
            yield* OxpLedgerDispatch.executeOnce(
              db,
              f.expected,
              claim,
              () => Effect.succeed(true),
              () =>
                Effect.sync(() => {
                  executions++
                  return "duplicate forbidden"
                }),
            ),
          ).toEqual({ state: "already_claimed", dispatchPermitted: false })
          expect(executions).toBe(1)
        }).pipe(Effect.provide(app(f.expected)), Effect.timeout("20 seconds")),
      )
    } finally {
      await f.close()
    }
  }, 30_000)
})
