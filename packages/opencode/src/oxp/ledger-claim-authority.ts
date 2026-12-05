/**
 * P8 SOURCE-ONLY reviewed pre-CLAIM gate for the private OXP ledger's
 * real-dispatch acceptance graph.
 *
 * This is NOT an installed private-ledger activation or a replacement for the
 * leaf capability's own path/authority validation. Explicit root-bound local
 * file/Git operations, the read-only batch and process START/LIST are reviewed.
 * Process handle actions require the real live/archived owner. P8.4 admits
 * Session-bound request supervision only via real native Session ownership;
 * P8.5 admits ONLY get/result/wait via the actual durable OXP worker owner.
 * P8.7 admits seven single-Session read actions through actual native
 * Session owners. P8.8 additionally reviews parent-bound children and exact
 * root-scoped list/search scans whose leaves authorize every returned Session.
 * P8.10 reviews only todo_set as its first genuine native Session mutation;
 * P8.11 reviews exact read-only Goal.status; P8.12 additionally reviews
 * exact revision-fenced blocker-only Goal.block. Each reviewed mutation
 * requires its own strict nested grammar, real native owner control before
 * and after CLAIM, and an independent in-writer owner/focus fence.
 * All OTHER Session/Goal mutations, unscoped approved-roots scans, worker
 * mutations and brokered/network tools remain denied.
 *
 * LedgerCall invokes this BEFORE and AFTER its irreversible CLAIM, and the
 * real capability/leaf re-authorizes path and commit semantics on dispatch.
 */
export * as OxpLedgerClaimAuthority from "./ledger-claim-authority"

import { Effect, Schema } from "effect"
import { OxpAuthority } from "./authority"
import { OxpBatch } from "./batch"
import { OxpProcess } from "./process"
import { OxpRequest } from "./request"
import { OxpSchema } from "./schema"
import { OxpSession } from "./session"
import { OxpSupervision } from "./supervision"
import { OxpWorker } from "./worker"

const direct = Object.freeze({
  read: "read",
  find: "read",
  write: "mutate",
  edit: "mutate",
  patch: "mutate",
  git: "mutate",
} as const)

// Session reads/requests and delegated worker reads are reviewed ONLY through
// makeVerifier's real owner services. Static verify() cannot authorize them.
export const REVIEWED_TOOLS: ReadonlySet<string> = new Set([...Object.keys(direct), "openfork_batch", "process", "openfork_request", "openfork_worker", "openfork_session"])

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Never grants authority merely because the tool was present in a manifest. */
export function verify(
  name: string,
  args: unknown,
  authority: OxpAuthority.Interface,
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    if (!REVIEWED_TOOLS.has(name)) return false
    const data = object(args)
    if (!data || typeof data.rootID !== "string") return false
    const rootID = data.rootID as OxpSchema.RootID

    if (name === "process") {
      // Do NOT authorize an unbound status/poll/wait/write/kill/remove handle
      // using merely a caller-supplied rootID: the handle's ACTUAL owning root
      // must first be resolved and matched before durable claim. Review only
      // the two operations whose leaf requires this explicit root itself.
      // Use the public transport schema, then narrow to the exact action
      // grammar before consuming a one-time dispatch.
      let input: OxpProcess.Input
      try {
        input = Schema.decodeUnknownSync(OxpProcess.Parameters)(args, { onExcessProperty: "error" })
      } catch {
        return false
      }
      if (input.action !== "start" && input.action !== "list") return false
      if (input.action === "start") {
        if ((input.argv === undefined) === (input.command === undefined)) return false
        if (input.argv !== undefined &&
            (input.argv.length === 0 || input.argv[0] === "" || input.shell !== undefined)) return false
        // Control/status/poll fields, or arbitrary mixed transport envelopes,
        // are never accepted as implicit start authorization.
        if (input.handle !== undefined || input.chars !== undefined ||
            input.offset !== undefined || input.maxBytes !== undefined ||
            input.timeoutMs !== undefined) return false
      } else if (Object.keys(input).some((key) => key !== "action" && key !== "rootID")) {
        return false
      }
      const admitted = yield* Effect.exit(authority.authorize({
        plane: "augmentation",
        operation: input.action === "start" ? "process.start" : "process.list",
        phase: input.action === "start" ? "spawn" : "control",
        rootID,
      }))
      return admitted._tag === "Success" && !!admitted.value.root
    }

    if (name === "openfork_batch") {
      // Validate the WHOLE batch before claiming any external effect. The
      // plan rejects mutations, cross-root children and malformed children.
      let planned: ReturnType<typeof OxpBatch.plan>
      try {
        const input = Schema.decodeUnknownSync(OxpBatch.Parameters)(args, { onExcessProperty: "error" })
        planned = OxpBatch.plan(input)
      } catch {
        return false
      }
      for (const child of planned) {
        const admitted = yield* Effect.exit(authority.authorize({
          plane: "augmentation",
          operation: child.tool,
          phase: "read",
          rootID,
        }))
        if (admitted._tag !== "Success" || !admitted.value.root) return false
      }
      return true
    }

    // These operations' downstream leaf implementations enforce all exact
    // path/mode contracts and revalidate on commit. This is an additional
    // scope-grant check, NOT a bypass or an all-tools implementation.
    const phase = direct[name as keyof typeof direct]
    if (!phase) return false
    const admitted = yield* Effect.exit(authority.authorize({
      plane: "augmentation",
      operation: name,
      phase,
      rootID,
    }))
    return admitted._tag === "Success" && !!admitted.value.root
  }).pipe(Effect.catchCause(() => Effect.succeed(false)))
}

// Each selected single-Session read is anchored to the actual durable
// Session row. A broad "session.*" gate or a caller's approved root ID would
// be insufficient: children, scans and every mutation have different owners
// and must be reviewed separately. There are NO text, model, arbitrary
// todos, checkpoint, parentID or workflow fields; the sole nested Goal shape
// permitted below is the exact read-only { action: "status" }.
const SESSION_READ_FIELDS = {
  get: new Set(["action", "sessionID", "rootID"]),
  selection: new Set(["action", "sessionID", "rootID"]),
  messages: new Set(["action", "sessionID", "rootID", "limit", "beforeMessageID"]),
  context: new Set(["action", "sessionID", "rootID"]),
  recall: new Set(["action", "sessionID", "rootID", "mode", "search", "tool", "limit", "ranking", "cursor", "checkpointMessageID"]),
  read: new Set(["action", "sessionID", "rootID", "messageID", "partID", "cursor", "maxBytes"]),
  todo_get: new Set(["action", "sessionID", "rootID"]),
  // P8.11: native Goal status is strictly read-only. Other Goal actions can
  // mutate a release gate, Goal revision, audit/event and MUST remain denied.
  goal: new Set(["action", "sessionID", "rootID", "goal"]),
  children: new Set(["action", "sessionID", "parentID", "rootID", "limit", "cursor", "order"]),
} satisfies Readonly<Record<string, ReadonlySet<string>>>

const SESSION_SCAN_FIELDS = {
  list: new Set(["action", "rootID", "limit", "search", "parentID", "roots", "includeArchived", "cursor"]),
  search: new Set(["action", "rootID", "limit", "search", "tool", "parentID", "roots", "includeArchived", "ranking"]),
} satisfies Readonly<Record<string, ReadonlySet<string>>>
type SessionScanAction = keyof typeof SESSION_SCAN_FIELDS
function isSessionScanAction(action: string): action is SessionScanAction {
  return Object.hasOwn(SESSION_SCAN_FIELDS, action)
}

type SessionReadAction = keyof typeof SESSION_READ_FIELDS
function isSessionReadAction(value: string): value is SessionReadAction {
  return Object.hasOwn(SESSION_READ_FIELDS, value)
}

/** P8.10: specific real native Session mutation. Never expand this list by
 * inferring that an arbitrary session.* action is "just supervision". */
const SESSION_MUTATION_FIELDS = {
  todo_set: new Set(["action", "sessionID", "rootID", "todos"]),
} satisfies Readonly<Record<string, ReadonlySet<string>>>
type SessionMutationAction = keyof typeof SESSION_MUTATION_FIELDS
function isSessionMutationAction(value: string): value is SessionMutationAction {
  return Object.hasOwn(SESSION_MUTATION_FIELDS, value)
}

const WORKER_READ_FIELDS: Readonly<Record<OxpWorker.ClaimWorkerAction, ReadonlySet<string>>> = {
  get: new Set(["action", "workerID", "rootID"]),
  result: new Set(["action", "workerID", "rootID"]),
  wait: new Set(["action", "workerID", "rootID", "timeoutMs"]),
}

function isWorkerReadAction(value: string): value is OxpWorker.ClaimWorkerAction {
  return Object.hasOwn(WORKER_READ_FIELDS, value)
}

const HANDLE_ACTION_FIELDS: Readonly<Record<OxpProcess.ClaimHandleAction, ReadonlySet<string>>> = {
  status: new Set(["action", "handle", "rootID"]),
  poll: new Set(["action", "handle", "rootID", "offset", "maxBytes"]),
  wait: new Set(["action", "handle", "rootID", "offset", "maxBytes", "timeoutMs"]),
  write: new Set(["action", "handle", "rootID", "chars", "timeoutMs"]),
  kill: new Set(["action", "handle", "rootID"]),
  remove: new Set(["action", "handle", "rootID"]),
}

function isHandleAction(value: string): value is OxpProcess.ClaimHandleAction {
  return Object.hasOwn(HANDLE_ACTION_FIELDS, value)
}

/**
 * Private-ledger host ONLY: construct ONE verifier for ONE original invocation.
 * The first authority check binds the opaque process handle to the actual
 * live/archived process owner. The second check, after irreversible CAS, must
 * independently resolve that same root/connector/creation identity, or no
 * external effect begins. Never authenticate a handle via caller rootID.
 *
  * No installed recorder calls this. It is deliberately separate from the
  * static verify() policy: opaque process handles and native Session request
  * actions cannot be claimed without their real owner services and the exact
  * per-invocation identity pin.
 */
export function makeVerifier(
  authority: OxpAuthority.Interface,
  processOwner: OxpProcess.Interface,
  supervision?: OxpSupervision.Interface,
  workerOwner?: OxpWorker.Interface,
): (name: string, args: unknown) => Effect.Effect<boolean> {
  let pinned: (OxpProcess.ClaimHandleIdentity & { readonly action: OxpProcess.ClaimHandleAction }) | undefined
  let pinnedWorker: (OxpWorker.ClaimWorkerIdentity & { readonly action: OxpWorker.ClaimWorkerAction }) | undefined
  let pinnedScan: {
    readonly action: SessionScanAction
    readonly connectorID: string
    readonly rootID?: string
    readonly canonicalPath?: string
  } | undefined
  let pinnedSession: {
    readonly action: SessionReadAction | SessionMutationAction
    readonly sessionID: string
    readonly parentID?: string
    readonly projectID: string
    readonly directory: string
    readonly workspaceID?: string
    readonly createdAt: number
    readonly connectorID: string
    readonly rootID?: string
    readonly canonicalPath?: string
  } | undefined
  let pinnedRequest: {
    readonly action: OxpRequest.Input["action"]
    readonly sessionID: string
    readonly requestID?: string
    readonly projectID: string
    readonly directory: string
    readonly workspaceID?: string
    readonly createdAt: number
    readonly connectorID: string
    readonly rootID?: string
    readonly canonicalPath?: string
  } | undefined
  return (name, args) => Effect.gen(function* () {
    if (name === "openfork_session") {
      if (!supervision) return false
      let input: OxpSession.Input
      try {
        input = Schema.decodeUnknownSync(OxpSession.Parameters)(args, {
          onExcessProperty: "error",
        })
      } catch {
        return false
      }
      const action = input.action
      if (isSessionScanAction(action)) {
        const allowed = SESSION_SCAN_FIELDS[action]
        if (Object.keys(input).some((key) => !allowed.has(key))) return false
        // The native list/search leaves authorize each returned Session row
        // independently. Their one-time pre/post claim is pinned to the
        // approved root/connector scan authority, not a fabricated Session.
        // Rootless scans require explicit all-native authorization.
        if (action === "search" && !input.search?.trim() && !input.tool?.trim()) return false
        const resolved = yield* Effect.exit(authority.authorize({
          plane: "supervision", operation: "session." + action, phase: "supervise",
          ...(input.rootID ? { rootID: input.rootID } : {}),
        }))
        if (resolved._tag !== "Success") return false
        const checked = yield* Effect.exit(authority.revalidate(resolved.value, "supervise"))
        if (checked._tag !== "Success") return false
        const proof = {
          action,
          connectorID: checked.value.connectorID,
          rootID: checked.value.root?.root.id,
          canonicalPath: checked.value.root?.canonicalPath,
        }
        if (input.rootID !== undefined && proof.rootID !== input.rootID) return false
        if (pinnedScan) {
          return pinnedScan.action === proof.action &&
            pinnedScan.connectorID === proof.connectorID &&
            pinnedScan.rootID === proof.rootID &&
            pinnedScan.canonicalPath === proof.canonicalPath
        }
        pinnedScan = Object.freeze(proof)
        return true
      }
      if (!isSessionReadAction(action) && !isSessionMutationAction(action)) return false
      // P8.12 is the SINGLE reviewed Goal mutation: a revision-fenced
      // blocker-only correction. Public Session transport fields are the same
      // as Goal status, but their irreversible CLAIM and SQL authority differ.
      const goalBlock = action === "goal" && input.goal?.action === "block"
      const mutating = isSessionMutationAction(action) || goalBlock
      const allowed: ReadonlySet<string> = isSessionReadAction(action)
        ? SESSION_READ_FIELDS[action]
        : SESSION_MUTATION_FIELDS[action]
      if (Object.keys(input).some((key) => !allowed.has(key))) return false
      if (action === "goal") {
        if (!input.goal) return false
        const fields = Object.keys(input.goal)
        if (input.goal.action === "status") {
          if (fields.some((key) => key !== "action")) return false
        } else if (input.goal.action === "block") {
          // A mutation claim cannot have an implicit "latest" revision:
          // that would allow a lost COMMIT ACK to be redispatched under a
          // caller-invented invocation identity against a newer Goal.
          const revision = input.goal.expectedRevision
          const blocker = input.goal.blocker
          if (!Number.isSafeInteger(revision) || revision === undefined || revision < 0 ||
              typeof blocker !== "string" || !blocker.trim() ||
              Buffer.byteLength(blocker, "utf8") > 1024 ||
              fields.some((key) =>
                key !== "action" && key !== "blocker" && key !== "expectedRevision")) return false
        } else return false
      }
      // The only other native Session write reviewed by P8 is Todo
      // replacement. Bound its payload without requiring Todo fields on
      // separately reviewed Goal.block; neither may smuggle extra commands.
      if (isSessionMutationAction(action) && (
        !Array.isArray(input.todos) || input.todos.length > 100 ||
        input.todos.some((item) =>
          Buffer.byteLength(item.content, "utf8") > 1024 ||
          Buffer.byteLength(item.status, "utf8") > 128 ||
          Buffer.byteLength(item.priority, "utf8") > 128
        )
      )) return false
      const sessionID = action === "children" ? input.sessionID ?? input.parentID : input.sessionID
      if (!sessionID) return false
      if (action === "children" && input.parentID && input.sessionID && input.parentID !== input.sessionID)
        return false
      if (action === "read" && !input.messageID) return false
      if (action === "recall" && (input.mode === undefined || input.mode === "search") &&
          !input.search?.trim() && !input.tool?.trim()) return false
      const resolved = yield* Effect.exit(supervision.resolve(
        sessionID, "session." + action, input.rootID,
      ))
      if (resolved._tag !== "Success") return false
      const checked = yield* Effect.exit(authority.revalidate(resolved.value.admission, mutating ? "control" : "supervise"))
      if (checked._tag !== "Success") return false
      const row = resolved.value.row
      const admission = checked.value
      if (row.id !== sessionID || admission.connectorID !== resolved.value.admission.connectorID ||
          (input.rootID !== undefined && admission.root?.root.id !== input.rootID)) return false
      const proof = {
        action,
        sessionID: row.id,
        parentID: row.parentID,
        projectID: row.projectID,
        directory: row.directory,
        workspaceID: row.workspaceID,
        createdAt: row.createdAt,
        connectorID: admission.connectorID,
        rootID: admission.root?.root.id,
        canonicalPath: admission.root?.canonicalPath,
      }
      if (pinnedSession) {
        return pinnedSession.action === proof.action &&
          pinnedSession.sessionID === proof.sessionID &&
          pinnedSession.parentID === proof.parentID &&
          pinnedSession.projectID === proof.projectID &&
          pinnedSession.directory === proof.directory &&
          pinnedSession.workspaceID === proof.workspaceID &&
          pinnedSession.createdAt === proof.createdAt &&
          pinnedSession.connectorID === proof.connectorID &&
          pinnedSession.rootID === proof.rootID &&
          pinnedSession.canonicalPath === proof.canonicalPath
      }
      pinnedSession = Object.freeze(proof)
      return true
    }
    if (name === "openfork_worker") {
      // Worker handles are durable Session identities, not caller-supplied
      // root grants. ONLY native owner-attested get/result/wait may claim.
      if (!workerOwner) return false
      let input: OxpWorker.Input
      try {
        input = Schema.decodeUnknownSync(OxpWorker.Parameters)(args, { onExcessProperty: "error" })
      } catch {
        return false
      }
      const action = input.action
      if (!isWorkerReadAction(action) || !input.workerID) return false
      const fields = WORKER_READ_FIELDS[action]
      if (Object.keys(input).some((key) => !fields.has(key))) return false
      const resolved = yield* Effect.exit(workerOwner.attestReadClaim(action, input.workerID, input.rootID))
      if (resolved._tag !== "Success") return false
      const proof = resolved.value
      if (proof.workerID !== input.workerID || (input.rootID !== undefined && input.rootID !== proof.rootID)) {
        return false
      }
      if (pinnedWorker) {
        return pinnedWorker.action === action &&
          pinnedWorker.workerID === proof.workerID &&
          pinnedWorker.rootID === proof.rootID &&
          pinnedWorker.connectorID === proof.connectorID &&
          pinnedWorker.canonicalPath === proof.canonicalPath &&
          pinnedWorker.directory === proof.directory &&
          pinnedWorker.workspaceID === proof.workspaceID &&
          pinnedWorker.createdAt === proof.createdAt &&
          pinnedWorker.principalRef === proof.principalRef &&
          pinnedWorker.invocationRef === proof.invocationRef &&
          pinnedWorker.parentWorkerID === proof.parentWorkerID &&
          pinnedWorker.agent === proof.agent &&
          pinnedWorker.nestedDelegation === proof.nestedDelegation
      }
      pinnedWorker = Object.freeze({ ...proof, action })
      return true
    }
    if (name === "openfork_request") {
      // Rootless all-native supervision is legitimate; a caller root alone is
      // NEVER proof of which Session a permission/question belongs to. The
      // real resolver checks the durable Session location, grant and connector.
      if (!supervision) return false
      let input: OxpRequest.Input
      try {
        input = OxpRequest.validateInput(Schema.decodeUnknownSync(OxpRequest.Parameters)(args, {
          onExcessProperty: "error",
        }))
      } catch {
        return false
      }
      if (!input.sessionID) return false
      const operation = "request." + input.action
      const resolved = yield* Effect.exit(supervision.resolve(input.sessionID, operation, input.rootID))
      if (resolved._tag !== "Success") return false
      const checked = yield* Effect.exit(authority.revalidate(resolved.value.admission, "supervise"))
      if (checked._tag !== "Success") return false
      const row = resolved.value.row
      const admission = checked.value
      if (row.id !== input.sessionID || admission.connectorID !== resolved.value.admission.connectorID ||
          (input.rootID !== undefined && admission.root?.root.id !== input.rootID)) return false
      const proof = {
        action: input.action,
        sessionID: row.id,
        requestID: input.requestID,
        projectID: row.projectID,
        directory: row.directory,
        workspaceID: row.workspaceID,
        createdAt: row.createdAt,
        connectorID: admission.connectorID,
        rootID: admission.root?.root.id,
        canonicalPath: admission.root?.canonicalPath,
      }
      if (pinnedRequest) {
        return pinnedRequest.action === proof.action &&
          pinnedRequest.sessionID === proof.sessionID &&
          pinnedRequest.requestID === proof.requestID &&
          pinnedRequest.projectID === proof.projectID &&
          pinnedRequest.directory === proof.directory &&
          pinnedRequest.workspaceID === proof.workspaceID &&
          pinnedRequest.createdAt === proof.createdAt &&
          pinnedRequest.connectorID === proof.connectorID &&
          pinnedRequest.rootID === proof.rootID &&
          pinnedRequest.canonicalPath === proof.canonicalPath
      }
      pinnedRequest = Object.freeze(proof)
      return true
    }
    if (name !== "process") return yield* verify(name, args, authority)
    let input: OxpProcess.Input
    try {
      input = Schema.decodeUnknownSync(OxpProcess.Parameters)(args, { onExcessProperty: "error" })
    } catch {
      return false
    }
    const action = input.action
    if (!isHandleAction(action)) return yield* verify(name, args, authority)
    if (typeof input.handle !== "string") return false
    const fields = HANDLE_ACTION_FIELDS[action]
    if (Object.keys(input).some((key) => !fields.has(key))) return false
    if (action === "write" && input.chars === undefined) return false
    const owner = yield* Effect.exit(processOwner.attestHandleClaim(action, input.handle))
    if (owner._tag !== "Success") return false
    const proof = owner.value
    if (proof.handle !== input.handle || (input.rootID !== undefined && input.rootID !== proof.rootID)) {
      return false
    }
    if (pinned) {
      return pinned.action === action &&
        pinned.handle === proof.handle &&
        pinned.rootID === proof.rootID &&
        pinned.connectorID === proof.connectorID &&
        pinned.startedAt === proof.startedAt
    }
    pinned = Object.freeze({ ...proof, action })
    return true
  }).pipe(Effect.catchCause(() => Effect.succeed(false)))
}
