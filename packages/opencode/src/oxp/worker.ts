import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { SessionDelegationInspection } from "@opencode-ai/core/session/delegation-inspection"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { OxpAuthority } from "./authority"
import { OxpAgentCatalog } from "./agent-catalog"
import { OxpConfig } from "./config"
import { OxpError } from "./error"
import { meaningfulDelegationTitle } from "@opencode-ai/core/oxp-activity/delegation-group"
import { OxpModelCatalog } from "./model-catalog"
import { OxpModelSelection } from "./model-selection"
import { OxpResult } from "./result"
import { OxpRoot } from "./root"
import { OxpSchema } from "./schema"
import { OxpWorkerControl } from "./worker-control"

const MAX_WORKERS = 100
const MAX_SCAN = 1_000
const SCAN_PAGE = 100
const MAX_BATCH_WORKERS = 16
const MAX_PROMPT_BYTES = 64 * 1024

const ID = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
const Text = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_PROMPT_BYTES),
)
const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
const Workdir = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))

const WorkerStart = Schema.Struct({
  title: Schema.optional(Name).annotate({ description: "Required for batch_start: concise model-supplied task title, distinct from the prompt. Generic OXP labels are rejected." }),
  prompt: Text.annotate({ description: "Complete objective and acceptance criteria for this worker, maximum 64 KiB." }),
  agent: Schema.optional(Name).annotate({ description: "Agent identifier from agent_catalog; otherwise use configured delegation policy." }),
  model: Schema.optional(OxpSchema.ModelSelection).annotate({ description: "Model selection from model_catalog, including provider and reasoning variant when applicable." }),
  nestedDelegation: Schema.optional(Schema.Boolean).annotate({ description: "Whether this worker may delegate further; omit unless explicitly necessary." }),
}).annotate({ identifier: "Oxp.WorkerStart" })

const WorkerContinue = Schema.Struct({
  workerID: ID.annotate({ description: "Existing worker ID returned by start/list; do not create a replacement for ordinary continuation." }),
  prompt: Text.annotate({ description: "New instructions for the existing worker, not a second worker launch." }),
  agent: Schema.optional(Name).annotate({ description: "Optional agent selection override for this continuation." }),
  model: Schema.optional(OxpSchema.ModelSelection).annotate({ description: "Optional model selection override for this continuation." }),
}).annotate({ identifier: "Oxp.WorkerContinue" })

export const Parameters = Schema.Struct({
  action: Schema.Literals([
    "model_policy",
    "model_catalog",
    "agent_catalog",
    "set_default_model",
    "clear_default_model",
    "set_default_agent",
    "clear_default_agent",
    "start",
    "list",
    "get",
    "wait",
    "result",
    "continue",
    "set_selection",
    "cancel",
    "batch_start",
    "batch_list",
    "batch_get",
    "batch_wait",
    "batch_cancel",
    "batch_continue",
  ]).annotate({ description: "Discover via model_catalog/agent_catalog; start creates, continue reuses, wait/result inspect liveness, batch_* handles durable groups." }),
  rootID: Schema.optional(OxpSchema.RootID).annotate({ description: "Approved root for launch and root-owned settings; not an arbitrary filesystem path." }),
  workdir: Schema.optional(Workdir).annotate({ description: "Existing directory relative to the approved root; defaults to root. Must not escape the root." }),
  providerID: Schema.optional(Name).annotate({ description: "Model provider filter/selection where supported; prefer model_catalog for valid identifiers." }),
  modelID: Schema.optional(Name).annotate({ description: "Model ID filter/selection where supported; prefer model_catalog rather than guessing." }),
  workerID: Schema.optional(ID).annotate({ description: "Durable worker ID for get, wait, result, continue, cancel or set_selection." }),
  batchID: Schema.optional(ID).annotate({ description: "Durable batch ID returned by batch_start; use with batch_get, batch_wait and batch_cancel." }),
  title: Schema.optional(Name).annotate({ description: "Required for start and batch_start: concise model-supplied worker or batch title. Generic OXP labels are rejected." }),
  prompt: Schema.optional(Text).annotate({ description: "Instruction text for start/continue, including concrete acceptance criteria." }),
  agent: Schema.optional(Name).annotate({ description: "Agent ID from agent_catalog; an explicit selection overrides the configured preference." }),
  model: Schema.optional(OxpSchema.ModelSelection).annotate({ description: "Explicit provider/model/variant selection, validated by the host." }),
  expectedModel: Schema.optional(OxpSchema.ModelSelection).annotate({ description: "Optimistic precondition for set_selection; prevents overwriting a concurrently changed selection." }),
  nestedDelegation: Schema.optional(Schema.Boolean).annotate({ description: "Allow delegated workers to spawn descendants only when the task requires it." }),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30_000 })),
  ).annotate({ description: "Bounded time to await a worker/batch; zero polls state without blocking." }),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_WORKERS })),
  ).annotate({ description: "Limit list results to at most 100 workers." }),
  includeArchived: Schema.optional(Schema.Boolean).annotate({ description: "Include archived workers in list-style reads." }),
  workers: Schema.optional(
    Schema.Array(WorkerStart).check(Schema.isMaxLength(MAX_BATCH_WORKERS)),
  ).annotate({ description: "batch_start: up to 16 independent worker requests; stage smaller batches to localize failures." }),
  continuations: Schema.optional(
    Schema.Array(WorkerContinue).check(Schema.isMaxLength(MAX_BATCH_WORKERS)),
  ).annotate({ description: "batch_continue: existing worker IDs with prompts; avoid redundant worker creation." }),
})
export type Input = Schema.Schema.Type<typeof Parameters>

/** Narrow read-only delegated-worker actions reviewed for private-ledger P8.5. */
export type ClaimWorkerAction = "get" | "result" | "wait"
export interface ClaimWorkerIdentity {
  readonly workerID: string
  readonly rootID: string
  readonly connectorID: string
  readonly canonicalPath: string
  readonly directory: string
  readonly workspaceID?: string
  readonly createdAt: number
  readonly principalRef: string
  readonly invocationRef: string
  readonly parentWorkerID?: string
  readonly agent: string
  readonly nestedDelegation: boolean
}

export interface ParentSession {
  readonly ref: string
  readonly title?: string
}

export interface Interface {
  /**
   * P8.5 SOURCE-ONLY: attest the actual durable OXP-delegated worker and its
   * approved-root grant, without reading results or invoking a worker control.
   * The private-ledger verifier calls this independently before and after CAS.
   */
  readonly attestReadClaim: (
    action: ClaimWorkerAction,
    workerID: string,
    rootID?: OxpSchema.RootID,
  ) => Effect.Effect<ClaimWorkerIdentity, OxpError.Error>
  readonly execute: (
    input: Input,
    signal?: AbortSignal,
    parentSession?: ParentSession,
  ) => Effect.Effect<OxpResult.CapabilityResult, OxpError.Error>
}

export class Service extends Context.Service<Service, Interface>()(
  "@opencode/OxpWorker",
) {}
export const use = serviceUse(Service)

const workerHandleMetadata = (
  workerIDs: readonly string[],
  prefix = "workerID",
) =>
  Object.fromEntries(
    workerIDs.map((workerID, index) => [prefix + index, workerID]),
  )

const nativeDependency = (error: unknown) => {
  let current: unknown = error
  const seen = new Set<unknown>()
  for (let depth = 0; depth < 8 && current instanceof Error && !seen.has(current); depth++) {
    seen.add(current)
    const service = current.message.match(/Service not found:\s*([^\s)]+)/i)?.[1]
    if (service) {
      return {
        service,
        nativeError: current.name || "Error",
      }
    }
    current = current.cause
  }
  return undefined
}

export const mapControlError = (
  error: Error,
  explicitAccountID?: string,
): OxpError.Error => {
  if (OxpError.isError(error)) return error
  if (error instanceof OxpWorkerControl.InvalidWorker) {
    return new OxpError.NotFound({
      detail: "Delegated worker is not available to this OXP principal",
    })
  }
  if (error instanceof OxpWorkerControl.SelectionUnavailable) {
    if (error.explicitAccount) {
      return new OxpError.ProviderAccountUnavailable({
        detail: OxpError.boundDetail(error.message),
        ...(explicitAccountID
          ? { metadata: { accountID: explicitAccountID } }
          : {}),
      })
    }
    return new OxpError.InvalidArgument({ detail: OxpError.boundDetail(error.message) })
  }
  const dependency = nativeDependency(error)
  const dependencyDetail = dependency
    ? `Native delegated-worker runtime dependency is unavailable: ${dependency.service}`
    : undefined
  const dependencyMetadata: Record<string, string | number | boolean> = dependency
    ? {
        dependency: dependency.service.slice(0, 256),
        nativeError: dependency.nativeError.slice(0, 256),
      }
    : {}
  const cause = error.cause
  const causeDetail =
    cause instanceof Error && cause.message.length > 0
      ? OxpError.boundDetail(cause.message)
      : undefined
  if (error instanceof OxpWorkerControl.StartCommitted) {
    return new OxpError.DependencyUnavailable({
      detail: dependencyDetail ?? causeDetail ?? OxpError.boundDetail(error.message),
      metadata: {
        workerID: error.workerID,
        committed: true,
        ...dependencyMetadata,
      },
    })
  }
  if (error instanceof OxpWorkerControl.ContinueCommitted) {
    return new OxpError.DependencyUnavailable({
      detail: dependencyDetail ?? causeDetail ?? OxpError.boundDetail(error.message),
      metadata: {
        workerID: error.workerID,
        committed: true,
        ...dependencyMetadata,
      },
    })
  }
  if (error instanceof OxpWorkerControl.BatchCommitted) {
    return new OxpError.DependencyUnavailable({
      detail: dependencyDetail ?? causeDetail ?? OxpError.boundDetail(error.message),
      metadata: {
        committed: error.workerIDs.length > 0 || error.batchID !== undefined,
        workersCommitted: error.workerIDs.length,
        ...workerHandleMetadata(error.workerIDs),
        workersResidual: error.residualWorkerIDs.length,
        ...workerHandleMetadata(error.residualWorkerIDs, "residualWorkerID"),
        workersCompensated: error.compensatedWorkerIDs.length,
        ...workerHandleMetadata(
          error.compensatedWorkerIDs,
          "compensatedWorkerID",
        ),
        ...(error.batchID ? { batchID: error.batchID } : {}),
        ...dependencyMetadata,
      },
    })
  }
  if (dependency) {
    return new OxpError.DependencyUnavailable({
      detail: dependencyDetail!,
      metadata: dependencyMetadata,
    })
  }
  return new OxpError.DependencyUnavailable({
    detail: OxpError.boundDetail(error.message || "Native delegated-worker operation failed"),
    metadata: {
      nativeError: error.name.slice(0, 256),
    },
  })
}

function cancelled(signal?: AbortSignal) {
  return signal?.aborted
    ? Effect.fail<OxpError.Error>(
        new OxpError.Cancelled({ detail: "OXP worker request was cancelled" }),
      )
    : Effect.void
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const authority = yield* OxpAuthority.Service
    const agentCatalog = yield* OxpAgentCatalog.Service
    const modelCatalog = yield* OxpModelCatalog.Service
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const delegation = yield* SessionDelegationInspection.Service
    const control = yield* OxpWorkerControl.Service

    const currentIdentity = Effect.fnUntraced(function* () {
      const state = yield* config.get()
      return {
        connectorID: state.connector.id,
        principalRef: "oxp:" + state.connector.id,
        nestedDelegation: state.grant.nestedDelegation,
      }
    })

    const normalizeModel = (model: OxpSchema.ModelSelection) =>
      Effect.try({
        try: () => OxpModelSelection.normalize(model),
        catch: (cause) =>
          OxpError.isError(cause)
            ? cause
            : new OxpError.InvalidArgument({
                detail: "Invalid delegated-worker model selection",
              }),
      })

    const rootAgentPreference = (
      policy: OxpSchema.WorkerPolicy,
      rootID: OxpSchema.RootID,
    ) =>
      policy.agentRoots !== undefined
        ? policy.agentRoots.find((entry) => entry.rootID === rootID)?.defaultAgent
        : policy.defaultAgent

    /**
     * OXP owns omission semantics. By the time selection reaches the native
     * DelegatedWorker resolver both agent and model are explicit, so that lower
     * layer can validate availability without ever consulting
     * Provider.defaultModel()/recent-model state on OXP's behalf.
     */
    const resolveConfiguredSelection = Effect.fnUntraced(function* (
      target: OxpWorkerControl.Target,
      rootID: OxpSchema.RootID,
      requested: {
        readonly agent?: string
        readonly model?: OxpSchema.ModelSelection
      },
      signal?: AbortSignal,
    ) {
      const state = yield* config.get()
      const policy = state.workerPolicy ?? {
        models: [],
        agents: [],
        agentRoots: [],
      }
      const model = requested.model
        ? yield* normalizeModel(requested.model)
        : policy.defaultModel
          ? yield* normalizeModel(policy.defaultModel)
          : undefined
      if (!model) {
        return yield* new OxpError.InvalidArgument({
          detail:
            "No OXP delegated-worker default model is configured; specify model explicitly or configure the delegation default in Settings",
        })
      }
      const agent = requested.agent ?? rootAgentPreference(policy, rootID)
      if (!agent) {
        return yield* new OxpError.InvalidArgument({
          detail:
            "No OXP delegated-worker default agent is configured for this approved root; specify agent explicitly or configure the root delegation default in Settings",
        })
      }
      return yield* control
        .resolveSelection(target, { agent, model })
        .pipe(
          Effect.mapError((error) =>
            signal?.aborted
              ? new OxpError.Cancelled({ detail: "OXP worker request was cancelled" })
              : mapControlError(error, model.accountID),
          ),
        )
    })


    const workerAdmission = Effect.fnUntraced(function* (
      row: SessionDelegationInspection.WorkerRow,
      operation: string,
      rootID?: OxpSchema.RootID,
    ) {
      const identity = yield* currentIdentity()
      const origin = row.origin
      if (
        row.malformedOrigin ||
        !origin ||
        origin.producer !== "oxp" ||
        origin.principalRef !== identity.principalRef
      ) {
        return yield* new OxpError.NotFound({
          detail: "Delegated worker is not available to this OXP principal",
        })
      }
      const admission = yield* authority
        .authorize({
          plane: "delegation",
          operation,
          phase: "delegate",
          ...(rootID ? { rootID } : {}),
          path: row.directory,
        })
        .pipe(
          Effect.mapError((error): OxpError.Error =>
            error._tag === "OXP_DEPENDENCY_UNAVAILABLE"
              ? error
              : new OxpError.NotFound({
                  detail:
                    "Delegated worker is not available to this OXP principal",
                }),
          ),
        )
      const admittedRoot = admission.root?.root.id
      if (!admittedRoot || origin.rootRef !== admittedRoot) {
        return yield* new OxpError.NotFound({
          detail: "Delegated worker is not available to this OXP principal",
        })
      }
      return { row, origin, admission, identity }
    })

    const getWorker = Effect.fnUntraced(function* (
      workerID: string,
      operation: string,
      rootID?: OxpSchema.RootID,
    ) {
      const row = yield* delegation.getWorker(
        SessionSchema.ID.make(workerID),
      )
      if (!row) {
        return yield* new OxpError.NotFound({
          detail: "Delegated worker is not available to this OXP principal",
        })
      }
      return yield* workerAdmission(row, operation, rootID)
    })

    const attestReadClaim: Interface["attestReadClaim"] = Effect.fnUntraced(function* (
      action, workerID, rootID,
    ) {
      const target = yield* getWorker(workerID, "worker." + action, rootID)
      const checked = yield* authority.revalidate(target.admission, "delegate")
      const approvedRoot = checked.root
      if (!approvedRoot || checked.connectorID !== target.identity.connectorID ||
          String(target.row.id) !== workerID || target.origin.rootRef !== approvedRoot.root.id) {
        return yield* new OxpError.NotFound({
          detail: "Delegated worker is not available to this OXP principal",
        })
      }
      // No result read, Session mutation, or worker lifecycle call occurs in
      // this proof. Never return caller rootID as a substitute for owner root.
      return {
        workerID: target.row.id,
        rootID: approvedRoot.root.id,
        connectorID: checked.connectorID,
        canonicalPath: approvedRoot.canonicalPath,
        directory: target.row.directory,
        workspaceID: target.row.workspaceID,
        createdAt: target.row.createdAt,
        principalRef: target.origin.principalRef,
        invocationRef: target.origin.invocationRef,
        parentWorkerID: target.origin.parentWorkerID,
        agent: target.origin.agent,
        nestedDelegation: target.origin.nestedDelegation,
      }
    })

    const runtimeTarget = (
      row: SessionDelegationInspection.WorkerRow,
      admission: OxpAuthority.Admission,
      nested?: OxpAuthority.Admission,
      signal?: AbortSignal,
    ): OxpWorkerControl.Target => ({
      directory: row.directory,
      ...(row.workspaceID
        ? { workspaceID: row.workspaceID }
        : {}),
      ...(signal ? { signal } : {}),
      commitGuard: () =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* authority.revalidate(admission, "commit")
            if (nested) yield* authority.revalidate(nested, "commit")
            if (!admission.root) {
              return yield* new OxpError.RootRequired({
                detail: "Delegated worker operation requires an approved root",
              })
            }
          }),
        ),
    })

    const rootRuntimeTarget = (
      admission: OxpAuthority.Admission,
      nested?: OxpAuthority.Admission,
      directory?: string,
      signal?: AbortSignal,
    ): OxpWorkerControl.Target => {
      const root = admission.root
      if (!root) {
        throw new OxpError.RootRequired({
          detail: "Delegated worker operation requires an approved root",
        })
      }
      return {
        directory: directory ?? root.canonicalPath,
        ...(signal ? { signal } : {}),
        commitGuard: () =>
          Effect.runPromise(
            Effect.gen(function* () {
              yield* authority.revalidate(admission, "commit")
              if (nested) yield* authority.revalidate(nested, "commit")
              if (directory) {
                const current = yield* roots
                  .resolvePath(directory, {
                    rootID: root.root.id,
                  })
                  .pipe(
                    Effect.catchTag(
                      "OXP_NOT_FOUND",
                      () =>
                        Effect.fail(
                          new OxpError.Conflict({
                            detail: "Delegated worker workdir disappeared before commit",
                          }),
                        ),
                    ),
                  )
                if (current.path !== directory) {
                  return yield* new OxpError.Conflict({
                    detail: "Delegated worker workdir changed before commit",
                  })
                }
                const info = yield* Effect.tryPromise({
                  try: () => fs.stat(current.path),
                  catch: () =>
                    new OxpError.Conflict({
                      detail: "Delegated worker workdir disappeared before commit",
                    }),
                })
                if (!info.isDirectory()) {
                  return yield* new OxpError.Conflict({
                    detail: "Delegated worker workdir ceased to be a directory before commit",
                  })
                }
              }
            }),
          ),
      }
    }

    const resolveWorkdir = Effect.fnUntraced(function* (
      rootID: OxpSchema.RootID,
      workdir?: string,
    ) {
      const resolved = yield* roots.resolvePath(workdir ?? ".", { rootID })
      const info = yield* Effect.tryPromise({
        try: () => fs.stat(resolved.path),
        catch: () =>
          new OxpError.DependencyUnavailable({
            detail: "Unable to inspect delegated worker workdir",
          }),
      })
      if (!info.isDirectory()) {
        return yield* new OxpError.InvalidArgument({
          detail: "Delegated worker workdir must be a directory",
        })
      }
      return resolved
    })

    const projectWorker = (
      row: SessionDelegationInspection.WorkerRow,
      origin: NonNullable<SessionDelegationInspection.WorkerRow["origin"]>,
      admission: OxpAuthority.Admission,
    ) => {
      const root = admission.root
      if (!root || !("path" in root)) {
        throw new OxpError.NotFound({
          detail: "Delegated worker is not available to this OXP principal",
        })
      }
      return {
        workerID: row.id,
        title: row.title,
        agent: origin.agent,
        model: origin.model,
        nestedDelegation: origin.nestedDelegation,
        ...(origin.parentWorkerID
          ? { parentWorkerID: origin.parentWorkerID }
          : {}),
        location: {
          rootID: root.root.id,
          path: root.virtualPath,
        },
        execution: row.execution,
        archived: row.archivedAt !== undefined,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }
    }

    const batchOwned = Effect.fnUntraced(function* (
      batch: SessionDelegationInspection.BatchRow,
      operation: string,
      rootID?: OxpSchema.RootID,
    ) {
      const identity = yield* currentIdentity()
      const ownerPrefix = "oxp-batch:" + identity.principalRef + ":"
      if (
        !batch.ownerRef?.startsWith(ownerPrefix) ||
        batch.memberIDs.length === 0
      ) {
        return yield* new OxpError.NotFound({
          detail: "Delegated batch is not available to this OXP principal",
        })
      }
      const workers = []
      for (const id of batch.memberIDs) {
        workers.push(
          yield* getWorker(String(id), operation, rootID),
        )
      }
      const rootRefs = new Set(
        workers.map((worker) => worker.origin.rootRef),
      )
      const durableRoot = rootRefs.size === 1 ? [...rootRefs][0] : undefined
      if (
        !durableRoot ||
        !batch.ownerRef.startsWith(ownerPrefix + durableRoot + ":")
      ) {
        return yield* new OxpError.NotFound({
          detail: "Delegated batch is not available to this OXP principal",
        })
      }
      return { batch, workers, identity }
    })

    const executeRaw = Effect.fn("OxpWorker.execute")(function* (
      input: Input,
      signal?: AbortSignal,
      parentSession?: ParentSession,
    ) {
      yield* cancelled(signal)
      const operation = "worker." + input.action

      if (
        input.action === "model_policy" ||
        input.action === "set_default_model" ||
        input.action === "clear_default_model" ||
        input.action === "set_default_agent" ||
        input.action === "clear_default_agent"
      ) {
        if (
          (input.action === "set_default_agent" ||
            input.action === "clear_default_agent") &&
          !input.rootID
        ) {
          return yield* new OxpError.InvalidArgument({
            detail: `worker.${input.action} requires rootID`,
          })
        }
        const admission = yield* authority.authorize({
          plane: "delegation",
          operation,
          phase: input.action === "model_policy" ? "read" : "delegate",
          ...(input.rootID ? { rootID: input.rootID } : {}),
        })
        if (input.action === "model_policy") {
          const state = yield* config.get()
          yield* authority.revalidate(admission, "egress")
          const policy = state.workerPolicy ?? {
            models: [],
            agents: [],
            agentRoots: [],
          }
          const result = {
            defaultModel: policy.defaultModel ?? null,
            agentRoots: (policy.agentRoots ?? []).map((entry) => ({
              rootID: entry.rootID,
              defaultAgent: entry.defaultAgent ?? null,
            })),
          }
          return {
            title: "OpenFork delegated-worker preferences",
            output: JSON.stringify(result),
            structured: result,
          } satisfies OxpResult.CapabilityResult
        }
        if (
          input.action === "set_default_agent" ||
          input.action === "clear_default_agent"
        ) {
          const root = admission.root
          if (!root || !input.rootID) {
            return yield* new OxpError.RootRequired({
              detail: "Delegated-worker default agent requires an approved root",
            })
          }
          const agent =
            input.action === "set_default_agent" ? input.agent : undefined
          if (input.action === "set_default_agent" && !agent) {
            return yield* new OxpError.InvalidArgument({
              detail: "set_default_agent requires agent",
            })
          }
          if (agent) {
            const catalog = yield* agentCatalog.list({
              directory: root.canonicalPath,
            })
            if (!catalog.agents.some((candidate) => candidate.id === agent)) {
              return yield* new OxpError.InvalidArgument({
                detail:
                  "Requested delegated-worker default agent is unavailable in the approved root",
              })
            }
          }
          yield* authority.revalidate(admission, "commit")
          yield* config.setWorkerDefaultAgent(input.rootID, agent)
          const state = yield* config.get()
          const result = {
            rootID: input.rootID,
            defaultAgent:
              rootAgentPreference(
                state.workerPolicy ?? {
                  models: [],
                  agents: [],
                  agentRoots: [],
                },
                input.rootID,
              ) ?? null,
          }
          return {
            title: "OpenFork delegated-worker default agent updated",
            output: JSON.stringify(result),
            structured: result,
            mutation: { attempted: true, committed: true },
          } satisfies OxpResult.CapabilityResult
        }

        yield* authority.revalidate(admission, "commit")
        if (input.action === "clear_default_model") {
          yield* config.setWorkerDefaultModel(undefined)
        } else {
          if (!input.model) {
            return yield* new OxpError.InvalidArgument({
              detail: "set_default_model requires model",
            })
          }
          yield* config.setWorkerDefaultModel(
            yield* normalizeModel(input.model),
          )
        }
        const state = yield* config.get()
        const result = {
          defaultModel: state.workerPolicy?.defaultModel ?? null,
        }
        return {
          title: "OpenFork delegated-worker default model updated",
          output: JSON.stringify(result),
          structured: result,
          mutation: { attempted: true, committed: true },
        } satisfies OxpResult.CapabilityResult
      }

      if (input.action === "model_catalog") {
        if (!input.rootID) {
          return yield* new OxpError.InvalidArgument({
            detail: "worker.model_catalog requires rootID",
          })
        }
        const admission = yield* authority.authorize({
          plane: "delegation",
          operation,
          phase: "read",
          rootID: input.rootID,
        })
        const root = admission.root
        if (!root) {
          return yield* new OxpError.RootRequired({
            detail: "Delegated-worker model catalog requires an approved root",
          })
        }
        const workdir = yield* resolveWorkdir(input.rootID, input.workdir)
        const snapshot = yield* modelCatalog.list({
          directory: workdir.path,
          ...(signal ? { signal } : {}),
        })
        const providerID = input.providerID?.trim()
        const modelID = input.modelID?.trim()
        const matched = snapshot.models.filter(
          (model) =>
            (!providerID || model.providerID === providerID) &&
            (!modelID || model.modelID === modelID),
        )
        if ((providerID || modelID) && matched.length === 0) {
          return yield* new OxpError.NotFound({
            detail:
              "No delegated-worker model catalog entry matched the requested provider/model; do not substitute another model",
          })
        }
        const requested = input.limit ?? 100
        const models = matched.slice(0, requested)
        const state = yield* config.get()
        yield* authority.revalidate(admission, "egress")
        const result = {
          rootID: root.root.id,
          rootAlias: root.root.alias,
          workdir: workdir.virtualPath,
          ...(providerID ? { providerID } : {}),
          ...(modelID ? { modelID } : {}),
          configuredDefaultModel: state.workerPolicy?.defaultModel ?? null,
          total: matched.length,
          returned: models.length,
          truncated: matched.length > models.length,
          models,
          ...(snapshot.degraded
            ? {
                discovery: {
                  state: "degraded" as const,
                  ...snapshot.degraded,
                  warning:
                    "Cached model metadata is informational; the native provider must independently authorize execution",
                },
              }
            : {}),
        }
        return {
          title: "OpenFork delegated-worker model catalog",
          output: JSON.stringify(result),
          structured: result,
        } satisfies OxpResult.CapabilityResult
      }

      if (input.action === "agent_catalog") {
        if (!input.rootID) {
          return yield* new OxpError.InvalidArgument({
            detail: "worker.agent_catalog requires rootID",
          })
        }
        const admission = yield* authority.authorize({
          plane: "delegation",
          operation,
          phase: "read",
          rootID: input.rootID,
        })
        const root = admission.root
        if (!root) {
          return yield* new OxpError.RootRequired({
            detail: "Delegated-worker agent catalog requires an approved root",
          })
        }
        const workdir = yield* resolveWorkdir(input.rootID, input.workdir)
        const catalog = yield* agentCatalog.list({
          directory: workdir.path,
        })
        const state = yield* config.get()
        const policy = state.workerPolicy ?? {
          models: [],
          agents: [],
          agentRoots: [],
        }
        yield* authority.revalidate(admission, "egress")
        const result = {
          rootID: root.root.id,
          rootAlias: root.root.alias,
          workdir: workdir.virtualPath,
          agents: catalog.agents,
          nativeDefaultAgent: catalog.nativeDefaultAgent,
          configuredDefaultAgent:
            rootAgentPreference(policy, root.root.id) ?? null,
        }
        return {
          title: "OpenFork delegated-worker agent catalog",
          output: JSON.stringify(result),
          structured: result,
        } satisfies OxpResult.CapabilityResult
      }

      if (input.action === "start") {
        if (!input.rootID || !input.prompt) {
          return yield* new OxpError.InvalidArgument({
            detail: "worker.start requires rootID and prompt",
          })
        }
        const title = meaningfulDelegationTitle(input.title)
        if (!title) {
          return yield* new OxpError.InvalidArgument({
            detail: "worker.start requires a model-supplied task title; generic OXP labels are not valid titles",
          })
        }
        const admission = yield* authority.authorize({
          plane: "delegation",
          operation,
          phase: "delegate",
          rootID: input.rootID,
        })
        if (!admission.root) {
          return yield* new OxpError.RootRequired({
            detail: "Delegated-worker start requires an approved root",
          })
        }
        const workdir = yield* resolveWorkdir(input.rootID, input.workdir)
        const identity = yield* currentIdentity()
        const selected = yield* resolveConfiguredSelection(
          rootRuntimeTarget(admission, undefined, workdir.path, signal),
          input.rootID,
          {
            ...(input.agent ? { agent: input.agent } : {}),
            ...(input.model ? { model: input.model } : {}),
          },
          signal,
        )
        const nestedRequested = input.nestedDelegation === true
        const nested = nestedRequested
          ? yield* authority.authorize({
              plane: "delegation",
              operation: "worker.nested.start",
              phase: "delegate",
              rootID: input.rootID,
            })
          : undefined
        const invocationRef = "oxp-inv:" + randomUUID()
        const started = yield* control
          .start(
            rootRuntimeTarget(admission, nested, workdir.path),
            {
              title,
              parentSession,
              prompt: input.prompt,
              agent: selected.agent,
              model: selected.model,
              origin: {
                producer: "oxp",
                principalRef: identity.principalRef,
                invocationRef,
                rootRef: String(input.rootID),
                agent: selected.agent,
                model: selected.model,
                nestedDelegation: nestedRequested,
              },
            },
          )
          .pipe(
            Effect.mapError((error) =>
              mapControlError(error, selected.model.accountID),
            ),
          )
        if (signal?.aborted) {
          return yield* new OxpError.Cancelled({
            detail:
              "Delegated worker committed and continues after caller cancellation",
            metadata: { workerID: started.workerID, committed: true },
          })
        }
        const result = {
          workerID: started.workerID,
          invocationRef,
          workdir: workdir.virtualPath,
        }
        return {
          title: "OpenFork delegated worker started",
          output: JSON.stringify(result),
          structured: result,
          mutation: { attempted: true, committed: true },
        } satisfies OxpResult.CapabilityResult
      }

      if (input.action === "list") {
        const identity = yield* currentIdentity()
        const requested = input.limit ?? 50
        const rows: unknown[] = []
        let before:
          | { updatedAt: number; id: SessionSchema.ID }
          | undefined
        let scanned = 0
        while (rows.length < requested && scanned < MAX_SCAN) {
          const page = yield* delegation.listWorkers({
            producer: "oxp",
            principalRef: identity.principalRef,
            limit: Math.min(SCAN_PAGE, MAX_SCAN - scanned),
            includeArchived: input.includeArchived,
            ...(before ? { before } : {}),
          })
          if (page.length === 0) break
          scanned += page.length
          for (const row of page) {
            const projected = yield* workerAdmission(
              row,
              operation,
              input.rootID,
            ).pipe(
              Effect.flatMap(({ origin, admission }) =>
                Effect.try({
                  try: () => projectWorker(row, origin, admission),
                  catch: () =>
                    new OxpError.NotFound({
                      detail: "Delegated worker unavailable",
                    }),
                }),
              ),
              Effect.option,
            )
            if (projected._tag === "Some") rows.push(projected.value)
            if (rows.length >= requested) break
          }
          const last = page.at(-1)
          if (!last || page.length < Math.min(SCAN_PAGE, MAX_SCAN - scanned + page.length)) break
          before = { updatedAt: last.updatedAt, id: last.id }
        }
        return {
          title: "OpenFork delegated workers",
          output: JSON.stringify({ workers: rows }),
          structured: { workers: rows },
          metadata: { count: rows.length },
        } satisfies OxpResult.CapabilityResult
      }

      if (
        input.action === "get" ||
        input.action === "wait" ||
        input.action === "result" ||
        input.action === "continue" ||
        input.action === "set_selection" ||
        input.action === "cancel"
      ) {
        if (!input.workerID) {
          return yield* new OxpError.InvalidArgument({
            detail: "worker." + input.action + " requires workerID",
          })
        }
        const target = yield* getWorker(
          input.workerID,
          operation,
          input.rootID,
        )
        if (input.action === "get") {
          // Recheck at data egress: a worker/root/connector grant can revoke
          // after the durable Session lookup, before its details are returned.
          yield* authority.revalidate(target.admission, "egress")
          const result = projectWorker(target.row, target.origin, target.admission)
          return {
            title: "OpenFork delegated worker",
            output: JSON.stringify(result),
            structured: result,
          } satisfies OxpResult.CapabilityResult
        }
        const identity: OxpWorkerControl.Identity = {
          producer: "oxp",
          principalRef: target.identity.principalRef,
        }
        if (input.action === "set_selection") {
          if (!input.model) {
            return yield* new OxpError.InvalidArgument({
              detail: "worker.set_selection requires model",
            })
          }
          if (input.agent && input.agent !== target.origin.agent) {
            return yield* new OxpError.InvalidArgument({
              detail:
                "worker.set_selection changes provider/model/account/variant only; the worker agent remains immutable",
            })
          }
          const model = yield* normalizeModel(input.model)
          const expectedModel = input.expectedModel
            ? yield* normalizeModel(input.expectedModel)
            : undefined
          const result = yield* control
            .setSelection(
              runtimeTarget(target.row, target.admission),
              {
                workerID: input.workerID,
                identity,
                model,
                ...(expectedModel ? { expectedModel } : {}),
              },
            )
            .pipe(
              Effect.mapError((error) =>
                mapControlError(error, input.model?.accountID),
              ),
            )
          if (signal?.aborted && result.changed) {
            return yield* new OxpError.Cancelled({
              detail:
                "Delegated worker selection mutation committed before caller cancellation was observed",
              metadata: {
                workerID: input.workerID,
                committed: true,
              },
            })
          }
          const projected = {
            ...result,
            appliesTo: "next_turn" as const,
          }
          return {
            title: result.changed
              ? "OpenFork delegated worker selection updated"
              : "OpenFork delegated worker selection unchanged",
            output: JSON.stringify(projected),
            structured: projected,
            mutation: {
              attempted: true,
              committed: result.changed,
            },
          } satisfies OxpResult.CapabilityResult
        }

        if (input.action === "continue") {
          if (!input.prompt) {
            return yield* new OxpError.InvalidArgument({
              detail: "worker.continue requires prompt",
            })
          }
          const expectedModel = input.model
            ? yield* normalizeModel(input.model)
            : undefined
          if (input.agent && input.agent !== target.origin.agent) {
            return yield* new OxpError.InvalidArgument({
              detail:
                "Continuation agent must match the existing worker's durable selection",
            })
          }
          const nested = target.origin.nestedDelegation
            ? yield* authority
                .authorize({
                  plane: "delegation",
                  operation: "worker.nested.continue",
                  phase: "delegate",
                  path: target.row.directory,
                  ...(input.rootID ? { rootID: input.rootID } : {}),
                })
                .pipe(Effect.option)
            : undefined
          const nestedAdmission =
            nested && nested._tag === "Some" ? nested.value : undefined
          const invocationRef = "oxp-inv:" + randomUUID()
          const result = yield* control
            .continue(
              runtimeTarget(
                target.row,
                target.admission,
                nestedAdmission,
              ),
              {
                workerID: input.workerID,
                prompt: input.prompt,
                identity,
                invocationRef,
                nestedDelegation: nestedAdmission !== undefined,
                ...(expectedModel ? { expectedModel } : {}),
                ...(input.agent ? { expectedAgent: input.agent } : {}),
              },
            )
            .pipe(
              Effect.mapError((error) =>
                mapControlError(error, input.model?.accountID),
              ),
            )
          if (signal?.aborted) {
            return yield* new OxpError.Cancelled({
              detail:
                "Delegated worker continuation committed and continues after caller cancellation",
              metadata: {
                workerID: input.workerID,
                invocationRef,
                committed: true,
              },
            })
          }
          return {
            title: "OpenFork delegated worker continued",
            output: JSON.stringify(result),
            structured: { ...result, invocationRef },
            mutation: { attempted: true, committed: true },
          } satisfies OxpResult.CapabilityResult
        }
        const call =
          input.action === "wait"
            ? control.wait(
                runtimeTarget(target.row, target.admission, undefined, signal),
                {
                  workerID: input.workerID,
                  identity,
                  ...(input.timeoutMs !== undefined
                    ? { timeoutMs: input.timeoutMs }
                    : {}),
                },
              )
            : input.action === "result"
              ? control.result(runtimeTarget(target.row, target.admission), {
                  workerID: input.workerID,
                  identity,
                })
              : control.cancel(runtimeTarget(target.row, target.admission), {
                  workerID: input.workerID,
                  identity,
                })
        const result = yield* call.pipe(
          Effect.mapError((error) =>
            input.action === "wait" && signal?.aborted
              ? new OxpError.Cancelled({ detail: "OXP worker request was cancelled" })
              : mapControlError(error),
          ),
        )
        if (input.action === "wait" || input.action === "result") {
          // Control may await a long-running native Session. A pre-CLAIM check
          // or initial getWorker admission cannot authorize delayed egress.
          yield* authority.revalidate(target.admission, "egress")
        }
        if (input.action === "cancel" && signal?.aborted) {
          return yield* new OxpError.Cancelled({
            detail:
              "Delegated worker cancellation committed before caller cancellation was observed",
            metadata: {
              workerID: input.workerID,
              committed: true,
            },
          })
        }
        return {
          title: "OpenFork delegated worker " + input.action,
          output: JSON.stringify(result),
          structured: result,
          ...(input.action === "cancel"
            ? { mutation: { attempted: true, committed: true } }
            : {}),
        } satisfies OxpResult.CapabilityResult
      }

      if (input.action === "batch_start") {
        if (!input.rootID || !input.workers || input.workers.length === 0) {
          return yield* new OxpError.InvalidArgument({
            detail: "worker.batch_start requires rootID and non-empty workers",
          })
        }
        const batchTitle = meaningfulDelegationTitle(input.title)
        if (!batchTitle || input.workers.some((worker) => !meaningfulDelegationTitle(worker.title))) {
          return yield* new OxpError.InvalidArgument({
            detail: "worker.batch_start requires a model-supplied batch title and a meaningful title for every worker; generic OXP labels are not valid titles",
          })
        }
        const admission = yield* authority.authorize({
          plane: "delegation",
          operation,
          phase: "delegate",
          rootID: input.rootID,
        })
        if (!admission.root) {
          return yield* new OxpError.RootRequired({
            detail: "Delegated-worker batch start requires an approved root",
          })
        }
        const workdir = yield* resolveWorkdir(input.rootID, input.workdir)
        const identity = yield* currentIdentity()
        const selected = []
        let needsNested = false
        for (const worker of input.workers) {
          const selection = yield* resolveConfiguredSelection(
            rootRuntimeTarget(admission, undefined, workdir.path, signal),
            input.rootID,
            {
              ...(worker.agent ? { agent: worker.agent } : {}),
              ...(worker.model ? { model: worker.model } : {}),
            },
            signal,
          )
          const nestedDelegation = worker.nestedDelegation === true
          if (nestedDelegation) needsNested = true
          selected.push({ worker, selection, nestedDelegation })
        }
        const nested = needsNested
          ? yield* authority.authorize({
              plane: "delegation",
              operation: "worker.nested.batch_start",
              phase: "delegate",
              rootID: input.rootID,
            })
          : undefined
        const batchInvocationID = randomUUID()
        const batchRef = "oxp-batch:" + batchInvocationID
        const batchOwnerRef =
          "oxp-batch:" +
          identity.principalRef +
          ":" +
          input.rootID +
          ":" +
          batchInvocationID
        const result = yield* control
          .batchStart(
            rootRuntimeTarget(admission, nested, workdir.path),
            {
              name: batchTitle,
              ownerRef: batchOwnerRef,
              identity: {
                producer: "oxp",
                principalRef: identity.principalRef,
              },
              workers: selected.map(({ worker, selection, nestedDelegation }) => ({
                title: meaningfulDelegationTitle(worker.title)!,
                prompt: worker.prompt,
                agent: selection.agent,
                model: selection.model,
                origin: {
                  producer: "oxp" as const,
                  principalRef: identity.principalRef,
                  invocationRef: "oxp-inv:" + randomUUID(),
                  rootRef: String(input.rootID),
                  agent: selection.agent,
                  model: selection.model,
                  nestedDelegation,
                },
              })),
            },
          )
          .pipe(Effect.mapError((error) => mapControlError(error)))
        if (signal?.aborted) {
          return yield* new OxpError.Cancelled({
            detail:
              "Delegated batch committed and continues after caller cancellation",
            metadata: {
              batchID: result.batchID,
              workersCommitted: result.workerIDs.length,
              ...workerHandleMetadata(result.workerIDs),
              committed: true,
            },
          })
        }
        return {
          title: "OpenFork delegated batch started",
          output: JSON.stringify({ ...result, batchRef, workdir: workdir.virtualPath }),
          structured: { ...result, batchRef, workdir: workdir.virtualPath },
          mutation: { attempted: true, committed: true },
        } satisfies OxpResult.CapabilityResult
      }

      if (
        input.action === "batch_list" ||
        input.action === "batch_get" ||
        input.action === "batch_wait" ||
        input.action === "batch_cancel" ||
        input.action === "batch_continue"
      ) {
        const identity = yield* currentIdentity()
        if (input.action === "batch_list") {
          const batches = yield* delegation.listBatches({
            limit: input.limit,
            ownerRefPrefix: "oxp-batch:" + identity.principalRef + ":",
          })
          const visible = []
          for (const batch of batches) {
            const owned = yield* batchOwned(
              batch,
              operation,
              input.rootID,
            ).pipe(Effect.option)
            if (owned._tag === "Some") {
              visible.push({
                batchID: batch.id,
                name: batch.name,
                workerIDs: batch.memberIDs,
                createdAt: batch.createdAt,
                updatedAt: batch.updatedAt,
              })
            }
          }
          return {
            title: "OpenFork delegated batches",
            output: JSON.stringify({ batches: visible }),
            structured: { batches: visible },
            metadata: { count: visible.length },
          } satisfies OxpResult.CapabilityResult
        }
        if (!input.batchID) {
          return yield* new OxpError.InvalidArgument({
            detail: "worker." + input.action + " requires batchID",
          })
        }
        const batch = yield* delegation.getBatch(input.batchID as never)
        if (!batch) {
          return yield* new OxpError.NotFound({
            detail: "Delegated batch is not available to this OXP principal",
          })
        }
        const owned = yield* batchOwned(batch, operation, input.rootID)
        if (input.action === "batch_get") {
          const result = {
            batchID: batch.id,
            name: batch.name,
            workerIDs: batch.memberIDs,
            createdAt: batch.createdAt,
            updatedAt: batch.updatedAt,
          }
          return {
            title: "OpenFork delegated batch",
            output: JSON.stringify(result),
            structured: result,
          } satisfies OxpResult.CapabilityResult
        }
        const target = owned.workers[0]!
        const workerIDs = batch.memberIDs.map(String)
        const runtime = runtimeTarget(
          target.row,
          target.admission,
          undefined,
          input.action === "batch_wait" ? signal : undefined,
        )
        const controlIdentity: OxpWorkerControl.Identity = {
          producer: "oxp",
          principalRef: identity.principalRef,
        }
        const result =
          input.action === "batch_wait"
            ? yield* control
                .batchWait(runtime, {
                  identity: controlIdentity,
                  workerIDs,
                  ...(input.timeoutMs !== undefined
                    ? { timeoutMs: input.timeoutMs }
                    : {}),
                })
                .pipe(
                  Effect.mapError((error) =>
                    signal?.aborted
                      ? new OxpError.Cancelled({ detail: "OXP worker request was cancelled" })
                      : mapControlError(error),
                  ),
                )
            : input.action === "batch_cancel"
              ? yield* control
                  .batchCancel(runtime, {
                    identity: controlIdentity,
                    workerIDs,
                  })
                  .pipe(Effect.mapError(mapControlError))
              : yield* Effect.gen(function* () {
                  if (
                    !input.continuations ||
                    input.continuations.length === 0
                  ) {
                    return yield* new OxpError.InvalidArgument({
                      detail:
                        "worker.batch_continue requires non-empty continuations",
                    })
                  }
                  const members = new Set(workerIDs)
                  const resolved: Array<{
                    continuation: (typeof input.continuations)[number]
                    worker: (typeof owned.workers)[number]
                    expectedModel?: OxpSchema.ModelSelection
                  }> = []
                  let needsNested = false
                  for (const continuation of input.continuations) {
                    if (!members.has(continuation.workerID)) {
                      return yield* new OxpError.InvalidArgument({
                        detail:
                          "batch_continue workerID is not a member of the delegated batch",
                      })
                    }
                    const worker = owned.workers.find(
                      (candidate) =>
                        String(candidate.row.id) ===
                        continuation.workerID,
                    )
                    if (!worker) {
                      return yield* new OxpError.NotFound({
                        detail:
                          "Delegated batch member is not available to this OXP principal",
                      })
                    }
                    const expectedModel = continuation.model
                      ? yield* normalizeModel(continuation.model)
                      : undefined
                    if (
                      continuation.agent &&
                      continuation.agent !== worker.origin.agent
                    ) {
                      return yield* new OxpError.InvalidArgument({
                        detail:
                          "Batch continuation agent must match each existing worker's durable selection",
                      })
                    }
                    if (worker.origin.nestedDelegation) needsNested = true
                    resolved.push({ continuation, worker, expectedModel })
                  }
                  const nested = needsNested
                    ? yield* authority
                        .authorize({
                          plane: "delegation",
                          operation: "worker.nested.batch_continue",
                          phase: "delegate",
                          rootID: target.admission.root?.root.id,
                          path: target.row.directory,
                        })
                        .pipe(Effect.option)
                    : undefined
                  const nestedAdmission =
                    nested && nested._tag === "Some" ? nested.value : undefined
                  const items: OxpWorkerControl.ContinueInput[] = []
                  for (const { continuation, worker, expectedModel } of resolved) {
                    items.push({
                      workerID: continuation.workerID,
                      prompt: continuation.prompt,
                      identity: controlIdentity,
                      invocationRef: "oxp-inv:" + randomUUID(),
                      nestedDelegation:
                        worker.origin.nestedDelegation &&
                        nestedAdmission !== undefined,
                      ...(expectedModel ? { expectedModel } : {}),
                      ...(continuation.agent
                        ? { expectedAgent: continuation.agent }
                        : {}),
                    })
                  }
                  return yield* control
                    .batchContinue(
                      runtimeTarget(target.row, target.admission, nestedAdmission),
                      {
                        identity: controlIdentity,
                        items,
                      },
                    )
                    .pipe(Effect.mapError(mapControlError))
                })
        if (
          signal?.aborted &&
          (input.action === "batch_cancel" ||
            input.action === "batch_continue")
        ) {
          const committedWorkerIDs =
            input.action === "batch_cancel"
              ? workerIDs
              : (input.continuations ?? []).map((item) => item.workerID)
          return yield* new OxpError.Cancelled({
            detail:
              "Delegated batch mutation committed before caller cancellation was observed",
            metadata: {
              batchID: String(batch.id),
              workersCommitted: committedWorkerIDs.length,
              ...workerHandleMetadata(committedWorkerIDs),
              committed: true,
            },
          })
        }
        return {
          title: "OpenFork delegated batch " + input.action,
          output: JSON.stringify({ batchID: batch.id, workers: result }),
          structured: { batchID: batch.id, workers: result },
          ...(input.action === "batch_cancel" ||
          input.action === "batch_continue"
            ? { mutation: { attempted: true, committed: true } }
            : {}),
        } satisfies OxpResult.CapabilityResult
      }

      return yield* new OxpError.InvalidArgument({
        detail: "Unknown delegated-worker action",
      })
    })

    const execute: Interface["execute"] = (input, signal, parentSession) =>
      executeRaw(input, signal, parentSession).pipe(
        Effect.catch((error) => {
          if (OxpError.isError(error)) return Effect.fail(error)
          // Catalog discovery has a separate read-only failure contract.
          // Preserve safe, bounded stage metadata instead of hiding it behind
          // the generic delegated-worker error or exposing raw provider errors.
          if (error instanceof OxpModelCatalog.Unavailable) {
            return Effect.fail(
              new OxpError.DependencyUnavailable({
                detail: error.message,
                metadata: {
                  failedStage: error.failedStage,
                  cacheState: error.cacheState,
                },
              }),
            )
          }
          return Effect.fail(
            new OxpError.DependencyUnavailable({
              detail: "OXP delegated-worker operation failed",
            }),
          )
        }),
      )

    return Service.of({ execute, attestReadClaim })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    OxpAuthority.node,
    OxpAgentCatalog.node,
    OxpConfig.node,
    OxpModelCatalog.node,
    OxpRoot.node,
    SessionDelegationInspection.node,
    OxpWorkerControl.node,
  ],
})

export * as OxpWorker from "./worker"
