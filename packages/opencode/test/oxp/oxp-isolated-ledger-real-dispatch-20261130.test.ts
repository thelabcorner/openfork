/**
 * P8 SOURCE-ONLY real OxpServer dispatcher against a TEST-ONLY private OXP
 * ledger recorder. This MUST NOT be imported by installed OXP/HTTP/ACP graphs.
 *
 * Every tool dispatch uses the genuine OxpServer and OxpCapability/Root/Authority
 * services; the bridge is deliberately an injected test recorder. It calls
 * the previously verified Core OxpLedgerCall durable one-time CLAIM, and the
 * built-in server's executeClaimed seam before any external read/find/write.
 * No native Session activity or EventV2 fallback is possible.
 *
 * No signed provenance, complete production host routing, old-binary
 * exclusion, cross-process restart, or installed release is asserted.
 */
import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { isDeepStrictEqual } from "node:util"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Cause, Effect, Exit, Layer } from "effect"
import { eq, sql } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { Global } from "@opencode-ai/core/global"
import { RuntimeOwner } from "@opencode-ai/core/runtime-owner"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { Goal } from "@opencode-ai/schema/goal"
import { Goal as GoalCore } from "@opencode-ai/core/goal"
import { GoalTable, GoalFocusTable, GoalEventTable } from "@opencode-ai/core/goal/sql"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionSearch } from "@opencode-ai/core/session/search"
import { SessionTodoRepository } from "@opencode-ai/core/session/todo-repository"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { SessionTable, MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerAdmissionCoordinator } from "@opencode-ai/core/oxp-activity/ledger-admission-coordinator"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpActivityIdentity } from "@/oxp/activity-identity"
import { OxpActivityRecorder } from "@/oxp/activity-recorder"
import { OxpPrivateLedgerRecorder } from "@/oxp/private-ledger-recorder"
import { OxpPrivateLedgerPlane } from "@/oxp/private-ledger-plane"
import { OxpLedgerClaimAuthority } from "@/oxp/ledger-claim-authority"
import { OxpAgentCatalog } from "@/oxp/agent-catalog"
import { OxpConfig } from "@/oxp/config"
import { OxpError } from "@/oxp/error"
import { OxpMcpControl } from "@/oxp/mcp-control"
import { OxpModelCatalog } from "@/oxp/model-catalog"
import { OxpRequestControl } from "@/oxp/request-control"
import { OxpRoot } from "@/oxp/root"
import { OxpServer } from "@/oxp/server"
import { OxpSessionControl } from "@/oxp/session-control"
import { OxpSystemOneControl } from "@/oxp/system-one-control"
import { OxpWorkerControl } from "@/oxp/worker-control"
import { OxpLedgerHistoryRead } from "@/server/routes/instance/httpapi/handlers/ledger-history-read"
import { OxpLedgerOriginalEventHeaders } from "@/server/routes/instance/httpapi/handlers/ledger-original-event-headers"
import { OxpLedgerHttpInspection } from "@/server/routes/instance/httpapi/handlers/ledger-http-inspection"

const noSessionControl = Layer.succeed(OxpSessionControl.Service, OxpSessionControl.Service.of({
  pause: () => Effect.die("must never use real Session pause"), resume: () => Effect.die("must never use Session resume"),
  abort: () => Effect.die("must never use Session abort"), archive: () => Effect.die("must never use Session archive"),
  unarchive: () => Effect.die("must never use Session unarchive"), delete: () => Effect.die("must never use Session delete"),
  setSelection: () => Effect.die("must never use Session selection"), steer: () => Effect.die("must never use Session steering"),
  send: () => Effect.die("must never use Session send"), turn: () => Effect.die("must never use Session turn"),
  backgroundSubagents: () => Effect.die("must never use Session subagents"),
  todoGet: () => Effect.die("must never use Session todo"), todoSet: () => Effect.die("must never use Session todo"),
  checkpoint: () => Effect.die("must never use Session checkpoint"), goal: () => Effect.die("must never use Session goal"),
}))
const noRequestControl = Layer.succeed(OxpRequestControl.Service, OxpRequestControl.Service.of({
  list: () => Effect.die("must never read native request"),
  replyPermission: () => Effect.die("must never change native permission"),
  answerQuestion: () => Effect.die("must never answer native question"),
  rejectQuestion: () => Effect.die("must never reject native question"),
}))
const noWorkerControl = Layer.succeed(OxpWorkerControl.Service, OxpWorkerControl.Service.of({
  resolveSelection: () => Effect.die("must never resolve native worker"),
  start: () => Effect.die("must never start native worker"),
  continue: () => Effect.die("must never continue native worker"),
  setSelection: () => Effect.die("must never select native worker"),
  wait: () => Effect.die("must never wait native worker"),
  result: () => Effect.die("must never read native worker"),
  cancel: () => Effect.die("must never cancel native worker"),
  batchStart: () => Effect.die("must never batch start native worker"),
  batchContinue: () => Effect.die("must never batch continue native worker"),
  batchWait: () => Effect.die("must never batch wait native worker"),
  batchCancel: () => Effect.die("must never batch cancel native worker"),
}))
const noMcpControl = Layer.succeed(OxpMcpControl.Service, OxpMcpControl.Service.of({
  status: () => Effect.die("must never read native MCP"),
  activate: () => Effect.die("must never activate MCP"),
  release: () => Effect.die("must never release MCP"),
  list: () => Effect.die("must never list native MCP"),
  call: () => Effect.die("must never call native MCP"),
}))
const noAgentCatalog = Layer.succeed(OxpAgentCatalog.Service, OxpAgentCatalog.Service.of({
  list: () => Effect.die("must never read installed agent catalog"),
}))
const noModelCatalog = Layer.succeed(OxpModelCatalog.Service, OxpModelCatalog.Service.of({
  list: () => Effect.die("must never read installed model catalog"),
}))
const noSystemOneControl = Layer.succeed(OxpSystemOneControl.Service, OxpSystemOneControl.Service.of({
  infer: () => Effect.die("must never call System One"),
}))
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openfork-p8-isolated-real-host-"))
  const configDir = path.join(dir, ".config")
  const stateDir = path.join(dir, ".state")
  await fs.mkdir(configDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })
  const main = path.join(dir, "native.sqlite")
  const native = new Sqlite(main, { create: true })
  // Database.layerFromPath performs the production native Session migration;
  // its new-file admission refuses a nonempty non-Session test canary schema.
  native.exec("PRAGMA journal_mode=WAL")
  native.close()
  const canonicalMainFilename = await fs.realpath(main)
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const expected = { canonicalMainFilename, generation: 75, manifestDigest: "ab".repeat(32) }
  const db = new Sqlite(ledger, { create: true })
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON")
  for (const item of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(item.sql)
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) db.exec(item.sql)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  db.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,75,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  db.close()
  return {
    dir, configDir, stateDir, main, ledger, expected,
    workspace: path.join(dir, "workspace"),
    close: () => fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }),
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

const direct = OxpLedgerClaimAuthority.REVIEWED_TOOLS
function historyFailure(reason: string) {
  return new OxpError.HistoryUnavailable({
    detail: "P8 isolated test ledger: " + reason + "; tool was not dispatched",
    metadata: { dispatchAttempted: false },
  })
}
function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>) : undefined
}

/** ONLY used by the disposable test-layer override, never an installed owner. */
interface ProbeViolation {
  readonly doubleForward?: boolean
  readonly dropAcknowledgedHandle?: boolean
  /** Simulate an unacknowledged terminal COMMIT AFTER genuine external dispatch. */
  readonly refuseTerminalSettlement?: boolean
  /** Test-only loss of durable terminal ACK after an error/denial. */
  readonly refuseErrorSettlement?: boolean
  /** Test-only abrupt process exit; never configured by an installed runtime. */
  readonly crash?: {
    readonly phase: "admitted" | "claimed" | "executed"
    readonly marker: string
    readonly invocationID: OxpActivitySchema.InvocationID
  }
}
type CrashReceipt = {
  readonly stage: "admitted" | "claimed" | "executed"
  readonly ack: OxpLedgerCall.Admitted
  readonly input: OxpLedgerCall.Input
}
function crashMarker(file: string, receipt: CrashReceipt) {
  // A disposable test-only marker; fsync the witness before an intentional
  // abrupt exit so the parent can distinguish a reached cutpoint from a
  // failed bootstrap. Source of truth remains the original private SQLite.
  const fd = openSync(file, "w")
  try {
    writeSync(fd, JSON.stringify(receipt))
    fsyncSync(fd)
  } finally { closeSync(fd) }
}
const privateTestRecorder = (probe: ProbeViolation = {}) => Layer.effect(
  OxpActivityRecorder.Service,
  Effect.gen(function* () {
    const domain = yield* OxpLedgerDomain.Service
    OxpLedgerDomain.requireLiveOwner(domain)
    const queue = yield* OxpLedgerAdmissionCoordinator.make(domain, { capacity: 24 })
    const acknowledged = new Map<string, OxpLedgerCall.Admitted>()
    // Test-only evidence of a mutating Session request call crossing the
    // immutable, owner-checked post-CLAIM dispatcher boundary. If the leaf
    // later errors without an unambiguous commit receipt, its outcome is
    // UNKNOWN even when the error lacks an "ambiguous" metadata hint.
    const requestMutationsDispatched = new Set<string>()
    const begin: OxpActivityRecorder.Interface["begin"] = (input) =>
      Effect.gen(function* () {
        if (!direct.has(input.tool)) return yield* historyFailure("unsupported tool cannot bypass claim")
        const data = record(input.args)
        if (!data) return yield* historyFailure("tool arguments must be a JSON object")
        const original: OxpLedgerCall.Input = {
          turnKind: "unattributed",
          beginning: {
            invocationID: probe.crash?.invocationID ?? OxpActivitySchema.nextInvocationID(),
            startedAt: Date.now(),
            hostRunID: "p8-isolated-real-host",
            plane: input.tool === "openfork_request" ? "supervision"
              : input.tool === "openfork_worker" ? "delegation" : "augmentation",
            tool: input.tool,
            ...((input.tool === "openfork_request" || input.tool === "openfork_worker") &&
              typeof data.action === "string" ? { action: data.action } : {}),
            ...(typeof data.rootID === "string" ? { rootID: data.rootID } : {}),
            detail: { args: { redacted: true, source: "p8-source-only" } },
          },
          historyRequest: { tool: input.tool, args: { redacted: true, source: "p8-source-only" } },
          executableArgs: data,
        }
        const prepared = OxpLedgerCall.prepare(original)
        const ack = yield* queue.admit(prepared)
        acknowledged.set(ack.invocationID, ack)
        if (probe.crash) {
          crashMarker(probe.crash.marker, { stage: "admitted", ack, input: original })
          if (probe.crash.phase === "admitted") process.exit(73)
        }
        // Deliberately defective producer: a committed history ACK is lost
        // before the caller sees it. Host must refuse before dispatch.
        if (probe.dropAcknowledgedHandle) return undefined
        return { activityID: ack.activityID, invocationID: ack.invocationID }
      }).pipe(Effect.catchCause(() => Effect.fail(historyFailure("atomic admission failed or uncertain"))))

    const executeClaimed: NonNullable<OxpActivityRecorder.Interface["executeClaimed"]> = (
      handle, input, verifyAuthority, dispatch,
    ) => Effect.gen(function* () {
      if (!handle || !direct.has(input.tool)) return yield* historyFailure("no acknowledged original admission")
      const ack = acknowledged.get(handle.invocationID)
      if (!ack || ack.activityID !== handle.activityID) return yield* historyFailure("missing immutable admission receipt")
      const executed = yield* OxpLedgerCall.executeOnce(domain, ack,
        (intent) => verifyAuthority(intent.readArgs()),
        (boundArgs) => probe.crash?.phase === "claimed"
          ? Effect.sync(() => {
              const witness = JSON.parse(readFileSync(probe.crash!.marker, "utf8")) as CrashReceipt
              crashMarker(probe.crash!.marker, { ...witness, stage: "claimed" })
              process.exit(73)
            })
          : Effect.suspend(() => {
              const action = record(boundArgs)?.action
              if (input.tool === "openfork_request" && (
                action === "reply_permission" || action === "answer_question" || action === "reject_question"
              )) requestMutationsDispatched.add(handle.invocationID)
              return dispatch(boundArgs)
            }))
      if (executed.state === "executed") {
        if (probe.crash?.phase === "executed") {
          const witness = JSON.parse(readFileSync(probe.crash.marker, "utf8")) as CrashReceipt
          crashMarker(probe.crash.marker, { ...witness, stage: "executed" })
          process.exit(73)
        }
        if (probe.doubleForward) {
          // Deliberately defective producer: tries to call the SAME external
          // callback a second time after already consuming its durable claim.
          const duplicate = yield* Effect.exit(dispatch(input.args))
          if (Exit.isSuccess(duplicate)) return yield* historyFailure("host allowed a second external dispatch")
          const error = Cause.squash(duplicate.cause)
          if (!OxpError.isError(error) || error._tag !== "OXP_HISTORY_UNAVAILABLE") {
            return yield* historyFailure("duplicate forwarding was not explicitly refused")
          }
        }
        return executed.result
      }
      return yield* historyFailure("durable pre-dispatch check refused: " + executed.state)
    }).pipe(
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause)
        return Effect.fail(OxpError.isError(error)
          ? error
          : historyFailure("claim commit or dispatch outcome failed/unknown"))
      }),
    )
    const success: OxpActivityRecorder.Interface["success"] = (handle, _input, result) =>
      Effect.gen(function* () {
        const ack = handle && acknowledged.get(handle.invocationID)
       if (!ack) return yield* Effect.die(new Error("P8 missing settlement receipt"))
         if (probe.refuseTerminalSettlement) {
           return yield* Effect.die(new Error("P8 deliberate terminal EventV2 settlement ACK loss"))
         }
         yield* OxpLedgerCall.settle(domain, ack, {
          status: result.mutation?.committed === true ? "committed" : "success",
          mutationAttempted: result.mutation?.attempted === true,
          mutationCommitted: result.mutation?.committed === true,
          completedAt: Date.now(),
          outcome: { redacted: true, source: "p8-source-only", status: "success" },
        })
      }).pipe(Effect.orDie)
    const failure: OxpActivityRecorder.Interface["failure"] = (handle, _input, error) =>
      Effect.gen(function* () {
         const ack = handle && acknowledged.get(handle.invocationID)
         if (!ack) return
         if (probe.refuseErrorSettlement) {
           return yield* Effect.die(new Error("P8 deliberate ERROR EventV2 settlement ACK loss"))
         }
         const committed = error.metadata?.committed === true
        // A timed-out/cancelled process stdin write can have delivered a
        // PREFIX. "Failed" would falsely assert that no external effect
        // occurred and invite a replay under a new invocation identity.
        const ambiguous = committed || error.metadata?.ambiguous === true ||
          (handle !== undefined && requestMutationsDispatched.has(handle.invocationID))
        yield* OxpLedgerCall.settle(domain, ack, {
          status: ambiguous ? "ambiguous_external_result" : "failed",
          mutationAttempted: ambiguous,
          mutationCommitted: committed,
          errorCode: error._tag,
          completedAt: Date.now(),
          outcome: {
            redacted: true, source: "p8-source-only",
            status: ambiguous ? "ambiguous_external_result" : "error",
          },
        })
      }).pipe(Effect.orDie)

    return OxpActivityRecorder.Service.of({
      begin, executeClaimed, success, failure,
      registerSession: () => Effect.succeed({ persisted: false }),
      resolveSession: () => Effect.succeed(undefined),
    })
  }),
)

// This test intentionally starts genuine separate Bun processes. If another
// feature introduces an ESM initialization cycle into OxpServer's large
// dependency graph, name the missing dependency before LayerNode.compile's
// otherwise opaque "node.dependencies" TypeError. No production graph changes.
function assertTestGraph(root: { readonly name: string; readonly dependencies: readonly any[] } | undefined) {
  const seen = new Set<unknown>()
  const visit = (node: typeof root, parent: string) => {
    if (!node || !Array.isArray(node.dependencies)) {
      throw new Error("P8 isolated test graph has an uninitialized dependency below " + parent)
    }
    if (seen.has(node)) return
    seen.add(node)
    node.dependencies.forEach((child, index) => visit(child, node.name + "[" + index + "]"))
  }
  visit(root, "root")
}

const candidateRecorderNode = makeGlobalNode({
  service: OxpActivityRecorder.Service,
  layer: OxpPrivateLedgerRecorder.sourceCandidateLayer,
  deps: [OxpActivityIdentity.node, OxpConfig.node, RuntimeOwner.node],
} as any)

function buildLayer(
  f: Fixture,
  probe: ProbeViolation = {},
  requestControl: Layer.Layer<OxpRequestControl.Service> = noRequestControl,
  workerControl: Layer.Layer<OxpWorkerControl.Service> = noWorkerControl,
  useSourceRecorder = false,
  sessionControl: Layer.Layer<OxpSessionControl.Service> = noSessionControl,
) {
  assertTestGraph(OxpServer.node)
  const graph = AppNodeBuilder.build(
    LayerNode.group([
       CrossSpawnSpawner.node,
        OxpServer.node,
        // Core Goal source-only mutation tests need the SAME disposable
        // Database/Session owner graph as the actual OXP dispatcher. No native
        // Goal.Service or private ledger is mounted in the installed product.
        GoalCore.node,
        // P8.9 direct receipt-lifecycle assertions need the SAME overridden
       // recorder instance that OxpServer uses, not a second isolated layer.
       OxpActivityRecorder.node,
       OxpRoot.node,
       OxpConfig.node,
       Database.node,
     ]),
    [
      [Global.node, Global.layerWith({ config: f.configDir, state: f.stateDir })],
      [Database.node, Database.layerFromPath(f.main)],
        [OxpSessionControl.node, sessionControl],
       [OxpRequestControl.node, requestControl],
       [OxpWorkerControl.node, workerControl],
      [OxpMcpControl.node, noMcpControl],
      [OxpAgentCatalog.node, noAgentCatalog],
      [OxpModelCatalog.node, noModelCatalog],
      [OxpSystemOneControl.node, noSystemOneControl],
       [OxpActivityRecorder.node, useSourceRecorder
         ? candidateRecorderNode : privateTestRecorder(probe)],
    ],
  )
  // Provide AND expose the exact same privately owned domain to the test's
  // read-only HTTP history assertions. Do not acquire a second Flock owner.
  return Layer.provideMerge(graph, OxpLedgerDomain.candidateLayer(f.expected))
}
async function runFixture(
  task: (f: Fixture) => Effect.Effect<
    void, unknown, OxpServer.Service | OxpConfig.Service | OxpRoot.Service | Database.Service |
      OxpLedgerDomain.Service | OxpActivityRecorder.Service | GoalCore.Service
  >,
  probe: ProbeViolation = {},
  requestControl: Layer.Layer<OxpRequestControl.Service> = noRequestControl,
  workerControl: Layer.Layer<OxpWorkerControl.Service> = noWorkerControl,
  useSourceRecorder = false,
  sessionControl: Layer.Layer<OxpSessionControl.Service> = noSessionControl,
) {
  const f = await fixture()
  try {
    const provided = task(f).pipe(Effect.provide(
      buildLayer(f, probe, requestControl, workerControl, useSourceRecorder, sessionControl),
    ))
    // AppNodeBuilder's override typing does not expose the extra recorder
    // test-root service, although LayerNode.group does provide it at runtime.
    // P8.9 tests verify that SAME service/instance through the real SQL owner;
    // limit this cast to the disposable fixture harness, never product code.
    await Effect.runPromise(Effect.scoped(provided as Effect.Effect<void, unknown, never>))
  } finally { await f.close() }
}
type Outcome = {
  readonly isError: boolean
  readonly errorCode?: string
  readonly output: string
  readonly data?: Readonly<Record<string, unknown>>
  readonly mutation?: { readonly attempted: boolean; readonly committed: boolean }
}
async function invoke(server: OxpServer.Interface, name: string, args: unknown,
  meta?: Readonly<Record<string, unknown>>): Promise<Outcome> {
  const executed = await server.execute(name, args, meta, new AbortController().signal)
  const structured = executed.result.structuredContent as Record<string, unknown> | undefined
  const error = structured?.error as Record<string, unknown> | undefined
  return {
    isError: executed.result.isError === true,
    ...(typeof error?.code === "string" ? { errorCode: error.code } : {}),
    ...(record(structured?.data) ? { data: record(structured?.data) } : {}),
    output: executed.result.content
      .filter((item): item is { type: "text"; text: string } => item.type === "text")
      .map((item) => item.text).join("\n"),
    ...(structured?.mutation ? { mutation: structured.mutation as Outcome["mutation"] } : {}),
  }
}
function assertPrivateLedger(f: Fixture) {
  const native = new Sqlite(f.main, { readonly: true, create: false })
  const ledger = new Sqlite(f.ledger, { readonly: true, create: false })
  try {
    // Native Session migrations legitimately CREATE the legacy OXP table;
    // the invariant is ZERO OXP invocation ROWS on that physical writer.
    const first = native.query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM oxp_invocation",
    ).get()
    const data = {
      nativeInvocations: first?.n,
      invocations: ledger.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oxp_invocation").get()?.n,
      admitted: ledger.query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM event WHERE type LIKE 'oxpHistory.invocation.admitted%'",
      ).get()?.n,
      claimed: ledger.query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM oxp_ledger_dispatch_claim WHERE state='claimed'",
      ).get()?.n,
      settled: ledger.query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM oxp_history_payload WHERE settled_seq IS NOT NULL",
      ).get()?.n,
    }
    return data
  } finally { ledger.close(); native.close() }
}

/**
 * This single test file is also a TEST-ONLY child-process entrypoint.
 * Bun runs the subprocess as a script, not as a test registration. Crucially
 * the same real OxpServer and same reviewed private ledger test layer are
 * reused, so a cross-process failure cannot hide in a different fake adapter.
 */
async function isolatedChild() {
  const mode = process.env.OXP_P8_TEST_CHILD
  const dir = process.env.OXP_P8_TEST_FIXTURE
  const phase = process.env.OXP_P8_TEST_PHASE as NonNullable<ProbeViolation["crash"]>["phase"]
  const marker = process.env.OXP_P8_TEST_MARKER
  const id = process.env.OXP_P8_TEST_ID as OxpActivitySchema.InvocationID
  if (!dir || !marker || !id || !["admitted", "claimed", "executed"].includes(phase)) {
    throw new Error("P8 test-only child invocation is incomplete")
  }
  const canonicalMainFilename = await fs.realpath(path.join(dir, "native.sqlite"))
  const f: Fixture = {
    dir,
    main: canonicalMainFilename,
    ledger: OxpLedger.filename(canonicalMainFilename),
    configDir: path.join(dir, ".config"),
    stateDir: path.join(dir, ".state"),
    workspace: path.join(dir, "workspace"),
    expected: { canonicalMainFilename, generation: 75, manifestDigest: "ab".repeat(32) },
    close: () => Promise.resolve(),
  }
  if (mode === "recover") {
    const witness = JSON.parse(readFileSync(marker, "utf8")) as CrashReceipt
    const proof = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const domain = yield* OxpLedgerDomain.Service
      const prepared = OxpLedgerCall.prepare(witness.input)
      const admission = yield* OxpLedgerCall.reconcile(domain, prepared)
      if (admission.status !== "admitted" || admission.dispatchPermitted) {
        throw new Error("recovered original admission is missing, altered, or grants replay")
      }
      const claim = yield* OxpLedgerDispatch.inspect(
        domain.database.readDb, domain.expected, witness.ack.invocationID,
      )
      if (claim.state !== (phase === "admitted" ? "admitted" : "claimed") ||
          claim.dispatchPermitted) {
        throw new Error("durable claimed state changed or grants replay after process exit")
      }
      const settlement = yield* OxpLedgerCall.reconcileSettlement(domain, {
        invocationID: witness.ack.invocationID,
        activityID: witness.ack.activityID,
        hostRunID: "p8-isolated-real-host",
      })
      if (settlement.state !== "running" || settlement.retryPermitted ||
          settlement.dispatchPermitted) {
        throw new Error("crash recovery incorrectly reported a new dispatch or terminal write")
      }
      const history = yield* OxpLedgerHistoryRead.read(domain, witness.ack.invocationID)
      if (history?.outcome !== undefined ||
          !isDeepStrictEqual(history?.request, witness.input.historyRequest)) {
        throw new Error("original private EventV2 admitted payload was changed by process exit")
      }
      const repeated = yield* Effect.exit(OxpLedgerCall.admit(domain, prepared))
      if (Exit.isSuccess(repeated)) {
        throw new Error("original invocation was illegally re-admitted after process exit")
      }
      // The serialized former acknowledgment has the EXACT public fields,
      // but no in-process WeakMap receipt and therefore cannot CLAIM again.
      let invoked = 0
      try {
        OxpLedgerCall.executeOnce(
          domain, witness.ack,
          () => Effect.succeed(true),
          () => Effect.sync(() => { invoked++ }),
        )
        throw new Error("serialized former ACK illegally authorized a second execution")
      } catch (cause) {
        if (!(cause instanceof OxpLedgerCall.LedgerCallRejected)) throw cause
      }
      if (invoked !== 0) throw new Error("external callback reached after restart")
      return { claim: claim.state, settlement: settlement.state, replayDenied: true }
    }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    process.stdout.write(JSON.stringify({ p8Recovery: proof }) + "\n")
    return
  }
  if (mode !== "crash" && mode !== "fresh") throw new Error("unexpected P8 child mode")
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const server = yield* OxpServer.Service
    const roots = yield* OxpRoot.Service
    const config = yield* OxpConfig.Service
    yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
    const root = yield* roots.approve(f.workspace)
    yield* config.setEnabled(true)
    yield* config.setGrant({ read: true, write: true })
    const output = yield* Effect.promise(() => invoke(server, "write", {
      rootID: root.id,
      path: mode === "fresh" ? `fresh-after-${phase}.txt` : `crashed-${phase}.txt`,
      content: mode === "fresh" ? "fresh-after-restart" : "crashed-real-external-write",
    }))
    if (mode === "crash") throw new Error("expected abrupt P8 process exit did not happen")
    if (output.isError || output.mutation?.committed !== true) {
      throw new Error("a fresh original real OXP invocation did not work after process restart")
    }
  }).pipe(Effect.provide(buildLayer(f, mode === "crash"
    ? { crash: { phase, marker, invocationID: id } }
    : {})))))
}

if (process.env.OXP_P8_TEST_CHILD) {
  try {
    await isolatedChild()
  } catch (error) {
    process.stderr.write("[P8 test-only child] " +
      (error instanceof Error ? (error.stack ?? error.message).slice(0, 3000) : "unknown failure") + "\n")
    process.exitCode = 74
  }
}

function crashProcess(
  f: Fixture,
  mode: "crash" | "recover" | "fresh",
  phase: NonNullable<ProbeViolation["crash"]>["phase"],
  marker: string,
  invocationID: OxpActivitySchema.InvocationID,
) {
  return spawnSync(process.execPath, [import.meta.path], {
    cwd: process.cwd(),
    windowsHide: true,
    encoding: "utf8",
    timeout: 45_000,
    maxBuffer: 1_500_000,
    env: {
      ...process.env,
      OXP_P8_TEST_CHILD: mode,
      OXP_P8_TEST_FIXTURE: f.dir,
      OXP_P8_TEST_PHASE: phase,
      OXP_P8_TEST_MARKER: marker,
      OXP_P8_TEST_ID: invocationID,
    },
  })
}

if (!process.env.OXP_P8_TEST_CHILD) describe("P8 SOURCE-ONLY real OxpServer dispatch + isolated ledger, NO live route", () => {
  test("native SQLite writer locked: real read/find/write authorized, each claim once and full private original EventV2 persisted", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const nativeService = yield* Database.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      yield* Effect.promise(() => fs.writeFile(path.join(f.workspace, "hello.txt"), "isolated-real-p8\n"))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      expect(nativeService.filename).toBe(f.main)
      const lock = new Sqlite(f.main, { create: false })
      lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const [read, found, wrote] = yield* Effect.promise(() => Promise.all([
          invoke(server, "read", { rootID: root.id, path: "hello.txt" }),
          invoke(server, "find", { rootID: root.id, grep: "isolated-real-p8" }),
          invoke(server, "write", { rootID: root.id, path: "p8-write.txt", content: "exactly once\n" }),
        ]))
        expect(read.isError).toBe(false)
        expect(read.output).toContain("isolated-real-p8")
        expect(found.isError).toBe(false)
        expect(found.output).toContain("hello.txt")
        expect(wrote.isError).toBe(false)
        expect(wrote.mutation).toMatchObject({ attempted: true, committed: true })
        expect(yield* Effect.promise(() => fs.readFile(path.join(f.workspace, "p8-write.txt"), "utf8")))
          .toBe("exactly once\n")
        const state = assertPrivateLedger(f)
        expect(state).toEqual({
          nativeInvocations: 0, invocations: 3, admitted: 3, claimed: 3, settled: 3,
        })
        // Reuse the REAL HTTP original EventV2 decoder on the SAME scoped
        // private ledger while the native writer is still locked.
        const domain = yield* OxpLedgerDomain.Service
        const ids = yield* domain.database.readDb.all<{ id: OxpActivitySchema.InvocationID }>(
          "SELECT id FROM oxp_invocation",
        )
        expect(ids).toHaveLength(3)
        for (const row of ids) {
          const payload = yield* OxpLedgerHistoryRead.read(domain, row.id)
          expect(payload?.request).toMatchObject({
            args: { redacted: true, source: "p8-source-only" },
          })
          expect(payload?.outcome).toMatchObject({
            redacted: true, source: "p8-source-only", status: "success",
          })
          expect(JSON.stringify(payload)).not.toContain("exactly once")
        }
        expect(lock.inTransaction).toBe(true)
      } finally { lock.exec("ROLLBACK"); lock.close() }
    }))
  }, 75_000)

  test("native WAL locked: claimed edit, batch, Git status and patch dry-run retain original leaf authority", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      yield* Effect.promise(() => fs.writeFile(path.join(f.workspace, "edit-target.txt"), "before\n"))
      const initialized = yield* Effect.sync(() => spawnSync("git", ["init", f.workspace], {
        encoding: "utf8", windowsHide: true, timeout: 15_000,
      }))
      expect(initialized.status).toBe(0)
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true, git: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const edited = yield* Effect.promise(() => invoke(server, "edit", {
          rootID: root.id, path: "edit-target.txt", oldString: "before", newString: "after",
        }))
        expect(edited.isError).toBe(false)
        expect(yield* Effect.promise(() => fs.readFile(path.join(f.workspace, "edit-target.txt"), "utf8"))).toBe("after\n")

        const batch = yield* Effect.promise(() => invoke(server, "openfork_batch", {
          rootID: root.id,
          calls: [
            { id: "readEdited", tool: "read", args: { path: "edit-target.txt" } },
            { id: "findEdited", tool: "find", args: { grep: "after", path: "." } },
          ],
        }))
        expect(batch.isError).toBe(false)
        // The batch's top-level text is a bounded summary; child payloads
        // belong to its structured result, not this text projection.
        expect(batch.output).toContain("2/2 succeeded")

        const git = yield* Effect.promise(() => invoke(server, "git", { rootID: root.id, mode: "status" }))
        expect(git.isError).toBe(false)
        const patch = yield* Effect.promise(() => invoke(server, "patch", {
          rootID: root.id, format: "opencode", apply: false,
          patchText: "*** Begin Patch\n*** Update File: edit-target.txt\n@@\n-after\n+patched\n*** End Patch",
        }))
        expect(patch.isError).toBe(false)
        expect(yield* Effect.promise(() => fs.readFile(path.join(f.workspace, "edit-target.txt"), "utf8"))).toBe("after\n")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 4, admitted: 4, claimed: 4, settled: 4,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }))
  }, 90_000)

  test("private batch preclaim refuses cross-root children without dispatching any leaf", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      yield* Effect.promise(() => fs.writeFile(path.join(f.workspace, "untouched.txt"), "untouched\n"))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const denied = yield* Effect.promise(() => invoke(server, "openfork_batch", {
        rootID: root.id,
        calls: [
          { id: "sameRoot", tool: "read", args: { path: "untouched.txt" } },
          { id: "otherRoot", tool: "read", args: { path: "untouched.txt", rootID: "other-root-id" } },
        ],
      }))
      expect(denied.isError).toBe(true)
      expect(denied.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 0, settled: 1,
      })
      expect(yield* Effect.promise(() => fs.readFile(path.join(f.workspace, "untouched.txt"), "utf8"))).toBe("untouched\n")
    }))
  }, 45_000)

  test("real OXP dispatcher handles 1/3/6/12 concurrent writes while NATIVE WAL is exclusively writer-locked", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        let total = 0
        for (const clients of [1, 3, 6, 12]) {
          const results = yield* Effect.promise(() =>
            Promise.all(Array.from({ length: clients }, (_, index) => invoke(server, "write", {
              rootID: root.id,
              path: `batch-${clients}-${index}.txt`,
              content: `durably claimed ${clients}/${index}\n`,
            }))),
          )
          expect(results).toHaveLength(clients)
          expect(results.every((x) => !x.isError && x.mutation?.committed === true)).toBe(true)
          for (let index = 0; index < clients; index++) {
            expect(yield* Effect.promise(() => fs.readFile(
              path.join(f.workspace, `batch-${clients}-${index}.txt`), "utf8",
            ))).toBe(`durably claimed ${clients}/${index}\n`)
          }
          total += clients
          expect(assertPrivateLedger(f)).toEqual({
            nativeInvocations: 0,
            invocations: total, admitted: total, claimed: total, settled: total,
          })
        }
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }))
  }, 90_000)

  test("approved root cannot escape physical workspace after durable claim; original error settles privately", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const escaped = yield* Effect.promise(() => invoke(server, "write", {
        rootID: root.id, path: "../unauthorized.txt", content: "must-not-create",
      }))
      expect(escaped.isError).toBe(true)
      expect(escaped.errorCode).toBe("OXP_PATH_ESCAPE")
      expect(existsSync(path.join(f.dir, "unauthorized.txt"))).toBe(false)
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
      })
    }))
  }, 45_000)

  test("unbound process handle/control surfaces cannot bypass the private ledger claim by calling real OXP dispatch", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true, process: true })
      const rejected = yield* Effect.promise(() => invoke(server, "process", {
        rootID: root.id, action: "status", handle: "proc_unknown",
      }))
      expect(rejected.isError).toBe(true)
      expect(rejected.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 0, settled: 1,
      })
    }))
  }, 45_000)

  test("native WAL locked: claimed process start/list execute with exact root grant and no duplicate child side effect", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, process: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const started = yield* Effect.promise(() => invoke(server, "process", {
          action: "start",
          rootID: root.id,
          mode: "foreground",
          yieldMs: 15_000,
          argv: [
            process.execPath,
            "-e",
            "require('node:fs').appendFileSync('p8-process-exactly-once.txt', '1')",
          ],
        }))
        expect(started.isError).toBe(false)
        expect(yield* Effect.promise(() => fs.readFile(
          path.join(f.workspace, "p8-process-exactly-once.txt"), "utf8",
        ))).toBe("1")
        const listed = yield* Effect.promise(() => invoke(server, "process", {
          action: "list", rootID: root.id,
        }))
        expect(listed.isError).toBe(false)
        expect(listed.output).toContain("proc_")
        // The existing private original-history writer and durable claim
        // remain independent of the permanently locked native Session WAL.
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 2, admitted: 2, claimed: 2, settled: 2,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }))
  }, 90_000)

  test("native WAL locked: live process status/poll/stdin/wait/remove/kill each requires a private durable claim", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ process: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const started = yield* Effect.promise(() => invoke(server, "process", {
          action: "start", rootID: root.id, mode: "background",
          argv: [process.execPath, "-e",
            "process.stdin.once('data', (data) => { require('node:fs').appendFileSync('p8-stdin-once.txt', data); process.stdout.write('RECEIVED'); process.exit(0); })"],
        }))
        expect(started.isError).toBe(false)
        const handle = started.data?.handle
        if (typeof handle !== "string") throw new Error("real private process start did not return a handle")
        expect(handle).toStartWith("proc_")
        const status = yield* Effect.promise(() => invoke(server, "process", { action: "status", handle }))
        expect(status.isError).toBe(false)
        expect(status.data?.handle).toBe(handle)
        const poll = yield* Effect.promise(() => invoke(server, "process", {
          action: "poll", handle, offset: 0, maxBytes: 80,
        }))
        expect(poll.isError).toBe(false)
        const wrote = yield* Effect.promise(() => invoke(server, "process", {
          action: "write", handle, chars: "only-once-stdin",
        }))
        expect(wrote.isError).toBe(false)
        expect(wrote.mutation).toMatchObject({ attempted: true, committed: true })
        const waited = yield* Effect.promise(() => invoke(server, "process", {
          action: "wait", handle, timeoutMs: 15_000,
        }))
        expect(waited.isError).toBe(false)
        expect(waited.output).toContain("RECEIVED")
        expect(yield* Effect.promise(() => fs.readFile(path.join(f.workspace, "p8-stdin-once.txt"), "utf8")))
          .toBe("only-once-stdin")
        const removed = yield* Effect.promise(() => invoke(server, "process", { action: "remove", handle }))
        expect(removed.isError).toBe(false)
        expect(removed.mutation?.committed).toBe(true)

        const background = yield* Effect.promise(() => invoke(server, "process", {
          action: "start", rootID: root.id, mode: "background",
          argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        }))
        expect(background.isError).toBe(false)
        const running = background.data?.handle
        if (typeof running !== "string") throw new Error("real private background start did not return a handle")
        const killed = yield* Effect.promise(() => invoke(server, "process", {
          action: "kill", handle: running,
        }))
        expect(killed.isError).toBe(false)
        expect(killed.mutation?.committed).toBe(true)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 8, admitted: 8, claimed: 8, settled: 8,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }))
  }, 90_000)

  test("native WAL locked: an ambiguous timed-out stdin write retains its irreversible claim and honest original outcome", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ process: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const started = yield* Effect.promise(() => invoke(server, "process", {
          action: "start", rootID: root.id, mode: "background",
          // A live child with a valid stdin pipe that never consumes its
          // contents. The transport can accept a bounded prefix before it
          // becomes full: the host MUST NOT claim the child read zero bytes.
          argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        }))
        expect(started.isError).toBe(false)
        const handle = started.data?.handle
        if (typeof handle !== "string") throw new Error("no subprocess handle for partial-stdin test")
        let timedOut = false
        try {
          for (let i = 0; i < 16; i++) {
            const wrote = yield* Effect.promise(() => invoke(server, "process", {
              action: "write", handle, chars: "x".repeat(256 * 1024), timeoutMs: 100,
            }))
            if (wrote.isError) {
              expect(wrote.errorCode).toBe("OXP_TIMEOUT")
              timedOut = true
              break
            }
            expect(wrote.mutation?.committed).toBe(true)
          }
          expect(timedOut).toBe(true)
          const privateDb = new Sqlite(f.ledger, { readonly: true, create: false })
          try {
            const rows = privateDb.query<{
              status: string
              mutation_attempted: number
              mutation_committed: number
              error_code: string
              id: string
            }, []>(`SELECT id, status, mutation_attempted, mutation_committed, error_code
                  FROM oxp_invocation WHERE error_code = 'OXP_TIMEOUT'`).all()
            expect(rows).toHaveLength(1)
            expect(rows[0]).toMatchObject({
              status: "ambiguous_external_result", mutation_attempted: 1,
              mutation_committed: 0, error_code: "OXP_TIMEOUT",
            })
            const claims = privateDb.query<{ state: string }, [string]>(
              "SELECT state FROM oxp_ledger_dispatch_claim WHERE invocation_id = ?",
            ).all(rows[0]!.id)
            expect(claims).toEqual([{ state: "claimed" }])
            const domain = yield* OxpLedgerDomain.Service
            const history = yield* OxpLedgerHistoryRead.read(domain, rows[0]!.id as OxpActivitySchema.InvocationID)
            expect(history?.outcome).toMatchObject({
              redacted: true, status: "ambiguous_external_result",
            })
            expect(JSON.stringify(history)).not.toContain("x".repeat(1024))
          } finally { privateDb.close() }
          expect(native.inTransaction).toBe(true)
        } finally {
          const killed = yield* Effect.promise(() => invoke(server, "process", { action: "kill", handle }))
          expect(killed.isError).toBe(false)
        }
      } finally { native.exec("ROLLBACK"); native.close() }
    }))
  }, 105_000)

  test("private handle claim refuses forged root, nonexistent owner and revoked process grant before external action", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const alternative = path.join(f.dir, "other-approved-workspace")
      yield* Effect.promise(() => fs.mkdir(alternative, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      const wrongRoot = yield* roots.approve(alternative)
      yield* config.setEnabled(true)
      yield* config.setGrant({ process: true })
      const started = yield* Effect.promise(() => invoke(server, "process", {
        action: "start", rootID: root.id, mode: "foreground", yieldMs: 10_000,
        argv: [process.execPath, "-e", "process.stdout.write('DONE')"],
      }))
      expect(started.isError).toBe(false)
      const handle = started.data?.handle
      if (typeof handle !== "string") throw new Error("no started process handle")
      for (const denied of [
        { action: "status", handle, rootID: wrongRoot.id },
        { action: "status", handle: "proc_unknown", rootID: root.id },
      ]) {
        const output = yield* Effect.promise(() => invoke(server, "process", denied))
        expect(output.isError).toBe(true)
        expect(output.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
      }
      yield* config.setGrant({ process: false })
      const revoked = yield* Effect.promise(() => invoke(server, "process", { action: "status", handle }))
      expect(revoked.isError).toBe(true)
      expect(revoked.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 4, admitted: 4, claimed: 1, settled: 4,
      })
    }))
  }, 90_000)

  test("native WAL locked: new OXP runtime proves archived handle ownership for status/poll/wait/remove; never revives stdin or kill", async () => {
    const f = await fixture()
    let handle = ""
    try {
      // First scoped host completes a real external process, then releases
      // its live registry and private ledger owner without deleting the
      // separately archived terminal process record.
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const server = yield* OxpServer.Service
        const config = yield* OxpConfig.Service
        const roots = yield* OxpRoot.Service
        yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
        const root = yield* roots.approve(f.workspace)
        yield* config.setEnabled(true)
        yield* config.setGrant({ process: true })
        const started = yield* Effect.promise(() => invoke(server, "process", {
          action: "start", rootID: root.id, mode: "foreground", yieldMs: 15_000,
          argv: [process.execPath, "-e", "process.stdout.write('ARCHIVED-EXACT')"],
        }))
        expect(started.isError).toBe(false)
        if (typeof started.data?.handle !== "string") throw new Error("missing archived process handle")
        handle = started.data.handle
      }).pipe(Effect.provide(buildLayer(f)))))

      // A DIFFERENT real host service graph now sees the exact original
      // archive and the previously persisted private EventV2/claim history.
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const server = yield* OxpServer.Service
        const native = new Sqlite(f.main, { create: false })
        native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
        try {
          for (const input of [
            { action: "status", handle },
            { action: "poll", handle, offset: 0, maxBytes: 32 },
            { action: "wait", handle, timeoutMs: 100, offset: 0, maxBytes: 32 },
          ]) {
            const accepted = yield* Effect.promise(() => invoke(server, "process", input))
            expect(accepted.isError).toBe(false)
            expect(accepted.data?.recovered).toBe(true)
            expect(accepted.output).toContain("ARCHIVED-EXACT")
          }
          for (const denied of [
            { action: "write", handle, chars: "cannot revive" },
            { action: "kill", handle },
          ]) {
            const result = yield* Effect.promise(() => invoke(server, "process", denied))
            expect(result.isError).toBe(true)
            expect(result.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
          }
          const removed = yield* Effect.promise(() => invoke(server, "process", { action: "remove", handle }))
          expect(removed.isError).toBe(false)
          expect(removed.mutation?.committed).toBe(true)
          const gone = yield* Effect.promise(() => invoke(server, "process", { action: "status", handle }))
          expect(gone.isError).toBe(true)
          expect(gone.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
          expect(assertPrivateLedger(f)).toEqual({
            nativeInvocations: 0, invocations: 8, admitted: 8, claimed: 5, settled: 8,
          })
          expect(native.inTransaction).toBe(true)
        } finally { native.exec("ROLLBACK"); native.close() }
      }).pipe(Effect.provide(buildLayer(f)))))
    } finally { await f.close() }
  }, 110_000)

  test("the original native writer remains held while private admitted tools still fail closed on revoked OXP root/grant", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: false })
      const target = path.join(f.workspace, "forbidden.txt")
      const refused = yield* Effect.promise(() => invoke(
        server, "write", { rootID: root.id, path: "forbidden.txt", content: "must-not-create" },
      ))
      expect(refused.isError).toBe(true)
      expect(existsSync(target)).toBe(false)
      const result = assertPrivateLedger(f)
      expect(result).toEqual({ nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 0, settled: 1 })
    }))
  }, 45_000)

  test("locking the PRIVATE ledger denies real OXP mutations before dispatch; non-admitted info remains available", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const hold = new Sqlite(f.ledger, { create: false })
      hold.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const denied = yield* Effect.promise(() =>
          invoke(server, "write", { rootID: root.id, path: "must-not-create.txt", content: "denied" }))
        expect(denied.isError).toBe(true)
        expect(denied.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
        expect(existsSync(path.join(f.workspace, "must-not-create.txt"))).toBe(false)
        const info = yield* Effect.promise(() => invoke(server, "openfork_info", { action: "status" }))
        expect(info.isError).toBe(false)
      } finally { hold.exec("ROLLBACK"); hold.close() }
      expect(assertPrivateLedger(f).invocations).toBe(0)
    }))
  }, 75_000)

  test("lost committed admission handle cannot be treated as permission to dispatch an OXP write", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const response = yield* Effect.promise(() => invoke(server, "write", {
        rootID: root.id, path: "lost-receipt.txt", content: "must-not-create",
      }))
      expect(response.isError).toBe(true)
      expect(response.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
      expect(existsSync(path.join(f.workspace, "lost-receipt.txt"))).toBe(false)
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 0, settled: 0,
      })
    }), { dropAcknowledgedHandle: true })
  }, 45_000)

  test("a defective adapter cannot invoke the same real tool dispatcher twice after one irreversible claim", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const response = yield* Effect.promise(() => invoke(server, "write", {
        rootID: root.id, path: "only-once.txt", content: "one external publication",
      }))
      expect(response.isError).toBe(false)
      expect(response.mutation).toMatchObject({ attempted: true, committed: true })
      expect(yield* Effect.promise(() => fs.readFile(path.join(f.workspace, "only-once.txt"), "utf8")))
        .toBe("one external publication")
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
      })
    }), { doubleForward: true })
  }, 45_000)

  for (const phase of ["admitted", "claimed", "executed"] as const) {
    test(`ABRUPT OS process exit after ${phase}: fresh process cannot replay the original OXP mutation`, async () => {
      const f = await fixture()
      const marker = path.join(f.dir, "crash-receipt.json")
      const id = OxpActivitySchema.nextInvocationID()
      try {
        const killed = crashProcess(f, "crash", phase, marker, id)
        expect(killed.error).toBeUndefined()
        expect({ status: killed.status, stderr: killed.stderr.slice(-600) })
          .toMatchObject({ status: 73 })
        expect(existsSync(marker)).toBe(true)
        const witness = JSON.parse(readFileSync(marker, "utf8")) as CrashReceipt
        expect(witness.stage).toBe(phase)
        expect(witness.ack.invocationID).toBe(id)
        expect(witness.input.beginning.invocationID).toBe(id)
        expect(witness.ack.dispatchPermitted).toBe(false)
        expect(existsSync(path.join(f.workspace, `crashed-${phase}.txt`)))
          .toBe(phase === "executed")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1,
          claimed: phase === "admitted" ? 0 : 1, settled: 0,
        })

        // The native SQLite writer can stay held by another process/thread
        // while the SECOND process reopens only the private pinned generation.
        const native = new Sqlite(f.main, { create: false })
        native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
        try {
          const recovered = crashProcess(f, "recover", phase, marker, id)
          expect(recovered.error).toBeUndefined()
          if (recovered.status === 74) {
            // Diagnostic is read-only and bounded. A fail-closed private owner
            // refusal must tell us whether the previous PID is genuinely live,
            // reused or indeterminate; never clear the protected lease here.
            const lockDir = path.join(f.dir, ".openfork-runtime-locks")
            const lockNames = (await fs.readdir(lockDir).catch(() => []))
              .filter((name) => name.endsWith(".lock")).slice(0, 4)
            const owners = await Promise.all(lockNames.map(async (name) => {
              const base = path.join(lockDir, name)
              const raw = await fs.readFile(path.join(base, "meta.json"), "utf8").catch(() => "")
              let owner: { pid?: number; hostname?: string; createdAt?: string } = {}
              try { owner = JSON.parse(raw) } catch {}
              const heartbeat = await fs.stat(path.join(base, "heartbeat")).catch(() => undefined)
              let liveness = "unknown"
              if (typeof owner.pid === "number") {
                try { process.kill(owner.pid, 0); liveness = "alive" }
                catch (error) { liveness = (error as { code?: string }).code ?? "unknown" }
              }
              const started = owner.pid !== undefined
                ? spawnSync("powershell.exe", [
                    "-NoProfile", "-NonInteractive", "-Command",
                    `[DateTimeOffset]::new((Get-Process -Id ${owner.pid} -ErrorAction Stop).StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`,
                  ], { encoding: "utf8", windowsHide: true, timeout: 3_000 })
                : undefined
              return {
                ownerPID: owner.pid,
                sameHost: owner.hostname === os.hostname(),
                createdAt: owner.createdAt,
                heartbeatAgeMs: heartbeat ? Math.round(Date.now() - heartbeat.mtimeMs) : null,
                liveness,
                birthMs: started?.status === 0 ? Number(started.stdout.trim()) : null,
                birthProbeExit: started?.status,
              }
            }))
            console.error("[P8 crash owner diagnosis]", JSON.stringify({
              phase, parentPID: process.pid, owners, stderr: recovered.stderr.slice(-400),
            }))
          }
          expect({ status: recovered.status, stderr: recovered.stderr.slice(-650) })
            .toMatchObject({ status: 0 })
          expect(recovered.stdout).toContain('"replayDenied":true')
          expect(native.inTransaction).toBe(true)
        } finally {
          native.exec("ROLLBACK")
          native.close()
        }

        // A genuinely NEW invocation is allowed after owner/Flock restart,
        // without resurrecting the original crash window.
        const fresh = crashProcess(f, "fresh", phase, marker, id)
        expect(fresh.error).toBeUndefined()
        expect({ status: fresh.status, stderr: fresh.stderr.slice(-650) })
          .toMatchObject({ status: 0 })
        expect(await fs.readFile(path.join(f.workspace, `fresh-after-${phase}.txt`), "utf8")
          ).toBe("fresh-after-restart")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 2, admitted: 2,
          claimed: phase === "admitted" ? 1 : 2, settled: 1,
        })
      } finally {
        await f.close()
      }
    }, 135_000)
  }
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.4 SOURCE-ONLY claimed request supervision with native WAL locked", () => {
  test("real Session owner resolves all four request actions, declines forged root before CLAIM and admits all-native rootless supervision", async () => {
    const external: string[] = []
    const guard = (target: OxpRequestControl.Target) => Effect.tryPromise({
      try: () => target.commitGuard?.() ?? Promise.resolve(),
      catch: (cause) => cause instanceof Error ? cause : new Error("Session authorization guard failed"),
    })
    const requestControl = Layer.succeed(OxpRequestControl.Service, OxpRequestControl.Service.of({
      list: () => Effect.succeed({ permissions: [], questions: [] }),
       replyPermission: (target, input) => guard(target).pipe(
         Effect.tap(() => Effect.sync(() => {
           external.push("permission:" + input.requestID + ":" + input.reply)
         })),
         Effect.andThen(input.requestID === "per_ambiguous"
           ? Effect.fail(new Error("native permission reply ACK lost after external mutation"))
           : Effect.void),
       ),
      answerQuestion: (target, input) => guard(target).pipe(Effect.tap(() =>
        Effect.sync(() => { external.push("answer:" + input.requestID + ":" + input.answers[0]?.[0]) }))),
      rejectQuestion: (target, input) => guard(target).pipe(Effect.tap(() =>
        Effect.sync(() => { external.push("reject:" + input.requestID) }))),
    }))
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const { db } = yield* Database.Service
      const sessionID = SessionSchema.ID.make("ses_p84_disposable_session")
      const outside = path.join(f.dir, "other-approved-root")
      yield* Effect.promise(() => Promise.all([
        fs.mkdir(f.workspace, { recursive: true }),
        fs.mkdir(outside, { recursive: true }),
      ]))
      const now = Date.now()
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p84-session",
        directory: f.workspace, title: "P8.4 isolated Session",
        version: "test", time_created: now - 10, time_updated: now,
      }).run()
      const approved = yield* roots.approve(f.workspace)
      const wrong = yield* roots.approve(outside)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots", requestSupervision: true })
      const lock = new Sqlite(f.main, { create: false })
      lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const cases = [
          { action: "list", sessionID, rootID: approved.id },
          { action: "reply_permission", sessionID, rootID: approved.id, requestID: "per_p84", reply: "once" },
          { action: "answer_question", sessionID, rootID: approved.id, requestID: "que_p84", answers: [["Yes"]] },
          { action: "reject_question", sessionID, rootID: approved.id, requestID: "que_p84" },
        ]
        for (const args of cases) {
          const result = yield* Effect.promise(() => invoke(server, "openfork_request", args))
          expect(result.isError).toBe(false)
        }
        expect(external).toEqual([
          "permission:per_p84:once", "answer:que_p84:Yes", "reject:que_p84",
        ])
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 4, admitted: 4, claimed: 4, settled: 4,
        })

        // A DIFFERENT approved root cannot authorize a known Session's
        // permission mutation. Durable history is settled, but CAS stays
        // admitted and the fake external request control is never entered.
        const wrongRoot = yield* Effect.promise(() => invoke(server, "openfork_request", {
          action: "reply_permission", sessionID, rootID: wrong.id, requestID: "per_forbidden", reply: "always",
        }))
        expect(wrongRoot.isError).toBe(true)
        expect(external).toHaveLength(3)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 5, admitted: 5, claimed: 4, settled: 5,
        })

        // ALL-NATIVE supervision legitimately has no caller root. The
        // Session's actual DB row still binds the pre/post-claim verifier.
        yield* config.setGrant({ sessionSupervision: "all-native", requestSupervision: true })
        const nativeScope = yield* Effect.promise(() => invoke(server, "openfork_request", {
          action: "list", sessionID,
        }))
        expect(nativeScope.isError).toBe(false)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 6, admitted: 6, claimed: 5, settled: 6,
        })

        // The control has ACTUALLY changed external state but loses its ACK.
        // The real leaf maps the exception to a dependency error: that cannot
        // prove that no permission mutation happened. The claimed immutable
        // private adapter must therefore settle an AMBIGUOUS original EventV2
        // and must never license a replay under this invocation identity.
        const unknown = yield* Effect.promise(() => invoke(server, "openfork_request", {
          action: "reply_permission", sessionID, requestID: "per_ambiguous", reply: "always",
        }))
        expect(unknown.isError).toBe(true)
        expect(external).toContain("permission:per_ambiguous:always")
        const ledgerDb = new Sqlite(f.ledger, { readonly: true, create: false })
        try {
          const records = ledgerDb.query<{
            id: string; status: string; mutation_attempted: number;
            mutation_committed: number; error_code: string;
          }, []>(`SELECT id, status, mutation_attempted, mutation_committed, error_code
                 FROM oxp_invocation WHERE error_code = 'OXP_DEPENDENCY_UNAVAILABLE'`).all()
          expect(records).toHaveLength(1)
          expect(records[0]).toMatchObject({
            status: "ambiguous_external_result", mutation_attempted: 1,
            mutation_committed: 0, error_code: "OXP_DEPENDENCY_UNAVAILABLE",
          })
          const claim = ledgerDb.query<{ state: string }, [string]>(
            "SELECT state FROM oxp_ledger_dispatch_claim WHERE invocation_id = ?",
          ).get(records[0]!.id)
          expect(claim).toEqual({ state: "claimed" })
          const domain = yield* OxpLedgerDomain.Service
          const history = yield* OxpLedgerHistoryRead.read(domain, records[0]!.id as OxpActivitySchema.InvocationID)
          expect(history?.outcome).toMatchObject({ redacted: true, status: "ambiguous_external_result" })
          expect(JSON.stringify(history)).not.toContain("native permission reply ACK lost")
        } finally { ledgerDb.close() }
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 7, admitted: 7, claimed: 6, settled: 7,
        })
        expect(lock.inTransaction).toBe(true)
      } finally { lock.exec("ROLLBACK"); lock.close() }
    }), {}, requestControl)
  }, 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.5 SOURCE-ONLY delegated-worker read claim under native WAL lock", () => {
  test("actual durable worker ownership allows get/result/wait, while forged root, foreign worker and cancel remain unclaimed", async () => {
    const readCalls: string[] = []
    const workerControl = Layer.succeed(OxpWorkerControl.Service, OxpWorkerControl.Service.of({
      resolveSelection: () => Effect.die("worker selection must not be invoked by read-only P8.5"),
      start: () => Effect.die("worker start must not be invoked by read-only P8.5"),
      continue: () => Effect.die("worker continue must not be invoked by read-only P8.5"),
      setSelection: () => Effect.die("worker setSelection must not be invoked by read-only P8.5"),
      wait: (target, input) => Effect.tryPromise({
        try: () => target.commitGuard?.() ?? Promise.resolve(),
        catch: (cause) => cause instanceof Error ? cause : new Error("worker authorization failed"),
      }).pipe(Effect.map(() => {
        readCalls.push("wait:" + input.workerID + ":" + input.timeoutMs)
        return {
          workerID: input.workerID, state: "completed" as const,
          result: "P8.5 fixture result", recovered: true,
        }
      })),
      result: (target, input) => Effect.tryPromise({
        try: () => target.commitGuard?.() ?? Promise.resolve(),
        catch: (cause) => cause instanceof Error ? cause : new Error("worker authorization failed"),
      }).pipe(Effect.map(() => {
        readCalls.push("result:" + input.workerID)
        return {
          workerID: input.workerID, state: "completed" as const,
          result: "P8.5 fixture result", recovered: true,
        }
      })),
      cancel: () => Effect.die("worker cancel must not be invoked by read-only P8.5"),
      batchStart: () => Effect.die("worker batchStart must not be invoked by read-only P8.5"),
      batchContinue: () => Effect.die("worker batchContinue must not be invoked by read-only P8.5"),
      batchWait: () => Effect.die("worker batchWait must not be invoked by read-only P8.5"),
      batchCancel: () => Effect.die("worker batchCancel must not be invoked by read-only P8.5"),
    }))
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const roots = yield* OxpRoot.Service
      const config = yield* OxpConfig.Service
      const { db } = yield* Database.Service
      const workdir = path.join(f.workspace, "worker")
      const alternative = path.join(f.dir, "other-approved-root")
      yield* Effect.promise(() => Promise.all([
        fs.mkdir(workdir, { recursive: true }),
        fs.mkdir(alternative, { recursive: true }),
      ]))
      const root = yield* roots.approve(f.workspace)
      const other = yield* roots.approve(alternative)
      yield* config.setEnabled(true)
      yield* config.setGrant({ delegation: "spawn" })
      const state = yield* config.get()
      const principalRef = "oxp:" + state.connector.id
      const workerID = SessionSchema.ID.make("ses_p85_real_owned_worker")
      const foreignID = SessionSchema.ID.make("ses_p85_foreign_worker")
      const now = Date.now()
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      const origin = (ref: string) => SessionMetadataOwnership.delegatedWorker({
        producer: "oxp", principalRef: ref, invocationRef: "oxp-inv:p85",
        rootRef: root.id, agent: "build",
        model: { providerID: "openai", modelID: "fixture-model" },
        nestedDelegation: false,
      })
      yield* db.insert(SessionTable).values([
        {
          id: workerID, project_id: Project.ID.global, slug: "p85-owned",
          directory: workdir, title: "P8.5 owned worker", version: "test",
          agent: "build", metadata: origin(principalRef),
          time_created: now - 20, time_updated: now,
        },
        {
          id: foreignID, project_id: Project.ID.global, slug: "p85-foreign",
          directory: workdir, title: "P8.5 foreign worker", version: "test",
          agent: "build", metadata: origin("oxp:foreign-connector"),
          time_created: now - 20, time_updated: now,
        },
      ]).run()

      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const get = yield* Effect.promise(() => invoke(server, "openfork_worker", {
          action: "get", workerID, rootID: root.id,
        }))
        expect(get.isError).toBe(false)
        expect(get.data?.workerID).toBe(workerID)

        const result = yield* Effect.promise(() => invoke(server, "openfork_worker", {
          action: "result", workerID,
        }))
        expect(result.isError).toBe(false)
        expect(JSON.stringify(result.data)).toContain("P8.5 fixture result")

        const waited = yield* Effect.promise(() => invoke(server, "openfork_worker", {
          action: "wait", workerID, rootID: root.id, timeoutMs: 0,
        }))
        expect(waited.isError).toBe(false)
        expect(readCalls).toEqual([
          "result:" + workerID, "wait:" + workerID + ":0",
        ])
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 3, admitted: 3, claimed: 3, settled: 3,
        })
        const domain = yield* OxpLedgerDomain.Service
        const ids = yield* domain.database.readDb.all<{ id: OxpActivitySchema.InvocationID }>(
          "SELECT id FROM oxp_invocation",
        )
        expect(ids).toHaveLength(3)
        for (const row of ids) {
          const history = yield* OxpLedgerHistoryRead.read(domain, row.id)
          expect(history?.request).toMatchObject({ args: { redacted: true, source: "p8-source-only" } })
          expect(history?.outcome).toMatchObject({ redacted: true, status: "success" })
          expect(JSON.stringify(history)).not.toContain("P8.5 fixture result")
        }

        for (const bad of [
          { action: "result", workerID, rootID: other.id },
          { action: "result", workerID: foreignID, rootID: root.id },
          { action: "cancel", workerID, rootID: root.id },
        ]) {
          const denied = yield* Effect.promise(() => invoke(server, "openfork_worker", bad))
          expect(denied.isError).toBe(true)
        }
        expect(readCalls).toHaveLength(2)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 6, admitted: 6, claimed: 3, settled: 6,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, workerControl)
  }, 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.6 SOURCE-ONLY private ledger settlement ACK is mandatory for MCP success", () => {
  test("an external write executes exactly once, but a lost original EventV2 settlement ACK returns AMBIGUOUS, never false-success", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const result = yield* Effect.promise(() => invoke(server, "write", {
          rootID: root.id, path: "settlement-unacknowledged.txt",
          content: "real externally committed write under a spent claim",
        }))
        expect(result.isError).toBe(true)
        expect(result.errorCode).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
        expect(result.output).toContain("must not be replayed")
        expect(yield* Effect.promise(() => fs.readFile(
          path.join(f.workspace, "settlement-unacknowledged.txt"), "utf8",
        ))).toBe("real externally committed write under a spent claim")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 0,
        })
        const row = yield* domain.database.readDb.get<{
          id: OxpActivitySchema.InvocationID
        }>(sql`SELECT id FROM oxp_invocation LIMIT 1`)
        expect(row?.id).toBeDefined()
        const history = yield* OxpLedgerHistoryRead.read(domain, row!.id)
        expect(history?.request).toBeDefined()
        expect(history?.outcome).toBeUndefined()
        const state = yield* OxpLedgerDispatch.inspect(domain.database.readDb, domain.expected, row!.id)
        expect(state).toMatchObject({ state: "claimed", dispatchPermitted: false })
        expect(native.inTransaction).toBe(true)
      } finally {
        native.exec("ROLLBACK")
        native.close()
      }
    }), { refuseTerminalSettlement: true })
  }, 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.6 REAL source recorder candidate (NOT installed)", () => {
  test("actual OxpServer routes attributed/unattributed original calls through a private recorder with sanitized EventV2 while native WAL is locked", async () => {
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const roots = yield* OxpRoot.Service
      const config = yield* OxpConfig.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      yield* Effect.promise(() => fs.writeFile(path.join(f.workspace, "source.txt"), "fixture public source text"))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const parent = { "openai/session": "p8-real-source-candidate-conversation" }
        const handshake = yield* Effect.promise(() => invoke(server, "openfork_info", {
          action: "status", sessionTitle: "Private recorder original conversation",
        }, parent))
        expect(handshake.isError).toBe(false)
        expect(handshake.data?.sessionPersisted).toBe(true)
        const result = yield* Effect.promise(() => invoke(server, "write", {
          rootID: root.id, path: "private-recorder.txt",
          content: "API_KEY=P8_SOURCE_SUPERSECRET_SHOULD_REDACT",
        }, parent))
        expect(result.isError).toBe(false)
        expect(result.mutation?.committed).toBe(true)
        const read = yield* Effect.promise(() => invoke(server, "read", {
          rootID: root.id, path: "source.txt",
        }))
        expect(read.isError).toBe(false)
        expect(read.output).toContain("fixture public source text")
        expect(yield* Effect.promise(() => fs.readFile(
          path.join(f.workspace, "private-recorder.txt"), "utf8",
        ))).toBe("API_KEY=P8_SOURCE_SUPERSECRET_SHOULD_REDACT")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 2, admitted: 2, claimed: 2, settled: 2,
        })
        const rows = yield* domain.database.readDb.all<{
          id: OxpActivitySchema.InvocationID
          activity_id: OxpActivitySchema.ActivityID
          tool: string
        }>(sql`SELECT id, activity_id, tool FROM oxp_invocation ORDER BY time_started, id`)
        expect(rows).toHaveLength(2)
        const writeRow = rows.find((x) => x.tool === "write")
        const readRow = rows.find((x) => x.tool === "read")
        expect(writeRow).toBeDefined()
        expect(readRow).toBeDefined()
        expect(writeRow?.activity_id).not.toBe(readRow?.activity_id)
        expect(String(writeRow?.activity_id)).not.toContain("p8-real-source-candidate-conversation")
        const attributed = yield* domain.inspection.get(writeRow!.activity_id)
        expect(attributed?.title).toBe("Private recorder original conversation")
        for (const row of rows) {
          const history = yield* OxpLedgerHistoryRead.read(domain, row.id)
          expect(history?.request).toBeDefined()
          expect(history?.outcome).toBeDefined()
          expect(record(history?.outcome)?.capture).toBeDefined()
          expect(JSON.stringify(history)).not.toContain("API_KEY=P8_SOURCE_SUPERSECRET_SHOULD_REDACT")
        }
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true)
  }, 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.6 source recorder owner/generation and real concurrency acceptance", () => {
  test("a retired generation cannot update handshake identity, cannot admit a write, and never falls back to native WAL", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const roots = yield* OxpRoot.Service
      const config = yield* OxpConfig.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const parent = { "openai/session": "p86-generation-retirement-test" }
      const good = yield* Effect.promise(() => invoke(server, "openfork_info", {
        action: "status", sessionTitle: "Verified earlier title",
      }, parent))
      expect(good.isError).toBe(false)
      expect(good.data?.sessionPersisted).toBe(true)
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        yield* domain.database.db.run("UPDATE oxp_ledger_generation SET generation=76 WHERE id=1")
        const stale = yield* Effect.promise(() => invoke(server, "openfork_info", {
          action: "status", sessionTitle: "Forged late title",
        }, parent))
        expect(stale.isError).toBe(false)
        expect(stale.data?.sessionPersisted).toBe(false)
        const row = yield* domain.database.readDb.get<{ title: string | null }>(
          sql`SELECT title FROM oxp_parent_activity LIMIT 1`,
        )
        expect(row?.title).toBe("Verified earlier title")
        const denied = yield* Effect.promise(() => invoke(server, "write", {
          rootID: root.id, path: "should-not-exist.txt", content: "denied under stale ledger",
        }, parent))
        expect(denied.isError).toBe(true)
        expect(denied.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
        expect(yield* Effect.promise(() => fs.access(
          path.join(f.workspace, "should-not-exist.txt"),
        ).then(() => true, () => false))).toBe(false)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 0, admitted: 0, claimed: 0, settled: 0,
        })
        // Fixture-only reset; cannot be used as host migration or rollback.
        yield* domain.database.db.run("UPDATE oxp_ledger_generation SET generation=75 WHERE id=1")
        const allowed = yield* Effect.promise(() => invoke(server, "write", {
          rootID: root.id, path: "new-authorized-invocation.txt", content: "new original call",
        }, parent))
        expect(allowed.isError).toBe(false)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)

  test("1/3/6/12 simultaneous REAL writes pass once each through the candidate's single private admission queue", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        let total = 0
        for (const size of [1, 3, 6, 12]) {
          const outputs = yield* Effect.promise(() => Promise.all(Array.from({ length: size }, (_, i) =>
            invoke(server, "write", {
              rootID: root.id,
              path: `p86-real-${size}-${i}.txt`,
              content: `single original invocation ${size}:${i}`,
            }),
          )))
          expect(outputs).toHaveLength(size)
          expect(outputs.every((value) => !value.isError && value.mutation?.committed === true)).toBe(true)
          const contents = yield* Effect.promise(() => Promise.all(Array.from({ length: size }, (_, i) =>
            fs.readFile(path.join(f.workspace, `p86-real-${size}-${i}.txt`), "utf8"),
          )))
          expect(contents).toEqual(Array.from({ length: size }, (_, i) =>
            `single original invocation ${size}:${i}`,
          ))
          total += size
          expect(assertPrivateLedger(f)).toEqual({
            nativeInvocations: 0, invocations: total, admitted: total, claimed: total, settled: total,
          })
        }
        expect(total).toBe(22)
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.6 SOURCE-ONLY error terminal settlement ACK guard", () => {
  test("real external read failure and lost ERROR EventV2 ACK is AMBIGUOUS, never an ordinary replayable leaf error", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const outcome = yield* Effect.promise(() => invoke(server, "read", {
          rootID: root.id, path: "p86-file-never-present.txt",
        }))
        expect(outcome.isError).toBe(true)
        expect(outcome.errorCode).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
        expect(outcome.output).toContain("must not be replayed")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 0,
        })
        const ids = yield* domain.database.readDb.all<{ id: OxpActivitySchema.InvocationID }>(
          sql`SELECT id FROM oxp_invocation`,
        )
        expect(ids).toHaveLength(1)
        const history = yield* OxpLedgerHistoryRead.read(domain, ids[0]!.id)
        expect(history?.request).toBeDefined()
        expect(history?.outcome).toBeUndefined()
        const claim = yield* OxpLedgerDispatch.inspect(domain.database.readDb, domain.expected, ids[0]!.id)
        expect(claim).toMatchObject({ state: "claimed", dispatchPermitted: false })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), { refuseErrorSettlement: true }), 150_000)

  test("pre-CLAIM denied authority plus lost ERROR EventV2 ACK remains not-dispatched (not ambiguously executed)", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: false })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const outcome = yield* Effect.promise(() => invoke(server, "read", {
          rootID: root.id, path: "p86-denied.txt",
        }))
        expect(outcome.isError).toBe(true)
        expect(outcome.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
        expect(outcome.output).toContain("external dispatcher was not entered")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 0, settled: 0,
        })
        const ids = yield* domain.database.readDb.all<{ id: OxpActivitySchema.InvocationID }>(
          sql`SELECT id FROM oxp_invocation`,
        )
        expect(ids).toHaveLength(1)
        const history = yield* OxpLedgerHistoryRead.read(domain, ids[0]!.id)
        expect(history?.request).toBeDefined()
        expect(history?.outcome).toBeUndefined()
        const claim = yield* OxpLedgerDispatch.inspect(domain.database.readDb, domain.expected, ids[0]!.id)
        expect(claim).toMatchObject({ state: "admitted", dispatchPermitted: false })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), { refuseErrorSettlement: true }), 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.6 real private recorder failure and causal-link preservation", () => {
  test("claimed missing-file leaf and denied pre-CLAIM file access settle distinct ORIGINAL EventV2 failures", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const attempted = yield* Effect.promise(() => invoke(server, "read", {
          rootID: root.id, path: "never-created-file.txt",
        }))
        expect(attempted.isError).toBe(true)
        expect(attempted.errorCode).not.toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
        })
        yield* config.setGrant({ read: false })
        const notDispatched = yield* Effect.promise(() => invoke(server, "read", {
          rootID: root.id, path: "also-never-created-file.txt",
        }))
        expect(notDispatched.isError).toBe(true)
        expect(notDispatched.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 2, admitted: 2, claimed: 1, settled: 2,
        })
        const rows = yield* domain.database.readDb.all<{ id: OxpActivitySchema.InvocationID }>(
          sql`SELECT id FROM oxp_invocation ORDER BY time_started, id`,
        )
        expect(rows).toHaveLength(2)
        for (const row of rows) {
          const history = yield* OxpLedgerHistoryRead.read(domain, row.id)
          expect(history?.request).toBeDefined()
          expect(history?.outcome).toMatchObject({ outcomeUnknown: false })
          // The original request deliberately retains its relative path,
          // but failure history contains a bounded error code, never an
          // unchecked filesystem exception or raw host diagnostic message.
          expect(JSON.stringify(history?.outcome)).not.toContain("never-created-file.txt")
        }
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)

  test("real process-start causal link is generation fenced, linked to the original private invocation and never written to native WAL", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, process: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const started = yield* Effect.promise(() => invoke(server, "process", {
          action: "start", rootID: root.id, mode: "foreground", yieldMs: 12_000,
          argv: [process.execPath, "-e", "process.stdout.write('p86-process-real-receipt')"],
        }))
        expect(started.isError).toBe(false)
        expect(started.output).toContain("p86-process-real-receipt")
        const handle = started.data?.handle
        expect(typeof handle).toBe("string")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
        })
        const rows = yield* domain.database.readDb.all<{
          kind: string; ref: string; relation: string
        }>(sql`SELECT kind, ref, relation FROM oxp_invocation_link ORDER BY kind`)
        expect(rows).toContainEqual({ kind: "root", ref: root.id, relation: "target" })
        expect(rows).toContainEqual({ kind: "process", ref: handle as string, relation: "created" })
        const id = yield* domain.database.readDb.get<{ id: OxpActivitySchema.InvocationID }>(
          sql`SELECT id FROM oxp_invocation LIMIT 1`,
        )
        const history = yield* OxpLedgerHistoryRead.read(domain, id!.id)
        expect(history?.request).toBeDefined()
        expect(history?.outcome).toBeDefined()
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.6 real private recorder conservatively reports lost external mutation ACK", () => {
  test("permission side effect followed by leaf exception returns AMBIGUOUS to caller and persists a once-only uncertain original EventV2", async () => {
    const applied: string[] = []
    const guard = (target: OxpRequestControl.Target) => Effect.tryPromise({
      try: () => target.commitGuard?.() ?? Promise.resolve(),
      catch: (cause) => cause instanceof Error ? cause : new Error("Session grant revoked"),
    })
    const requestControl = Layer.succeed(OxpRequestControl.Service, OxpRequestControl.Service.of({
      list: () => Effect.succeed({ permissions: [], questions: [] }),
      replyPermission: (target, input) => guard(target).pipe(
        Effect.tap(() => Effect.sync(() => {
          applied.push("permission:" + input.requestID + ":" + input.reply)
        })),
        Effect.andThen(Effect.fail(new Error("external permission committed but ACK dropped"))),
      ),
      answerQuestion: () => Effect.die("must not answer a question"),
      rejectQuestion: () => Effect.die("must not reject a question"),
    }))
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const { db } = yield* Database.Service
      const domain = yield* OxpLedgerDomain.Service
      const sessionID = SessionSchema.ID.make("ses_p86_ambiguous_permission")
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p86-original",
        directory: f.workspace, title: "P8.6 original Session",
        version: "test", time_created: Date.now() - 10, time_updated: Date.now(),
      }).run()
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots", requestSupervision: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const result = yield* Effect.promise(() => invoke(server, "openfork_request", {
          action: "reply_permission", sessionID, rootID: root.id,
          requestID: "per_p86_once", reply: "once",
        }))
        expect(result.isError).toBe(true)
        expect(result.errorCode).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
        expect(result.output).toContain("must not be replayed")
        expect(result.output).not.toContain("external permission committed but ACK dropped")
        expect(applied).toEqual(["permission:per_p86_once:once"])
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
        })
        const row = yield* domain.database.readDb.get<{
          id: OxpActivitySchema.InvocationID
          status: string; mutation_attempted: number
          mutation_committed: number; error_code: string
        }>(sql`SELECT id, status, mutation_attempted, mutation_committed, error_code FROM oxp_invocation LIMIT 1`)
        expect(row).toMatchObject({
          status: "ambiguous_external_result",
          mutation_attempted: 1,
          mutation_committed: 0,
          error_code: "OXP_AMBIGUOUS_EXTERNAL_RESULT",
        })
        const claim = yield* OxpLedgerDispatch.inspect(domain.database.readDb, domain.expected, row!.id)
        expect(claim).toMatchObject({ state: "claimed", dispatchPermitted: false })
        const history = yield* OxpLedgerHistoryRead.read(domain, row!.id)
        expect(history?.outcome).toMatchObject({
          error: { code: "OXP_AMBIGUOUS_EXTERNAL_RESULT" },
          outcomeUnknown: true,
        })
        expect(JSON.stringify(history)).not.toContain("external permission committed but ACK dropped")
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, requestControl, noWorkerControl, true)
  }, 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.7 SOURCE-ONLY real Session reads with private original history", () => {
  test("native WAL locked: real single-Session get/selection/messages/context/recall/read each requires one private claim and preserves original EventV2", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const roots = yield* OxpRoot.Service
      const config = yield* OxpConfig.Service
      const { db } = yield* Database.Service
      const domain = yield* OxpLedgerDomain.Service
      const sessionID = SessionSchema.ID.make("ses_p87_real_native_session")
      const messageID = SessionV1.MessageID.make("msg_p87_real_original")
      const partID = SessionV1.PartID.make("prt_p87_real_original")
      const now = Date.now()
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p87-real",
        directory: f.workspace, title: "P8.7 real Session read provenance",
        version: "test", time_created: now - 30, time_updated: now,
      }).run()
      yield* db.insert(MessageTable).values({
        id: messageID, session_id: sessionID, time_created: now - 20,
        data: { role: "user", time: { created: now - 20 }, agent: "build",
          model: { providerID: "test", modelID: "test-model" } } as never,
      }).run()
      yield* db.insert(PartTable).values({
        id: partID, session_id: sessionID, message_id: messageID,
        time_created: now - 10, data: {
          type: "text", text: "p87 actual persisted Session source body",
          time: { start: now - 10 },
        } as never,
        search_text: "p87 actual persisted Session source body",
      }).run()
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const actions = [
          { action: "get", sessionID, rootID: root.id },
          { action: "selection", sessionID, rootID: root.id },
          { action: "messages", sessionID, rootID: root.id, limit: 4 },
          { action: "context", sessionID, rootID: root.id },
          { action: "recall", sessionID, rootID: root.id, mode: "recent" },
          { action: "read", sessionID, rootID: root.id, messageID, maxBytes: 512 },
        ] as const
        for (const [index, args] of actions.entries()) {
          const output = yield* Effect.promise(() => invoke(server, "openfork_session", args))
          expect(output.isError).toBe(false)
          if (index === 0) {
            expect(output.data?.id).toBe(sessionID)
            expect(output.data?.title).toBe("P8.7 real Session read provenance")
          }
          if (index === 2) expect(output.output).toContain("p87 actual persisted Session source body")
          if (index === 5) expect(output.output).toContain("p87 actual persisted Session source body")
          expect(assertPrivateLedger(f)).toEqual({
            nativeInvocations: 0, invocations: index + 1, admitted: index + 1,
            claimed: index + 1, settled: index + 1,
          })
        }
        const rows = yield* domain.database.readDb.all<{
          id: OxpActivitySchema.InvocationID
          action: string
          status: string
        }>(sql`SELECT id, action, status FROM oxp_invocation ORDER BY time_started, id`)
        expect(rows).toHaveLength(6)
        expect(rows.map((item) => item.action).sort()).toEqual(
          ["get", "selection", "messages", "context", "recall", "read"].sort(),
        )
        for (const row of rows) {
          expect(row.status).toBe("success")
          const history = yield* OxpLedgerHistoryRead.read(domain, row.id)
          expect(history?.request).toBeDefined()
          expect(history?.outcome).toBeDefined()
        }
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)

  test("forged root, missing Session and mutating Session actions never claim or execute; native all-native rootless get remains valid", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const { db } = yield* Database.Service
      const sessionID = SessionSchema.ID.make("ses_p87_scope_bound")
      const outside = path.join(f.dir, "other-approved-root")
      yield* Effect.promise(() => Promise.all([
        fs.mkdir(f.workspace, { recursive: true }),
        fs.mkdir(outside, { recursive: true }),
      ]))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p87-scope",
        directory: f.workspace, title: "P8.7 scoped Session",
        version: "test", time_created: Date.now() - 10, time_updated: Date.now(),
      }).run()
      const correct = yield* roots.approve(f.workspace)
      const foreign = yield* roots.approve(outside)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const foreignRoot = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "get", sessionID, rootID: foreign.id,
        }))
        expect(foreignRoot.isError).toBe(true)
        const absent = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "get", sessionID: "ses_p87_unknown", rootID: correct.id,
        }))
        expect(absent.isError).toBe(true)
        for (const args of [
          { action: "send", sessionID, rootID: correct.id, text: "must not send" },
          // P8.10 deliberately reviews valid todo_set. This earlier P8.7
          // fail-closed matrix now verifies its invalid mixed transport shape.
          { action: "todo_set", sessionID, rootID: correct.id, todos: [], text: "mixed mutation refused" },
          { action: "delete", sessionID, rootID: correct.id },
          { action: "children", sessionID, parentID: "ses_different_parent", rootID: correct.id },
          { action: "list" },
          { action: "search", search: "scope" },
        ]) {
          const denied = yield* Effect.promise(() => invoke(server, "openfork_session", args))
          expect(denied.isError).toBe(true)
          expect(denied.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
        }
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 8, admitted: 8, claimed: 0, settled: 8,
        })
        yield* config.setGrant({ sessionSupervision: "all-native" })
        const rootless = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "get", sessionID,
        }))
        expect(rootless.isError).toBe(false)
        expect(rootless.data?.id).toBe(sessionID)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 9, admitted: 9, claimed: 1, settled: 9,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.11 SOURCE-ONLY exact Goal-status private EventV2 claim (NOT installed)", () => {
  test("native WAL writer locked: actual GoalTable read succeeds through one private original EventV2 CLAIM; Goal.block remains unclaimed", async () => {
    let nativeDb: Database.DatabaseShape | undefined
    let revokeDuringRead: (() => Promise<void>) | undefined
    const entered: string[] = []
    const forbidden = () => Effect.die("P8.11 unreviewed Session control was dispatched")
    const statusControl = Layer.succeed(OxpSessionControl.Service, OxpSessionControl.Service.of({
      pause: forbidden, resume: forbidden, abort: forbidden, archive: forbidden,
      unarchive: forbidden, delete: forbidden, setSelection: forbidden,
      steer: forbidden, send: forbidden, turn: forbidden,
      backgroundSubagents: forbidden, todoGet: forbidden, todoSet: forbidden,
      checkpoint: forbidden,
      goal: (target, input) => Effect.gen(function* () {
        if (input.action !== "status") return yield* Effect.die("P8.11 Goal mutation bypassed source-only claim")
        yield* Effect.tryPromise({
          try: () => target.commitGuard?.() ?? Promise.resolve(),
          catch: (e) => e instanceof Error ? e : new Error("Goal status native supervision refused"),
        })
        entered.push(input.action)
        const row = yield* nativeDb!.select().from(GoalTable).where(eq(GoalTable.id, goalID)).get().pipe(Effect.orDie)
        if (!row) return yield* Effect.die(new Error("disposable native Goal row absent"))
        if (revokeDuringRead) yield* Effect.promise(revokeDuringRead)
        // Deliberately use the real native GoalTable read. This fixture does not
        // pretend to activate the installed V1 GoalAgent or its auditor loop.
        return {
          action: "status",
          goal: {
            goal: {
              id: row.id, projectID: row.project_id, title: row.title,
              objective: row.objective, constraints: row.constraints,
              status: row.status, blocker: row.blocker ?? undefined,
              revision: row.revision, createdAt: row.time_created,
              updatedAt: row.time_updated,
            },
            criteria: [], steps: [], evidence: [],
          },
        } as any
      }),
    }))
    const goalID = Goal.ID.make("gol_p811_goal_status")
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const roots = yield* OxpRoot.Service
      const config = yield* OxpConfig.Service
      const { db } = yield* Database.Service
      const domain = yield* OxpLedgerDomain.Service
      nativeDb = db
      const sessionID = SessionSchema.ID.make("ses_p811_private_goal_status")
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p811-goal-status",
        directory: f.workspace, title: "P8.11 real Session Goal read",
        version: "test", time_created: Date.now() - 50, time_updated: Date.now(),
      }).run()
      yield* db.insert(GoalTable).values({
        id: goalID, project_id: Project.ID.global, status: "blocked",
        title: "P8.11 disposable blocked release",
        objective: "Read only; never release or revise",
        blocker: "external release approval required", revision: 7,
      }).run()
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      const nativeLock = new Sqlite(f.main, { create: false })
      nativeLock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const status = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "goal", sessionID, rootID: root.id, goal: { action: "status" },
        }))
        expect(status.isError).toBe(false)
        expect(status.mutation).toBeUndefined()
        expect(status.data).toMatchObject({
          sessionID, action: "status",
          goal: { goal: { id: goalID, status: "blocked", revision: 7,
            blocker: "external release approval required" } },
        })
        expect(entered).toEqual(["status"])
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
        })
        const original = yield* domain.database.readDb.get<{
          id: OxpActivitySchema.InvocationID; action: string; status: string
        }>(sql`SELECT id,action,status FROM oxp_invocation LIMIT 1`)
        expect(original).toMatchObject({ action: "goal", status: "success" })
        const history = yield* OxpLedgerHistoryRead.read(domain, original!.id)
        expect(history?.request).toBeDefined()
        expect(history?.outcome).toBeDefined()
        // The public action name is shared. P8.12 reviews ONLY a separately
        // revision-fenced, nonempty Goal.block mutation; unversioned block
        // must still be denied BEFORE consuming any private dispatch claim.
        const refused = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "goal", sessionID, rootID: root.id,
          goal: { action: "block", blocker: "unversioned must not change release" },
        }))
        expect(refused.isError).toBe(true)
        expect(refused.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
        expect(entered).toEqual(["status"])
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 2, admitted: 2, claimed: 1, settled: 2,
        })
        const stillBlocked = yield* db.select().from(GoalTable).where(eq(GoalTable.id, goalID)).get()
        expect(stillBlocked).toMatchObject({
          status: "blocked", revision: 7,
          blocker: "external release approval required",
        })

        // P8.11 original-history classification: a revoke AFTER native Goal
        // SQL read but BEFORE OXP egress is a denied READ, not an attempted
        // external mutation with an unknown COMMIT. The private EventV2 outcome
        // must not publish the sensitive Goal detail or grant replay.
        revokeDuringRead = () => Effect.runPromise(
          config.setGrant({ sessionSupervision: "none" }),
        ).then(() => {})
        const revoked = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "goal", sessionID, rootID: root.id, goal: { action: "status" },
        }))
        expect(revoked.isError).toBe(true)
        expect(revoked.errorCode).toBe("OXP_AUTH_REVOKED")
        expect(revoked.output).not.toContain("external release approval required")
        expect(entered).toEqual(["status", "status"])
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 3, admitted: 3, claimed: 2, settled: 3,
        })
        const revokedRow = yield* domain.database.readDb.get<{
          id: OxpActivitySchema.InvocationID
          mutation_attempted: number; mutation_committed: number
        }>(sql`SELECT id, mutation_attempted, mutation_committed FROM oxp_invocation
          WHERE error_code='OXP_AUTH_REVOKED' LIMIT 1`)
        expect(revokedRow).toMatchObject({
          mutation_attempted: 0, mutation_committed: 0,
        })
        const revokedOriginal = yield* OxpLedgerHistoryRead.read(domain, revokedRow!.id)
        expect(revokedOriginal?.outcome).toMatchObject({
          error: { code: "OXP_AUTH_REVOKED" },
          outcomeUnknown: false,
        })
        expect(JSON.stringify(revokedOriginal)).not.toContain("external release approval required")
        expect(nativeLock.inTransaction).toBe(true)
        // A second, independent causal case: revoke NONE of the grants but
        // rehome the REAL native Session after reading the protected Goal.
        // That requires a native SQL write, so release the deliberate native
        // WAL lock only AFTER proving the above paths under the lock. The
        // isolated private original EventV2 publisher remains active.
        nativeLock.exec("ROLLBACK")
        yield* config.setGrant({ sessionSupervision: "approved-roots" })
        const movedDir = path.join(f.dir, "foreign-owner-after-goal-read")
        revokeDuringRead = () => Effect.runPromise(
          db.update(SessionTable).set({ directory: movedDir })
            .where(eq(SessionTable.id, sessionID)).run(),
        ).then(() => {})
        const moved = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "goal", sessionID, rootID: root.id, goal: { action: "status" },
        }))
        expect(moved.isError).toBe(true)
        expect(moved.errorCode).toBe("OXP_AUTH_REVOKED")
        expect(moved.output).not.toContain("external release approval required")
        expect(entered).toEqual(["status", "status", "status"])
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 4, admitted: 4, claimed: 3, settled: 4,
        })
        const movedRow = yield* domain.database.readDb.get<{
          id: OxpActivitySchema.InvocationID
          mutation_attempted: number; mutation_committed: number
        }>(sql`SELECT id, mutation_attempted, mutation_committed FROM oxp_invocation
          WHERE error_code='OXP_AUTH_REVOKED' ORDER BY time_started DESC, id DESC LIMIT 1`)
        expect(movedRow).toMatchObject({ mutation_attempted: 0, mutation_committed: 0 })
        const movedHistory = yield* OxpLedgerHistoryRead.read(domain, movedRow!.id)
        expect(movedHistory?.outcome).toMatchObject({
          error: { code: "OXP_AUTH_REVOKED" }, outcomeUnknown: false,
        })
        expect(JSON.stringify(movedHistory)).not.toContain("external release approval required")
        const final = yield* db.select().from(GoalTable).where(eq(GoalTable.id, goalID)).get()
        expect(final).toMatchObject({
          status: "blocked", revision: 7, blocker: "external release approval required",
        })
      } finally {
        if (nativeLock.inTransaction) nativeLock.exec("ROLLBACK")
        nativeLock.close()
      }
    }), {}, noRequestControl, noWorkerControl, true, statusControl)
  }, 150_000)
})

if (!process.env.OXP_P8_TEST_CHILD) describe("P8.12 SOURCE-ONLY revision-fenced Goal.block with private original EventV2", () => {
  test("real native Goal transition commits blocker-only once; post-COMMIT lost ACK stays privately ambiguous", async () => {
    let goalDomain: GoalCore.Interface | undefined
    let nativeDb: Database.DatabaseShape | undefined
    let dropAck = false
    let rehomeAfterGuard = false
    const dispatched: Array<{ action: string; owner?: GoalCore.TransitionOwner }> = []
    const forbidden = () => Effect.die("P8.12 unreviewed Session action bypassed private claim")
    const scopedControl = Layer.succeed(OxpSessionControl.Service, OxpSessionControl.Service.of({
      pause: forbidden, resume: forbidden, abort: forbidden, archive: forbidden,
      unarchive: forbidden, delete: forbidden, setSelection: forbidden,
      steer: forbidden, send: forbidden, turn: forbidden, backgroundSubagents: forbidden,
      todoGet: forbidden, todoSet: forbidden, checkpoint: forbidden,
      goal: (target, input) => Effect.gen(function* () {
        if (input.action !== "block") return yield* Effect.die("P8.12 other Goal action invoked")
        if (!target.goalExpectedOwner) return yield* Effect.die("Missing authenticated Goal writer owner")
        yield* Effect.tryPromise({
          try: () => target.commitGuard?.() ?? Promise.resolve(),
          catch: (e) => e instanceof Error ? e : new Error("Session control guard refused"),
        })
        dispatched.push({ action: input.action, owner: target.goalExpectedOwner })
        if (rehomeAfterGuard) {
          // This changes native Session identity AFTER the real OXP
          // commitGuard and private one-time CLAIM, but BEFORE Goal SQL BEGIN.
          // The native writer's independent owner/focus check must refuse.
          yield* nativeDb!.update(SessionTable)
            .set({ directory: "/p812/foreign-owner-after-preflight" })
            .where(eq(SessionTable.id, SessionSchema.ID.make(target.sessionID))).run()
        }
        const focused = yield* goalDomain!.focused(SessionSchema.ID.make(target.sessionID))
        if (!focused) return yield* Effect.die("No disposable focused Goal")
        // Real Core Goal.transition, not an SQL mimic: its BEGIN IMMEDIATE
        // transaction owns expected-owner/focus, revision CAS and audit append.
        const detail = yield* goalDomain!.transition({
          id: focused.detail.goal.id,
          expectedRevision: input.expectedRevision!,
          action: "block", blocker: input.blocker!,
          expectedOwner: target.goalExpectedOwner,
          actor: "agent",
        })
        if (dropAck) return yield* Effect.die(
          new Error("P8.12 deliberately lost native Goal result AFTER COMMIT"),
        )
        return { action: "block", goal: detail }
      }),
    }))
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const roots = yield* OxpRoot.Service
      const config = yield* OxpConfig.Service
      const { db } = yield* Database.Service
      const domain = yield* OxpLedgerDomain.Service
      goalDomain = yield* GoalCore.Service
      nativeDb = db
      const sessionID = SessionSchema.ID.make("ses_p812_owned_real_goal")
      const goalID = Goal.ID.make("gol_p812_blocker_real_writer")
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p812-block",
        directory: f.workspace, title: "P8.12 native Goal blocker writer",
        version: "test", time_created: Date.now() - 50, time_updated: Date.now(),
      }).run()
      yield* db.insert(GoalTable).values({
        id: goalID, project_id: Project.ID.global,
        status: "blocked", revision: 7,
        title: "P8.12 disposable locked release",
        objective: "Allow correcting the blocker but never release",
        blocker: "Prior release blocker",
      }).run()
      yield* db.insert(GoalFocusTable).values({
        session_id: sessionID, goal_id: goalID, role: "owner",
      }).run()
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      const args = (expectedRevision: number, blocker: string) => ({
        action: "goal", sessionID, rootID: root.id,
        goal: { action: "block", expectedRevision, blocker },
      })
      const first = yield* Effect.promise(() => invoke(server, "openfork_session",
        args(7, "Corrected: operator release approval still absent")))
      expect(first.isError).toBe(false)
      expect(first.mutation).toEqual({ attempted: true, committed: true })
      expect(first.data).toMatchObject({
        action: "block", sessionID,
        goal: { goal: { id: goalID, status: "blocked", revision: 8,
          blocker: "Corrected: operator release approval still absent" } },
      })
      expect(dispatched).toHaveLength(1)
      expect(dispatched[0]?.owner).toMatchObject({
        sessionID, directory: f.workspace, projectID: Project.ID.global,
      })
      const firstRow = yield* db.select().from(GoalTable).where(eq(GoalTable.id, goalID)).get()
      expect(firstRow).toMatchObject({
        status: "blocked", revision: 8,
        blocker: "Corrected: operator release approval still absent",
      })
      const audit1 = yield* db.select().from(GoalEventTable)
        .where(eq(GoalEventTable.goal_id, goalID))
      expect(audit1).toHaveLength(1)
      expect(audit1[0]).toMatchObject({ type: "transitioned" })
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
      })
      const original1 = yield* domain.database.readDb.get<{
        id: OxpActivitySchema.InvocationID; status: string
      }>(sql`SELECT id, status FROM oxp_invocation ORDER BY time_started, id LIMIT 1`)
      expect(original1?.status).toBe("committed")
      const history1 = yield* OxpLedgerHistoryRead.read(domain, original1!.id)
      expect(history1?.request).toBeDefined()
      expect(history1?.outcome).toBeDefined()

      // The mutation commits its native Goal row and durable Goal audit
      // BEFORE the terminal adapter result disappears. The private original
      // ACK must say AMBIGUOUS, and the consumed CLAIM must never be retried.
      dropAck = true
      const lost = yield* Effect.promise(() => invoke(server, "openfork_session",
        args(8, "Post-COMMIT result lost; release remains blocked")))
      expect(lost.isError).toBe(true)
      expect(lost.errorCode).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
      expect(dispatched).toHaveLength(2)
      const after = yield* db.select().from(GoalTable).where(eq(GoalTable.id, goalID)).get()
      expect(after).toMatchObject({
        status: "blocked", revision: 9,
        blocker: "Post-COMMIT result lost; release remains blocked",
      })
      const audit2 = yield* db.select().from(GoalEventTable)
        .where(eq(GoalEventTable.goal_id, goalID))
      expect(audit2).toHaveLength(2)
      expect(audit2[1]).toMatchObject({ type: "transitioned" })
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 2, admitted: 2, claimed: 2, settled: 2,
      })
      const original2 = yield* domain.database.readDb.get<{
        id: OxpActivitySchema.InvocationID
        status: string; mutation_attempted: number; mutation_committed: number
        error_code: string
      }>(sql`SELECT id,status,mutation_attempted,mutation_committed,error_code
        FROM oxp_invocation WHERE status='ambiguous_external_result' LIMIT 1`)
      expect(original2).toMatchObject({
        status: "ambiguous_external_result",
        error_code: "OXP_AMBIGUOUS_EXTERNAL_RESULT",
        mutation_attempted: 1, mutation_committed: 0,
      })
      const history2 = yield* OxpLedgerHistoryRead.read(domain, original2!.id)
      expect(history2?.outcome).toMatchObject({
        error: { code: "OXP_AMBIGUOUS_EXTERNAL_RESULT" }, outcomeUnknown: true,
      })
      expect(JSON.stringify(history2)).not.toContain("P8.12 deliberately lost")

      // A different, genuinely pre-COMMIT race: owner rehome is performed
      // immediately after the original private claim and Tier-3 commitGuard
      // have both succeeded. The Goal SQL writer must deny the now-foreign
      // Session, and the private ledger must not fabricate a confirmed write
      // or replay the spent invocation after the thrown control result.
      dropAck = false
      rehomeAfterGuard = true
      const foreign = yield* Effect.promise(() => invoke(server, "openfork_session",
        args(9, "Unauthorized stale-owner blocker correction")))
      expect(foreign.isError).toBe(true)
      expect(foreign.errorCode).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
      expect(dispatched).toHaveLength(3)
      const deniedRow = yield* db.select().from(GoalTable).where(eq(GoalTable.id, goalID)).get()
      expect(deniedRow).toMatchObject({
        status: "blocked", revision: 9,
        blocker: "Post-COMMIT result lost; release remains blocked",
      })
      expect(yield* db.select().from(GoalEventTable)
        .where(eq(GoalEventTable.goal_id, goalID))).toEqual(audit2)
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 3, admitted: 3, claimed: 3, settled: 3,
      })
      const original3 = yield* domain.database.readDb.get<{
        id: OxpActivitySchema.InvocationID
        status: string; error_code: string; mutation_attempted: number
      }>(sql`SELECT id,status,error_code,mutation_attempted FROM oxp_invocation
        WHERE status='ambiguous_external_result' ORDER BY time_started DESC, id DESC LIMIT 1`)
      expect(original3).toMatchObject({
        status: "ambiguous_external_result",
        error_code: "OXP_AMBIGUOUS_EXTERNAL_RESULT",
        mutation_attempted: 1,
      })
      const history3 = yield* OxpLedgerHistoryRead.read(domain, original3!.id)
      expect(history3?.outcome).toMatchObject({
        error: { code: "OXP_AMBIGUOUS_EXTERNAL_RESULT" }, outcomeUnknown: true,
      })
      // Original EventV2 MUST preserve the original attempted request even
      // when SQL refuses its effect. Only the terminal OUTCOME is redacted;
      // dropping the request would erase a legitimate immutable audit record.
      expect(history3?.request).toMatchObject({
        action: "goal",
        goal: { action: "block", expectedRevision: 9,
          blocker: "Unauthorized stale-owner blocker correction" },
      })
      expect(JSON.stringify(history3?.outcome)).not.toContain("Unauthorized stale-owner blocker correction")
    }), {}, noRequestControl, noWorkerControl, true, scopedControl)
  }, 150_000)
})

if (!process.env.OXP_P8_TEST_CHILD) describe("P8.7 Session read-only native-control result egress revalidation", () => {
  test("real Session todo_get is claimed once; revoking supervision DURING native control read suppresses reply content", async () => {
    let revoke: (() => Promise<void>) | undefined
    let revokeNext = false
    let controlReads = 0
    const supervised = [{ content: "P87_PRIVATE_TODO_EGRESS_MARKER", status: "in_progress" as const, priority: "high" as const }]
    const control = Layer.succeed(OxpSessionControl.Service, OxpSessionControl.Service.of({
      pause: () => Effect.die("mutating Session pause forbidden"),
      resume: () => Effect.die("mutating Session resume forbidden"),
      abort: () => Effect.die("mutating Session abort forbidden"),
      archive: () => Effect.die("mutating Session archive forbidden"),
      unarchive: () => Effect.die("mutating Session unarchive forbidden"),
      delete: () => Effect.die("mutating Session delete forbidden"),
      setSelection: () => Effect.die("mutating Session selection forbidden"),
      steer: () => Effect.die("mutating Session steer forbidden"),
      send: () => Effect.die("mutating Session send forbidden"),
      turn: () => Effect.die("mutating Session turn forbidden"),
      backgroundSubagents: () => Effect.die("mutating Session subagents forbidden"),
      todoSet: () => Effect.die("mutating Session todoSet forbidden"),
      checkpoint: () => Effect.die("mutating Session checkpoint forbidden"),
      goal: () => Effect.die("mutating Session Goal forbidden"),
      todoGet: (target) => Effect.tryPromise({
        try: async () => {
          await target.commitGuard?.()
          controlReads++
          if (revokeNext && revoke) await revoke()
          return supervised
        },
        catch: (error) => error instanceof Error ? error : new Error("Native read failed"),
      }),
    }))
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const roots = yield* OxpRoot.Service
      const config = yield* OxpConfig.Service
      const { db } = yield* Database.Service
      const domain = yield* OxpLedgerDomain.Service
      const sessionID = SessionSchema.ID.make("ses_p87_egress_revoke")
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p87-egress",
        directory: f.workspace, title: "P8.7 egress revocation",
        version: "test", time_created: Date.now() - 10, time_updated: Date.now(),
      }).run()
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      revoke = () => Effect.runPromise(config.setGrant({ sessionSupervision: "none" }).pipe(Effect.asVoid))
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const args = { action: "todo_get", sessionID, rootID: root.id }
        const before = yield* Effect.promise(() => invoke(server, "openfork_session", args))
        expect(before.isError).toBe(false)
        expect(before.output).toContain("P87_PRIVATE_TODO_EGRESS_MARKER")
        revokeNext = true
        const revoked = yield* Effect.promise(() => invoke(server, "openfork_session", args))
        expect(revoked.isError).toBe(true)
        expect(revoked.output).not.toContain("P87_PRIVATE_TODO_EGRESS_MARKER")
        expect(controlReads).toBe(2)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 2, admitted: 2, claimed: 2, settled: 2,
        })
        const outcomes = yield* domain.database.readDb.all<{ id: OxpActivitySchema.InvocationID; status: string }>(
          sql`SELECT id, status FROM oxp_invocation ORDER BY time_started, id`,
        )
        expect(outcomes.map((row) => row.status)).toEqual(["success", "denied"])
        const denied = yield* OxpLedgerHistoryRead.read(domain, outcomes[1]!.id)
        expect(denied?.outcome).toMatchObject({ outcomeUnknown: false })
        expect(JSON.stringify(denied?.outcome)).not.toContain("P87_PRIVATE_TODO_EGRESS_MARKER")
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true, control)
  }, 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.8 real Session multi-owner scoped reads through private OXP ledger", () => {
  test("native WAL locked: parent children, root list and search return only the authorized real Session rows", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const { db } = yield* Database.Service
      const domain = yield* OxpLedgerDomain.Service
      const outside = path.join(f.dir, "p88-foreign-root")
      const parent = SessionSchema.ID.make("ses_p88_parent")
      const child = SessionSchema.ID.make("ses_p88_child_allowed")
      const foreign = SessionSchema.ID.make("ses_p88_child_foreign")
      const now = Date.now()
      yield* Effect.promise(() => Promise.all([
        fs.mkdir(f.workspace, { recursive: true }), fs.mkdir(outside, { recursive: true }),
      ]))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values([
        { id: parent, project_id: Project.ID.global, slug: "p88-parent", directory: f.workspace,
          title: "P88SearchMarker authorized parent", version: "test", time_created: now - 50, time_updated: now - 40 },
        { id: child, parent_id: parent, project_id: Project.ID.global, slug: "p88-allowed",
          directory: f.workspace, title: "P88SearchMarker authorized child",
          version: "test", time_created: now - 30, time_updated: now - 20 },
        { id: foreign, parent_id: parent, project_id: Project.ID.global, slug: "p88-foreign",
          directory: outside, title: "P88SearchMarker forbidden child",
          version: "test", time_created: now - 10, time_updated: now - 5 },
      ]).run()
      yield* SessionSearch.repairChunk(db, { maxRows: 64 })
      const root = yield* roots.approve(f.workspace)
      const foreignRoot = yield* roots.approve(outside)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const c = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "children", sessionID: parent, rootID: root.id, order: "created", limit: 20,
        }))
        expect(c.isError).toBe(false)
        expect((c.data?.sessions as Array<{id:string}>).map(x=>x.id)).toEqual([child])
        expect(c.output).not.toContain(foreign)
        const l = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "list", rootID: root.id, limit: 20,
        }))
        expect(l.isError).toBe(false)
        expect((l.data?.sessions as Array<{id:string}>).map(x=>x.id).sort()).toEqual([parent,child].sort())
        expect(l.output).not.toContain(foreign)
        const s = yield* Effect.promise(() => invoke(server, "openfork_session", {
          action: "search", rootID: root.id, search: "P88SearchMarker", limit: 20,
        }))
        expect(s.isError).toBe(false)
        expect(s.output).toContain(parent)
        expect(s.output).not.toContain(foreign)
        expect(s.output).not.toContain(outside)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 3, admitted: 3, claimed: 3, settled: 3,
        })
        const ids = yield* domain.database.readDb.all<{
          id: OxpActivitySchema.InvocationID; action: string; status: string
        }>(sql`SELECT id, action, status FROM oxp_invocation ORDER BY time_started, id`)
        expect(ids.map(x=>x.action).sort()).toEqual(["children","list","search"])
        for (const row of ids) {
          expect(row.status).toBe("success")
          const history = yield* OxpLedgerHistoryRead.read(domain,row.id)
          expect(history?.request).toBeDefined()
          expect(history?.outcome).toBeDefined()
        }
        const other = yield* Effect.promise(() => invoke(server,"openfork_session", {
          action: "list", rootID: foreignRoot.id, limit: 10,
        }))
        expect(other.isError).toBe(false)
        expect((other.data?.sessions as Array<{id:string}>).map(x=>x.id)).toEqual([foreign])
        for (const args of [{action:"list"}, {action:"search",search:"P88SearchMarker"}]) {
          const denied = yield* Effect.promise(() => invoke(server,"openfork_session",args))
          expect(denied.isError).toBe(true)
          expect(denied.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
        }
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 6, admitted: 6, claimed: 4, settled: 6,
        })
        yield* config.setGrant({ sessionSupervision: "all-native" })
        const all = yield* Effect.promise(() => invoke(server,"openfork_session",{
          action:"list",limit:10,
        }))
        expect(all.isError).toBe(false)
        expect((all.data?.sessions as Array<{id:string}>).map(x=>x.id).sort())
          .toEqual([parent,child,foreign].sort())
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 7, admitted: 7, claimed: 5, settled: 7,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P6/P8 real MCP producer and private original EventV2 consumer share exactly one owner", () => {
  test("real OxpServer WRITE publishes original EventV2 to the same private generation read by exact HTTP detail and scalar event headers; native WAL is locked", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ write: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const result = yield* Effect.promise(() => invoke(server, "write", {
          rootID: root.id, path: "p6-event-producer.txt",
          content: "P6_PRIVATE_ORIGINAL_EXECUTION_BODY_NOT_EVENT_HEADER",
        }))
        expect(result.isError).toBe(false)
        expect(result.mutation?.committed).toBe(true)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
        })
        const row = yield* domain.database.readDb.get<{
          id: OxpActivitySchema.InvocationID
          activity_id: OxpActivitySchema.ActivityID
        }>(sql`SELECT id, activity_id FROM oxp_invocation LIMIT 1`)
        expect(row?.id).toBeDefined()
        const page = yield* OxpLedgerOriginalEventHeaders.page(domain, row!.activity_id,
          { limit: 10 }, () => Effect.void)
        expect(page.events.map(x=>x.kind)).toEqual(["admitted","settled"])
        expect(page.more).toBe(false)
        expect(page.proof).toBe("private-event-v2-headers-only")
        expect(JSON.stringify(page)).not.toContain("P6_PRIVATE_ORIGINAL_EXECUTION_BODY_NOT_EVENT_HEADER")
        const detail = yield* OxpLedgerHttpInspection.detail(domain, row!.id)
        expect(detail?.invocationID).toBe(row!.id)
        expect(detail?.request).toBeDefined()
        expect(detail?.outcome).toBeDefined()
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.9 candidate recorder receipt lifecycle (only ephemeral memory, never durable CLAIM)", () => {
  test("forged release cannot evict a genuine receipt; explicit cancellation release refuses any later claimed dispatch", async () =>
    runFixture((f) => Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ write: true, read: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const args = { rootID: root.id, path: "not-actually-written.txt", content: "source-only fake leaf" }
        const begin = { tool: "write", args }
        const handle = yield* recorder.begin(begin)
        expect(handle).toBeDefined()
        expect(recorder.release).toBeDefined()
        recorder.release?.({
          activityID: OxpActivitySchema.nextActivityID(),
          invocationID: handle!.invocationID,
        })
        let leafExecutions = 0
        const result = yield* recorder.executeClaimed!(
          handle, begin, () => Effect.succeed(true),
          () => Effect.sync(() => {
            leafExecutions++
            return { title: "fixture leaf", output: "acknowledged", mutation: { attempted: true, committed: true } }
          }),
        )
        expect(result.output).toBe("acknowledged")
        yield* recorder.success(handle, begin, result)
        recorder.release?.(handle)
        recorder.release?.(handle)
        expect(leafExecutions).toBe(1)
        const cancelledInput = { tool: "read", args: { rootID: root.id, path: "cancelled.txt" } }
        const pending = yield* recorder.begin(cancelledInput)
        expect(pending).toBeDefined()
        recorder.release?.(pending)
        const refused = yield* Effect.exit(recorder.executeClaimed!(
          pending, cancelledInput, () => Effect.succeed(true),
          () => Effect.sync(() => { leafExecutions++; return { title: "NEVER", output: "NEVER" } }),
        ))
        expect(refused._tag).toBe("Failure")
        expect(leafExecutions).toBe(1)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 2, admitted: 2, claimed: 1, settled: 1,
        })
        const state = yield* OxpLedgerDispatch.inspect(
          domain.database.readDb, domain.expected, pending!.invocationID,
        )
        expect(state).toMatchObject({ state: "admitted", dispatchPermitted: false })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)

  test("lost genuine terminal EventV2 SQL ACK leaves spent CLAIM but release discards only memory; fresh admission still works", async () =>
    runFixture((f) => Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ write: true })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const input = {
          tool: "write",
          args: { rootID: root.id, path: "external-irreversible.txt", content: "committed, but ACK unknown" },
        }
        const handle = yield* recorder.begin(input)
        expect(handle).toBeDefined()
        let attempts = 0
        const result = yield* recorder.executeClaimed!(
          handle, input, () => Effect.succeed(true),
          () => Effect.sync(() => {
            attempts++
            return { title: "real claim fake side effect", output: "write committed",
              mutation: { attempted: true, committed: true } }
          }),
        )
        expect(attempts).toBe(1)
        yield* domain.database.db.run(
          "CREATE TRIGGER p89_refuse_original_terminal BEFORE INSERT ON event " +
          "WHEN NEW.type LIKE 'oxpHistory.invocation.settled%' " +
          "BEGIN SELECT RAISE(ABORT, 'p89_original_terminal_ACK_lost'); END",
        )
        const lost = yield* Effect.exit(recorder.success(handle, input, result))
        expect(lost._tag).toBe("Failure")
        // Exactly the same host-finally call as OxpServer: release ONLY the
        // ephemeral receipt, not the spent SQL CLAIM or original admission.
        recorder.release?.(handle)
        recorder.release?.(handle)
        const double = yield* Effect.exit(recorder.executeClaimed!(
          handle, input, () => Effect.succeed(true),
          () => Effect.sync(() => {
            attempts++
            return { title: "DUPLICATE", output: "DUPLICATE" }
          }),
        ))
        expect(double._tag).toBe("Failure")
        expect(attempts).toBe(1)
        const claim = yield* OxpLedgerDispatch.inspect(
          domain.database.readDb, domain.expected, handle!.invocationID,
        )
        expect(claim).toMatchObject({ state: "claimed", dispatchPermitted: false })
        const history = yield* OxpLedgerHistoryRead.read(domain, handle!.invocationID)
        expect(history?.request).toBeDefined()
        expect(history?.outcome).toBeUndefined()
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 0,
        })
        const fresh = yield* recorder.begin({
          tool: "write", args: { rootID: root.id, path: "fresh-invocation.txt", content: "fresh" },
        })
        expect(fresh).toBeDefined()
        expect(fresh?.invocationID).not.toBe(handle?.invocationID)
        recorder.release?.(fresh)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 2, admitted: 2, claimed: 1, settled: 0,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.9 real server finally releases only ephemeral private receipts", () => {
  test("lost terminal COMMIT after an ACTUAL file mutation reports AMBIGUOUS and cannot later forge success via a leaked receipt", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const recorder = yield* OxpActivityRecorder.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive: true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ write: true })
      const args = {
        rootID: root.id, path: "p89-real-external-write.txt",
        content: "P89 real external file mutation with unknown original ACK",
      }
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        yield* domain.database.db.run(
          "CREATE TRIGGER p89_host_terminal_ack_loss BEFORE INSERT ON event " +
          "WHEN NEW.type LIKE 'oxpHistory.invocation.settled%' " +
          "BEGIN SELECT RAISE(ABORT, 'p89_host_terminal_ACK_lost'); END",
        )
        const result = yield* Effect.promise(() => invoke(server, "write", args))
        expect(result.isError).toBe(true)
        expect(result.errorCode).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
        expect(result.output).toContain("must not be replayed")
        expect(yield* Effect.promise(() => fs.readFile(
          path.join(f.workspace, "p89-real-external-write.txt"), "utf8",
        ))).toBe("P89 real external file mutation with unknown original ACK")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 0,
        })
        const row = yield* domain.database.readDb.get<{
          id: OxpActivitySchema.InvocationID
          activity_id: OxpActivitySchema.ActivityID
        }>(sql`SELECT id, activity_id FROM oxp_invocation LIMIT 1`)
        expect(row?.id).toBeDefined()
        // The terminal trigger is removed only in this disposable fixture.
        // If the real OxpServer finally failed to free the candidate receipt,
        // a later fake terminal call with exact persisted IDs would now
        // successfully forge a settled "success" after an ambiguous reply.
        yield* domain.database.db.run("DROP TRIGGER p89_host_terminal_ack_loss")
        const forged = yield* Effect.exit(recorder.success({
          activityID: row!.activity_id, invocationID: row!.id,
        }, { tool: "write", args }, {
          title: "FORGED success after lost ACK", output: "FORGED",
          mutation: { attempted: true, committed: true },
        }))
        expect(forged._tag).toBe("Failure")
        const history = yield* OxpLedgerHistoryRead.read(domain, row!.id)
        expect(history?.request).toBeDefined()
        expect(history?.outcome).toBeUndefined()
        const claim = yield* OxpLedgerDispatch.inspect(
          domain.database.readDb, domain.expected, row!.id,
        )
        expect(claim).toMatchObject({ state: "claimed", dispatchPermitted: false })
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 0,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }), {}, noRequestControl, noWorkerControl, true), 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.10 SOURCE-ONLY real native Todo repository mutation via private original OXP claim", () => {
  const TODO = { content: "p810 native durable todo", status: "in_progress", priority: "high" }
  // A disposable Tier-3 control adapter writes the ACTUAL native Session Todo
  // repository (not fake in-memory state). All other native control operations
  // throw. This is not the installed runtime-v1 or a product activation.
  function todoControl(
    nativeDb: () => Database.DatabaseShape,
    onCommit: (sessionID: string) => void,
    failAfterCommit = false,
    beforeGuard?: () => Promise<void>,
    afterGuard?: () => Promise<void>,
  ) {
    const forbidden = () => Effect.die("Unreviewed native Session control was reached")
    return Layer.succeed(OxpSessionControl.Service, OxpSessionControl.Service.of({
      pause: forbidden, resume: forbidden, abort: forbidden,
      archive: forbidden, unarchive: forbidden, delete: forbidden,
      setSelection: forbidden, steer: forbidden, send: forbidden, turn: forbidden,
      backgroundSubagents: forbidden, todoGet: forbidden,
      checkpoint: forbidden, goal: forbidden,
      todoSet: (target, todos) => Effect.gen(function* () {
        // A test-only concurrent Session reparent/rehome can occur AFTER
        // original private CAS but BEFORE this native commit guard.
        if (beforeGuard) yield* Effect.promise(beforeGuard)
        // Reuse the exact host-supplied native supervision COMMIT guard. The
        // private recorder's immutable one-time claim must precede this call.
        yield* Effect.tryPromise({
          try: () => target.commitGuard?.() ?? Promise.resolve(),
          catch: (e) => e instanceof Error ? e : new Error("Native control guard refused"),
        })
        // Adversarial interleaving: a foreign writer can change ownership
        // AFTER the async guard but BEFORE the SQL transaction begins.
        // Only the native BEGIN IMMEDIATE in-repository owner fence protects
        // this window; do not replace it with a second advisory preflight.
        if (afterGuard) yield* Effect.promise(afterGuard)
        // Exact fixture-owned native writer; no extra Effect service/runtime.
        yield* SessionTodoRepository.replace(nativeDb(), {
          sessionID: SessionSchema.ID.make(target.sessionID), todos,
          expectedOwner: target.todoExpectedOwner,
        })
        onCommit(target.sessionID)
        if (failAfterCommit) {
          return yield* Effect.fail(new Error("Native Todo COMMIT succeeded but control ACK was lost"))
        }
        return todos
      }),
    }))
  }

  test("genuine Session owner and commit guard: one Todo replacement in native DB, admitted/CLAIMED/settled only in private EventV2", async () => {
    const committed: string[] = []
    const writer: { current?: Database.DatabaseShape } = {}
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const { db } = yield* Database.Service
      writer.current = db
      const domain = yield* OxpLedgerDomain.Service
      const sessionID = SessionSchema.ID.make("ses_p810_repo_target")
      const foreignDir = path.join(f.dir,"p810-foreign-root")
      yield* Effect.promise(() => Promise.all([
        fs.mkdir(f.workspace, { recursive: true }), fs.mkdir(foreignDir, { recursive: true }),
      ]))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p810-actual",
        directory: f.workspace, title: "P8.10 actual native Todo repository",
        version: "test", time_created: Date.now() - 5, time_updated: Date.now(),
      }).run()
      const root = yield* roots.approve(f.workspace)
      const foreign = yield* roots.approve(foreignDir)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      const args = { action: "todo_set", sessionID, rootID: root.id, todos: [TODO] }
      const response = yield* Effect.promise(() => invoke(server, "openfork_session", args))
      if (response.isError) throw new Error("P810 native control refused: " + response.errorCode + " " + response.output.slice(0, 700))
      expect(response.isError).toBe(false)
      expect(response.mutation).toEqual({ attempted: true, committed: true })
      expect(response.data).toMatchObject({ sessionID, todos: [TODO] })
      expect(committed).toEqual([sessionID])
      expect(yield* SessionTodoRepository.read(db,sessionID)).toEqual([TODO])
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
      })
      const privateRow = yield* domain.database.readDb.get<{
        id: OxpActivitySchema.InvocationID; status: string; action: string
      }>(sql`SELECT id,status,action FROM oxp_invocation LIMIT 1`)
      expect(privateRow).toMatchObject({ status: "committed", action: "todo_set" })
      const history = yield* OxpLedgerHistoryRead.read(domain,privateRow!.id)
      expect(history?.request).toBeDefined()
      expect(history?.outcome).toBeDefined()
      // A different genuinely approved root is NOT the native Session owner.
      const forged = yield* Effect.promise(() => invoke(server, "openfork_session", {
        ...args, rootID: foreign.id,
      }))
      expect(forged.isError).toBe(true)
      expect(forged.errorCode).toBe("OXP_HISTORY_UNAVAILABLE")
      expect(committed).toEqual([sessionID])
      expect(yield* SessionTodoRepository.read(db,sessionID)).toEqual([TODO])
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 2, admitted: 2, claimed: 1, settled: 2,
      })
      // Explicit all-native supervision permits a legitimate rootless
      // mutation through the SAME real Session owner and native Todo storage.
      // An empty todo list is a deliberate atomic CLEAR, not missing input.
      yield* config.setGrant({ sessionSupervision: "all-native" })
      const clear = yield* Effect.promise(() => invoke(server, "openfork_session", {
        action: "todo_set", sessionID, todos: [],
      }))
      expect(clear.isError).toBe(false)
      expect(clear.mutation).toEqual({ attempted: true, committed: true })
      expect(yield* SessionTodoRepository.read(db,sessionID)).toEqual([])
      expect(committed).toEqual([sessionID,sessionID])
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 3, admitted: 3, claimed: 2, settled: 3,
      })
    }), {}, noRequestControl, noWorkerControl, true, todoControl(
      () => { if (!writer.current) throw new Error("Disposable native SQL writer absent"); return writer.current },
      id=>committed.push(id),
    ))
  }, 150_000)

  test("native Todo SQL COMMIT succeeds but control ACK fails: MCP AMBIGUOUS, immutable private CLAIM spent, original EventV2 never fakes a confirmed mutation", async () => {
    const committed: string[] = []
    const writer: { current?: Database.DatabaseShape } = {}
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const { db } = yield* Database.Service
      writer.current = db
      const domain = yield* OxpLedgerDomain.Service
      const sessionID = SessionSchema.ID.make("ses_p810_lost_native_ack")
      yield* Effect.promise(() => fs.mkdir(f.workspace, {recursive:true}))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p810-unknown",
        directory: f.workspace, title: "P8.10 unknown native control ACK",
        version: "test", time_created: Date.now() - 5, time_updated: Date.now(),
      }).run()
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      const response = yield* Effect.promise(() => invoke(server, "openfork_session", {
        action:"todo_set", sessionID, rootID:root.id, todos:[TODO],
      }))
      expect(response.isError).toBe(true)
      expect(response.errorCode).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
      expect(response.output).toContain("must not be replayed")
      if (committed.length === 0) throw new Error("P810 native control never committed: " + response.errorCode + " " + response.output.slice(0, 700))
      expect(committed).toEqual([sessionID])
      expect(yield* SessionTodoRepository.read(db,sessionID)).toEqual([TODO])
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
      })
      const row = yield* domain.database.readDb.get<{
        id: OxpActivitySchema.InvocationID; status: string
      }>(sql`SELECT id,status FROM oxp_invocation LIMIT 1`)
      expect(row?.status).toBe("ambiguous_external_result")
      const history = yield* OxpLedgerHistoryRead.read(domain, row!.id)
      expect(history?.request).toBeDefined()
      expect(history?.outcome).toMatchObject({ outcomeUnknown: true })
      const claim = yield* OxpLedgerDispatch.inspect(
        domain.database.readDb, domain.expected, row!.id,
      )
      expect(claim).toMatchObject({ state: "claimed", dispatchPermitted: false })
    }), {}, noRequestControl, noWorkerControl, true, todoControl(
      () => { if (!writer.current) throw new Error("Disposable native SQL writer absent"); return writer.current },
      id=>committed.push(id),true,
    ))
  }, 150_000)

  test("native row rehomed AFTER a successful control guard but BEFORE Todo SQL: in-writer owner fence refuses stale root and retains original history ambiguity", async () => {
    const committed: string[] = []
    const writer: { current?: Database.DatabaseShape } = {}
    let rehome: (() => Promise<void>) | undefined
    let moved = 0
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const { db } = yield* Database.Service
      const domain = yield* OxpLedgerDomain.Service
      writer.current = db
      const sessionID = SessionSchema.ID.make("ses_p810_postguard_sql_owner")
      const foreign = path.join(f.dir,"foreign-after-guard")
      yield* Effect.promise(() => Promise.all([
        fs.mkdir(f.workspace, { recursive:true }),
        fs.mkdir(foreign, { recursive:true }),
      ]))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p810-postguard",
        directory: f.workspace, title: "P8.10 SQL-owner-fence after control",
        version: "test", time_created: Date.now()-10, time_updated: Date.now(),
      }).run()
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      rehome = () => Effect.runPromise(
        db.update(SessionTable).set({ directory: foreign })
          .where(sql`${SessionTable.id} = ${sessionID}`).run()
          .pipe(Effect.tap(() => Effect.sync(() => { moved++ })),Effect.asVoid),
      )
      const response = yield* Effect.promise(() => invoke(server, "openfork_session", {
        action:"todo_set", sessionID, rootID: root.id,
        todos:[{ content: "NEVER_COMMIT_AFTER_GUARD", status:"in_progress",priority:"high" }],
      }))
      expect(response.isError).toBe(true)
      expect(response.errorCode).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
      expect(moved).toBe(1)
      expect(committed).toEqual([])
      expect(yield* SessionTodoRepository.read(db,sessionID)).toEqual([])
      const row = yield* db.select({directory:SessionTable.directory})
        .from(SessionTable).where(sql`${SessionTable.id} = ${sessionID}`).get()
      expect(row?.directory).toBe(foreign)
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations:0,invocations:1,admitted:1,claimed:1,settled:1,
      })
      const original = yield* domain.database.readDb.get<{
        id: OxpActivitySchema.InvocationID;status:string
      }>(sql`SELECT id,status FROM oxp_invocation LIMIT 1`)
      expect(original?.status).toBe("ambiguous_external_result")
      const claim = yield* OxpLedgerDispatch.inspect(
        domain.database.readDb,domain.expected,original!.id,
      )
      expect(claim).toMatchObject({state:"claimed",dispatchPermitted:false})
    }), {}, noRequestControl, noWorkerControl, true,todoControl(
      () => { if (!writer.current) throw new Error("Native writer unavailable");return writer.current },
      id=>committed.push(id),false,undefined,
      () => { if (!rehome) throw new Error("Rehome hook was not armed");return rehome() },
    ))
  },150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P8.10 real native Session owner drift between private CAS and Tier-3 SQL mutation", () => {
  test("re-homing a Session outside the approved root after private CLAIM must not write Todos to the new foreign owner", async () => {
    const committed: string[] = []
    const writer: { current?: Database.DatabaseShape } = {}
    let beforeGuard: () => Promise<void> = async () => { throw new Error("Fixture not primed") }
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const { db } = yield* Database.Service
      const domain = yield* OxpLedgerDomain.Service
      writer.current = db
      const sessionID = SessionSchema.ID.make("ses_p810_rehomed_after_claim")
      const foreign = path.join(f.dir, "unapproved-after-claim")
      yield* Effect.promise(() => Promise.all([
        fs.mkdir(f.workspace, { recursive: true }), fs.mkdir(foreign, { recursive: true }),
      ]))
      yield* db.insert(ProjectTable).values({
        id: Project.ID.global, worktree: AbsolutePath.make(f.workspace), sandboxes: [],
      }).onConflictDoNothing().run()
      yield* db.insert(SessionTable).values({
        id: sessionID, project_id: Project.ID.global, slug: "p810-rehomed",
        directory: f.workspace, title: "P8.10 immutable owner race",
        version: "test", time_created: Date.now() - 5, time_updated: Date.now(),
      }).run()
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      beforeGuard = () => Effect.runPromise(db.update(SessionTable)
        .set({ directory: foreign })
        .where(sql`${SessionTable.id} = ${sessionID}`)
        .run().pipe(Effect.asVoid))
      const response = yield* Effect.promise(() => invoke(server, "openfork_session", {
        action: "todo_set", sessionID, rootID: root.id,
        todos: [{ content: "MUST-NOT-BE-WRITTEN-TO-FOREIGN", status: "pending", priority: "high" }],
      }))
      expect(response.isError).toBe(true)
      expect(committed).toEqual([])
      expect(yield* SessionTodoRepository.read(db,sessionID)).toEqual([])
      const updated = yield* db.select().from(SessionTable)
        .where(sql`${SessionTable.id} = ${sessionID}`).get()
      expect(updated?.directory).toBe(foreign)
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations: 0, invocations: 1, admitted: 1, claimed: 1, settled: 1,
      })
      const row = yield* domain.database.readDb.get<{ id: OxpActivitySchema.InvocationID; status: string }>(
        sql`SELECT id,status FROM oxp_invocation LIMIT 1`,
      )
      expect(row?.status).toBe("ambiguous_external_result")
      const inspection = yield* OxpLedgerHistoryRead.read(domain,row!.id)
      expect(inspection?.outcome).toMatchObject({ outcomeUnknown: true })
    }), {}, noRequestControl, noWorkerControl, true,
      // Separate disposable native SQL connection owner, not the private one.
      Layer.succeed(OxpSessionControl.Service, OxpSessionControl.Service.of({
        pause: () => Effect.die("unreviewed control"), resume: () => Effect.die("unreviewed control"),
        abort: () => Effect.die("unreviewed control"), archive: () => Effect.die("unreviewed control"),
        unarchive: () => Effect.die("unreviewed control"), delete: () => Effect.die("unreviewed control"),
        setSelection: () => Effect.die("unreviewed control"), steer: () => Effect.die("unreviewed control"),
        send: () => Effect.die("unreviewed control"), turn: () => Effect.die("unreviewed control"),
        backgroundSubagents: () => Effect.die("unreviewed control"),
        todoGet: () => Effect.die("unreviewed control"),
        checkpoint: () => Effect.die("unreviewed control"), goal: () => Effect.die("unreviewed control"),
        todoSet: (target, todos) => Effect.gen(function* () {
          yield* Effect.promise(beforeGuard)
          yield* Effect.tryPromise({
            try: () => target.commitGuard?.() ?? Promise.resolve(),
            catch: (error) => error instanceof Error ? error : new Error("Commit guard rejected"),
          })
          yield* SessionTodoRepository.replace(writer.current!, {
            sessionID: SessionSchema.ID.make(target.sessionID), todos,
            expectedOwner: target.todoExpectedOwner,
          })
          committed.push(target.sessionID)
          return todos
        }),
      })),
    )
  }, 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P6.2 SOURCE-ONLY same-owner original OXP host + private HTTP consumer, NOT INSTALLED", () => {
  const principal = {
    preflight: () => Effect.void,
    snapshotRevalidate: () => {},
    revalidate: () => Effect.void,
  }

  test("native WAL locked: the ACTUAL source-recorder host publishes original EventV2 read/write and the authenticated HTTP consumer sees the EXACT same generation", async () =>
    runFixture((f) => Effect.scoped(Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const roots = yield* OxpRoot.Service
      const config = yield* OxpConfig.Service
      const domain = yield* OxpLedgerDomain.Service
      const activity = yield* OxpActivityRecorder.Service
      const plane = OxpPrivateLedgerPlane.bind(domain, server, principal)
      // This attestation is checked through OxpServer's actual recorder,
      // not through a caller-fabricated service or equal database filename.
      expect(typeof activity.requirePrivateLedgerOwner).toBe("function")
      plane.assertSameOwner()
      // P6.4: event invalidations MUST be subscribed from the SAME ACTUAL
      // real host + P6.1 HTTP domain, not a separately guessed EventV2 tag.
      const originalEvents = yield* plane.openEvents()
       const sourceAtConnect = yield* originalEvents.replay()
       expect(sourceAtConnect.kind).toBe("snapshot_required")
       const privateJournalAtConnect = yield* originalEvents.changes()
       expect(privateJournalAtConnect).toMatchObject({
         kind:"snapshot_required",reason:"fresh_connection",watermark:0,
       })
       yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive:true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true, write: true })
      const native = new Sqlite(f.main, { create:false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const write = yield* Effect.promise(() => plane.execute("write", {
          rootID: root.id, path: "original-same-owner.txt",
          content: "P6.2 original tool side effect once",
        }, undefined, new AbortController().signal))
        expect(write.result.isError).not.toBe(true)
        const read = yield* Effect.promise(() => plane.execute("read", {
          rootID: root.id, path:"original-same-owner.txt",
        }, undefined, new AbortController().signal))
        expect(read.result.isError).not.toBe(true)
        expect(JSON.stringify(read.result)).toContain("P6.2 original tool side effect once")
        expect(yield* Effect.promise(() => fs.readFile(
          path.join(f.workspace, "original-same-owner.txt"), "utf8",
        ))).toBe("P6.2 original tool side effect once")
        const parents = yield* plane.http.list()
        expect(parents.length).toBeGreaterThan(0)
        let seen = 0
        const allInvocations: OxpActivitySchema.InvocationID[] = []
        for (const parent of parents) {
          const listed = yield* plane.http.get(parent.id)
          expect(listed?.id).toBe(parent.id)
          const page = yield* plane.http.invocations({ activityID: parent.id })
          for (const invocation of page.items) {
            allInvocations.push(invocation.id)
            const detail = yield* plane.http.detail(invocation.id)
            expect(detail).not.toBeNull()
            expect(detail?.request).toBeDefined()
            expect(detail?.outcome).toBeDefined()
            seen++
          }
          const headers = yield* plane.http.headers(parent.id, { limit:10 })
          expect(headers.proof).toBe("private-event-v2-headers-only")
          expect(headers.events.length).toBeGreaterThan(0)
        }
        expect(seen).toBe(2)
        expect(new Set(allInvocations).size).toBe(2)
        const originalNotifications = yield* originalEvents.replay(sourceAtConnect.cursor)
        // P6.5: real original tool calls mutate parent/invocation projection
        // rows as well as EventV2. The SQLite trigger watermark refuses to
        // certify a volatile-only SSE ring as a complete replay, even though
        // the SAME real producer's durable phase headers exist below.
        expect(originalNotifications).toMatchObject({
          kind:"snapshot_required",reason:"replay_gap",
        })
        expect(JSON.stringify(originalNotifications))
          .not.toContain("P6.2 original tool side effect once")
        expect(JSON.stringify(originalNotifications))
          .not.toContain("original-same-owner.txt")
         expect(yield* originalEvents.replay(originalNotifications.cursor))
           .toMatchObject({kind:"ok",frames:[]})
         // P6.6 durable journal is sourced from the same original SQL
         // transaction as the REAL tool host, unlike volatile EventV2
         // delivery. It can resume exact ID-free categories under a locked
         // native Session writer without falsely promising payload replay.
         const originalChangePage=yield* originalEvents.changes({
           cursor:privateJournalAtConnect.cursor,limit:128,
         })
         expect(originalChangePage.kind).toBe("ok")
         if(originalChangePage.kind==="ok"){
           expect(originalChangePage.entries.length).toBeGreaterThan(5)
           expect(originalChangePage.entries.some(e=>e.source==="event")).toBe(true)
           expect(originalChangePage.entries.some(e=>e.objectType==="oxp_invocation")).toBe(true)
           expect(JSON.stringify(originalChangePage)).not.toContain("original-same-owner.txt")
           expect(JSON.stringify(originalChangePage)).not.toContain("P6.2 original tool side effect once")
         }
         // P6.3: the very SAME real OXP recorder's private invocations
        // are included in the canonical Core attribution + workload model,
        // not the native Session OXP table or a second HTTP-owned snapshot.
        const attribution = yield* plane.http.attribution()
        expect(attribution.totals.calls).toBe(2)
        expect(attribution.totals.byTool.some((tool) => tool.tool === "write" && tool.calls === 1)).toBe(true)
        expect(attribution.totals.byTool.some((tool) => tool.tool === "read" && tool.calls === 1)).toBe(true)
        expect(attribution.model.kind).toBe("empirical-tool-usage")
        const measured = yield* plane.http.attribution({
          since: Date.now() - 30_000, until: Date.now() + 30_000, includeWorkload: true,
        })
        expect(measured.workload?.totals.calls).toBe(2)
        expect(measured.workload?.totals.successes).toBe(2)
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations: 0, invocations: 2,
          admitted: 2, claimed: 2, settled: 2,
        })
        // One actor/generation can edit/delete the SAME original parent that
        // the real OXP recorder created, not a disconnected HTTP fake.
        const parent = parents[0]!
        expect(yield* plane.http.patch(parent.id, {
          title: "same original producer + consumer owner", archived:true,
        })).toBe(true)
        expect((yield* plane.http.get(parent.id))?.title)
          .toBe("same original producer + consumer owner")
         expect(yield* plane.http.delete(parent.id)).toBe(true)
         expect(yield* plane.http.get(parent.id)).toBeNull()
         if(originalChangePage.kind==="ok"){
           const erased=yield* originalEvents.changes({cursor:originalChangePage.cursor})
           expect(erased.kind).toBe("ok")
           if(erased.kind==="ok"){
             expect(erased.entries.some(e=>e.operation==="delete")).toBe(true)
             expect(JSON.stringify(erased)).not.toContain(parent.id)
             expect(JSON.stringify(erased)).not.toContain("original-same-owner.txt")
           }
         }
         // These two unattributed real calls share ONE original parent.
        // Deleting that parent intentionally removes BOTH invocations and
        // their context mass, never just one arbitrary linked tool.
        expect((yield* plane.http.attribution()).totals.calls).toBe(0)
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    })), {}, noRequestControl, noWorkerControl, true), 150_000)

  test("host using a native-equivalent test recorder without private attestation cannot bind even a legitimate live private HTTP ledger", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const domain = yield* OxpLedgerDomain.Service
      const recorder = yield* OxpActivityRecorder.Service
      expect(recorder.requirePrivateLedgerOwner).toBeUndefined()
      expect(() => OxpPrivateLedgerPlane.bind(domain, server, principal))
        .toThrow("still bound to native Session EventV2")
      // Neither a direct invocation nor an HTTP mutation may be scheduled by
      // a producer/consumer plane if that host lacks the same-owner proof.
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations:0,invocations:0,admitted:0,claimed:0,settled:0,
      })
    })), 150_000)

  test("copied domain objects, stale domains after scope close, and retired SQL generation cannot authorize cross-surface original history", async () => {
    let saved: ReturnType<typeof OxpPrivateLedgerPlane.bind> | undefined
    let activityID: OxpActivitySchema.ActivityID | undefined
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const root = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      const plane = OxpPrivateLedgerPlane.bind(domain, server, principal)
      saved = plane
      expect(() => OxpPrivateLedgerPlane.bind({
        ...domain,
      } as OxpLedgerDomain.Interface, server, principal))
        .toThrow("not a live authenticated")
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive:true }))
      const approved = yield* root.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({ read:true })
      const first = yield* Effect.promise(() => plane.execute("find", {
        rootID: approved.id, grep:"p6.2",
      }, undefined, new AbortController().signal))
      expect(first.result.isError).not.toBe(true)
      const parents = yield* plane.http.list()
      expect(parents.length).toBeGreaterThan(0)
      activityID = parents[0]!.id
      // A retired generation is visible even if an old in-process server
      // and HTTP actor still share the same *object*. SQL generation wins.
      yield* domain.database.db.run(sql`
        UPDATE oxp_ledger_generation SET state='retired',retired_at=3000 WHERE id=1
      `)
      const denied = yield* Effect.promise(() => plane.execute("find", {
        rootID: approved.id, grep:"p6.2",
      }, undefined, new AbortController().signal))
      expect(denied.result.isError).toBe(true)
      expect((yield* Effect.exit(plane.http.get(activityID!)))._tag).toBe("Failure")
      expect((yield* Effect.exit(plane.http.patch(activityID!, { title:"never" })))._tag).toBe("Failure")
    }), {}, noRequestControl, noWorkerControl, true)
    expect(saved).toBeDefined()
    expect(activityID).toBeDefined()
    expect(() => saved!.assertSameOwner()).toThrow()
    await expect(saved!.execute("find", { rootID:"forged" }, undefined,
      new AbortController().signal)).rejects.toThrow()
    expect((await Effect.runPromiseExit(saved!.http.get(activityID!)))._tag).toBe("Failure")
  }, 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P6.2 real original producer egress loss after durable committed effect", () => {
  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => { resolve = done })
    return { resolve, promise }
  }

  test("host closes the shared Flock while a real already-settled external mutation response is buffered: caller gets NON-retryable unknown, not a false no-effect error", async () => {
    const observed = deferred()
    const releaseResult = deferred()
    let pending: Promise<Awaited<ReturnType<OxpServer.Interface["execute"]>>> | undefined
    let sideEffectCommitted = false
    try {
      await runFixture((f) => Effect.gen(function* () {
        const server = yield* OxpServer.Service
        const config = yield* OxpConfig.Service
        const roots = yield* OxpRoot.Service
        const domain = yield* OxpLedgerDomain.Service
        yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive:true }))
        const root = yield* roots.approve(f.workspace)
        yield* config.setEnabled(true)
        yield* config.setGrant({ write:true })
        // This adapter forwards to the REAL host, delaying ONLY response
        // egress after host-owned CAS and original EventV2 settlement complete.
        const delayedHost: OxpServer.Interface = {
          ...server,
          execute: async (...args) => {
            const result = await server.execute(...args)
            observed.resolve()
            await releaseResult.promise
            return result
          },
        }
        const plane = OxpPrivateLedgerPlane.bind(domain, delayedHost, {
          preflight: () => Effect.void,
          snapshotRevalidate: () => {},
          revalidate: () => Effect.void,
        })
        pending = plane.execute("write", {
          rootID:root.id, path:"p62-ack-buffered.txt", content:"persisted-before-owner-close",
        }, undefined, new AbortController().signal)
        yield* Effect.promise(() => observed.promise)
        expect(yield* Effect.promise(() =>
          fs.readFile(path.join(f.workspace,"p62-ack-buffered.txt"),"utf8"),
        )).toBe("persisted-before-owner-close")
        expect(assertPrivateLedger(f)).toEqual({
          nativeInvocations:0,invocations:1,admitted:1,claimed:1,settled:1,
        })
        sideEffectCommitted = true
        // Completion of this Effect closes domain Flock and fixture before
        // the async wrapper releases the ORIGINAL tool response.
      }), {}, noRequestControl, noWorkerControl, true)
      expect(sideEffectCommitted).toBe(true)
      expect(pending).toBeDefined()
      releaseResult.resolve()
      await expect(pending!).rejects.toMatchObject({
        code:"OXP_ORIGINAL_PRODUCER_EGRESS_OWNER_LOST",
        dispatchMayHaveOccurred:true,
        retryPermitted:false,
      })
    } finally {
      releaseResult.resolve()
      if (pending) await pending.catch(() => {})
    }
  }, 150_000)
})


if (!process.env.OXP_P8_TEST_CHILD) describe("P6.2 deferred OXP response hook generation fence", () => {
  test("real private producer's deferred post-MCP-response action checks ACTIVE generation again; retired marker or owner release cannot execute an old hook", async () => {
    let staleHook: (() => void | Promise<void>) | undefined
    let didArm = 0
    await runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, {recursive:true}))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({read:true})
      const realHostWithPostResponse: OxpServer.Interface = {
        ...server,
        execute: async (...args) => {
          // An actual private original claimed+settled OXP tool result is
          // created first. This disposable hook stands in for the runtime
          // refresh callback which the native listener may run after egress.
          const real = await server.execute(...args)
          return { ...real, afterResponse: () => { didArm++ } }
        },
      }
      const plane = OxpPrivateLedgerPlane.bind(domain, realHostWithPostResponse, {
        preflight: () => Effect.void,
        snapshotRevalidate: () => {},
        revalidate: () => Effect.void,
      })
      const args = { rootID:root.id, grep:"P6.2" }
      const first = yield* Effect.promise(() => plane.execute(
        "find",args,undefined,new AbortController().signal,
      ))
      expect(first.result.isError).not.toBe(true)
      expect(first.afterResponse).toBeDefined()
      yield* Effect.promise(() => Promise.resolve(first.afterResponse?.()))
      expect(didArm).toBe(1)
      const next = yield* Effect.promise(() => plane.execute(
        "find",args,undefined,new AbortController().signal,
      ))
      expect(next.result.isError).not.toBe(true)
      staleHook = next.afterResponse
      expect(staleHook).toBeDefined()
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations:0,invocations:2,admitted:2,claimed:2,settled:2,
      })
      yield* domain.database.db.run(sql`
        UPDATE oxp_ledger_generation SET state='retired',retired_at=3000 WHERE id=1
      `)
      const lost = yield* Effect.exit(Effect.tryPromise({
        try: () => Promise.resolve(staleHook?.()),
        catch: error => error,
      }))
      expect(Exit.isFailure(lost)).toBe(true)
      if (Exit.isFailure(lost)) expect(Cause.squash(lost.cause))
        .toMatchObject({code:"OXP_ORIGINAL_PRODUCER_EGRESS_OWNER_LOST",retryPermitted:false})
      expect(didArm).toBe(1)
    }), {}, noRequestControl, noWorkerControl, true)
    await expect(Promise.resolve().then(() => staleHook?.())).rejects.toMatchObject({
      code:"OXP_ORIGINAL_PRODUCER_EGRESS_OWNER_LOST", retryPermitted:false,
    })
    expect(didArm).toBe(1)
  }, 150_000)

  test("a post-response side effect that arms then throws is externally ambiguous, not a safe-to-repeat tool failure", async () =>
    runFixture((f) => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const domain = yield* OxpLedgerDomain.Service
      yield* Effect.promise(() => fs.mkdir(f.workspace, { recursive:true }))
      const root = yield* roots.approve(f.workspace)
      yield* config.setEnabled(true)
      yield* config.setGrant({read:true})
      const actions: string[] = []
      const host: OxpServer.Interface = {
        ...server,
        execute: async (...args) => ({
          ...(await server.execute(...args)),
          afterResponse: () => {
            actions.push("armed-once")
            throw new Error("post-response callback may already have armed external effect")
          },
        }),
      }
      const plane = OxpPrivateLedgerPlane.bind(domain, host, {
        preflight: () => Effect.void,
        snapshotRevalidate: () => {},
        revalidate: () => Effect.void,
      })
      const admitted = yield* Effect.promise(() => plane.execute(
        "find", {rootID:root.id,grep:"P6.2"}, undefined, new AbortController().signal,
      ))
      const exit = yield* Effect.exit(Effect.tryPromise({
        try: () => Promise.resolve(admitted.afterResponse?.()),
        catch: error => error,
      }))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause))
        .toMatchObject({
          code:"OXP_ORIGINAL_PRODUCER_EGRESS_OWNER_LOST",
          dispatchMayHaveOccurred:true,
          retryPermitted:false,
        })
      expect(actions).toEqual(["armed-once"])
      expect(assertPrivateLedger(f)).toEqual({
        nativeInvocations:0,invocations:1,admitted:1,claimed:1,settled:1,
      })
    }), {}, noRequestControl, noWorkerControl, true), 150_000)
})
