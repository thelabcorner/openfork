import { authTokenFromCredentials, type ServerApi } from "./server"
import type { ServerProtocol } from "./server-protocol"
import type { ServerConnection } from "@/context/server"
import type {
  AgentPartInput,
  FilePartInput,
  MentionSearchPage,
  OpencodeClient,
  PromptReviseData,
  Session,
  TextPartInput,
} from "@opencode-ai/sdk/v2/client"
import type {
  Project,
  ProjectCurrent,
  SessionApi,
  SessionCommandInput,
  SessionCommandOutput,
  SessionCompactInput,
  SessionCompactOutput,
  SessionInfo,
  SessionPromptInput,
  SessionPromptOutput,
  SessionShellInput,
  SessionShellOutput,
} from "@opencode-ai/client/promise"

type LegacyClient = OpencodeClient
type LegacyFor = (directory?: string) => LegacyClient
type CompatibleSessionApi = Omit<
  SessionApi,
  "prompt" | "command" | "shell" | "compact" | "rename" | "archive" | "remove"
> & {
  prompt: (input: SessionPromptInput & LegacyPrompt) => Promise<SessionPromptOutput>
  command: (
    input: SessionCommandInput & {
      routeIntent?: import("@opencode-ai/schema/model-select/provider-route-intent").Info
    },
  ) => Promise<SessionCommandOutput>
  shell: (input: SessionShellInput & LegacyPrompt) => Promise<SessionShellOutput>
  compact: (input: SessionCompactInput & { model?: LegacyPrompt["model"] }) => Promise<SessionCompactOutput>
  rename: (input: Parameters<SessionApi["rename"]>[0] & LegacyLocation) => ReturnType<SessionApi["rename"]>
  // archive: (input: Parameters<SessionApi["archive"]>[0] & LegacyLocation) => ReturnType<SessionApi["archive"]>
  remove: (input: Parameters<SessionApi["remove"]>[0] & LegacyLocation) => ReturnType<SessionApi["remove"]>
  pause: (input: { sessionID: string }) => Promise<void>
  resume: (input: { sessionID: string }) => Promise<void>
  regenerateTitle: (input: {
    sessionID: string
    model?: { id: string; providerID: string; variant?: string; accountID?: string; routeIntent?: import("@opencode-ai/schema/model-select/provider-route-intent").Info }
    prompt?: string
  }) => Promise<void>
}
type CompatiblePermissionApi = Omit<ServerApi["permission"], "reply"> & {
  reply: (
    input: Parameters<ServerApi["permission"]["reply"]>[0] & { location?: { directory?: string } },
  ) => ReturnType<ServerApi["permission"]["reply"]>
}
type CompatibleQuestionApi = Omit<ServerApi["question"], "reply"> & {
  reply: (
    input: Parameters<ServerApi["question"]["reply"]>[0] & { details?: string[] },
  ) => ReturnType<ServerApi["question"]["reply"]>
}
type CompatibleFindSearchInput = {
  query: string
  limit?: number
  offset?: number
  symbols?: boolean
  signal?: AbortSignal
  location?: { directory?: string }
}
type CompatibleFindApi = {
  search: (input: CompatibleFindSearchInput) => Promise<{
    location: { directory: string; project: { id: string; directory: string } }
    data: MentionSearchPage
  }>
}
type CompatiblePromptRevisorInput = {
  prompt: string
  purpose?: "prompt" | "goal" | "scheduled_task"
  target?: {
    kind: "prompt" | "goal" | "scheduled_task"
    key: string
    sourceFingerprint: string
  }
  draft?: {
    mentions: (
      | {
          id: string
          type: "file"
          token: string
          path: string
          selection?: { startLine: number; startChar: number; endLine: number; endChar: number }
        }
      | { id: string; type: "agent" | "skill"; token: string; name: string }
      | { id: string; type: "reference"; token: string; name: string; path: string }
      | { id: string; type: "resource"; token: string; name: string; clientName: string; uri: string }
    )[]
    attachments: { id: string; type: "image"; filename: string; mime: string }[]
  }
  sessionID?: string
  includeSessionContext?: boolean
  guidance?: string
  model?: { providerID: string; id: string; accountID?: string; variant?: string }
  fallbackModel?: { providerID: string; id: string; accountID?: string; variant?: string }
  /**
   * Client-owned correlation id for live advisory revision progress. Serialized
   * with the revise request so the composer can poll `progress` for exactly this
   * operation. Never persisted client-side.
   */
  operationID?: string
  location?: { directory?: string }
  /** Client-owned lifetime for the long-running revision request. Never serialized. */
  signal?: AbortSignal
}
type CompatiblePromptRevisorApi = {
  revise: (input: CompatiblePromptRevisorInput) => Promise<
    | {
        type: "revision"
        prompt: string
        references: (
          | {
              type: "file"
              content: string
              start: number
              end: number
              path: string
              selection?: { startLine: number; startChar: number; endLine: number; endChar: number }
            }
          | { type: "agent" | "skill"; content: string; start: number; end: number; name: string }
          | { type: "reference"; content: string; start: number; end: number; name: string; path: string }
          | {
              type: "resource"
              content: string
              start: number
              end: number
              name: string
              clientName: string
              uri: string
              mimeType?: string
            }
        )[]
        tools: string[]
        rounds: number
        artifactID?: string
      }
    | {
        type: "cancelled"
        tools: string[]
        rounds: number
      }
  >
  progress: (input: {
    operationID: string
    signal?: AbortSignal
  }) => Promise<CompatibleRevisionProgress | null>
  /**
   * Process-global lifecycle read for a detached revision run. `null` means
   * untracked: never started, already settled and consumed, explicitly
   * cancelled, or an older server without the route. Transport errors reject;
   * a missing observation is not evidence of a settled run.
   */
  runStatus: (input: {
    kind: CompatibleRevisionDraftArtifact["kind"]
    key: string
    operationID?: string
    signal?: AbortSignal
  }) => Promise<CompatibleRevisionRunStatus | null>
  /**
   * Explicit cancellation of a detached run or its exact pre-admission id.
   * Returns `false` when no run was cancelled/fenced or the route is absent; callers may
   * then abandon the local request, which is cancellation on legacy
   * request-scoped servers.
   */
  cancel: (input: {
    kind: CompatibleRevisionDraftArtifact["kind"]
    key: string
    operationID?: string
  }) => Promise<boolean>
}
type PromptRevisorWireBody = NonNullable<PromptReviseData["body"]> & {
  target?: CompatiblePromptRevisorInput["target"]
}
type CompatiblePromptRevisorResult = Awaited<ReturnType<CompatiblePromptRevisorApi["revise"]>>
export type CompatibleRevisionProgress = {
  operationID: string
  percent: number
  phase?: string
  note?: string
  updatedAt: number
}
export type CompatibleRevisionRunStatus =
  | {
      state: "running"
      sourceFingerprint: string
      operationID?: string
      startedAt: number
    }
  | {
      state: "failed"
      sourceFingerprint: string
      operationID?: string
      message: string
      at: number
    }
  | {
      state: "completed"
      sourceFingerprint: string
      operationID: string
      artifactID?: string
      at: number
    }
  | {
      state: "cancelled"
      sourceFingerprint: string
      operationID: string
      at: number
    }
export type CompatibleRevisionDraftArtifact = {
  id: string
  directory: string
  kind: "prompt" | "goal" | "scheduled_task"
  key: string
  purpose: "prompt" | "goal" | "scheduled_task"
  sourceFingerprint: string
  prompt: string
  references: Extract<CompatiblePromptRevisorResult, { type: "revision" }>["references"]
  timeCreated: number
}
type CompatibleRevisionDraftApi = {
  recover: (input: {
    kind: CompatibleRevisionDraftArtifact["kind"]
    key: string
  }) => Promise<CompatibleRevisionDraftArtifact | null>
  consume: (input: { id: string }) => Promise<void>
}

export class LegacyPromptRevisorProtocolError extends Error {
  override readonly name = "LegacyPromptRevisorProtocolError"
  constructor() {
    super("This server uses the retired Prompt Revisor clarification protocol and cannot complete this revision.")
  }
}

function promptRevisorResult(value: unknown): CompatiblePromptRevisorResult {
  if (value && typeof value === "object" && (value as { type?: unknown }).type === "question") {
    throw new LegacyPromptRevisorProtocolError()
  }
  return value as CompatiblePromptRevisorResult
}
export type CompatibleApi = Omit<ServerApi, "session" | "permission" | "question"> & {
  readonly session: CompatibleSessionApi
  readonly permission: CompatiblePermissionApi
  readonly question: CompatibleQuestionApi
  readonly find: CompatibleFindApi
  readonly promptRevisor: CompatiblePromptRevisorApi
  readonly revisionDraft: CompatibleRevisionDraftApi
}
type LegacyPrompt = {
  agent?: string
  model?: { providerID: string; modelID: string }
  variant?: string
  subProvider?: string
  legacyParts?: (TextPartInput | FilePartInput | AgentPartInput)[]
}
type LegacyLocation = { directory?: string }
type CompatibleInput = {
  protocol: Promise<ServerProtocol>
  current: ServerApi
  legacy: LegacyFor
  server: ServerConnection.HttpBase
  fetch?: typeof globalThis.fetch
  directory?: string
  scheduleControl?: <T>(kind: string, run: () => Promise<T>) => Promise<T>
}

function mime(uri: string) {
  const match = /^data:([^;,]+)/.exec(uri)
  return match?.[1] ?? "application/octet-stream"
}

function promptRevisorBody(value: CompatiblePromptRevisorInput): PromptRevisorWireBody {
  const { location: _location, signal: _signal, ...body } = value
  return body satisfies PromptRevisorWireBody
}

function sessionInfo(session: Session): SessionInfo & { humanInterjection?: boolean } {
  return {
    id: session.id,
    parentID: session.parentID,
    humanInterjection: session.humanInterjection,
    projectID: session.projectID,
    agent: session.agent,
    model: session.model && {
      id: session.model.id,
      providerID: session.model.providerID,
      variant: session.model.variant,
    },
    cost: session.cost ?? 0,
    tokens: session.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: session.time,
    title: session.title,
    location: { directory: session.directory, workspaceID: session.workspaceID },
    subpath: session.path,
    revert: session.revert && {
      messageID: session.revert.messageID,
      partID: session.revert.partID,
      snapshot: session.revert.snapshot,
    },
  }
}

export function createCompatibleApi(input: CompatibleInput): CompatibleApi {
  const current = createCurrentApi(input)
  const v1 = createV1Api(input)
  return lazyApi(input.protocol.then((protocol) => (protocol === "v1" ? v1 : current)))
}

function lazyApi<T extends object>(implementation: Promise<T>): T {
  const cache = new Map<string, unknown>()

  const node = (path: PropertyKey[]): unknown => {
    const key = path.map(String).join(".")
    const cached = cache.get(key)
    if (cached) return cached

    const proxy = new Proxy(function () {}, {
      get(_target, property) {
        if (property === "then") return undefined
        if (property === Symbol.toStringTag) return "OpenForkCompatibleApi"
        return node([...path, property])
      },
      apply(_target, _thisArg, args) {
        if (path.length === 0) throw new TypeError("OpenFork compatible API root is not callable")
        return implementation.then((value) => {
          let parent: unknown = value
          for (let index = 0; index < path.length - 1; index++) {
            parent = Reflect.get(parent as object, path[index]!)
          }
          const property = path[path.length - 1]!
          const method = Reflect.get(parent as object, property)
          if (typeof method !== "function") {
            throw new Error(`API method unavailable: ${path.map(String).join(".")}`)
          }
          return Reflect.apply(method, parent, args)
        })
      },
    })

    cache.set(key, proxy)
    return proxy
  }

  return node([]) as T
}

function overlayApi<T extends object, U extends object>(base: T, overrides: U): T & U {
  return new Proxy(overrides as T & U, {
    get(target, property, receiver) {
      if (Reflect.has(target, property)) return Reflect.get(target, property, receiver)
      return Reflect.get(base, property, base)
    },
    has(target, property) {
      return Reflect.has(target, property) || Reflect.has(base, property)
    },
  })
}

function createCurrentApi(input: CompatibleInput): CompatibleApi {
  return overlayApi(input.current, {
    session: overlayApi(input.current.session, {
      async interrupt(value: Parameters<ServerApi["session"]["interrupt"]>[0]) {
        const run = () => input.current.session.interrupt(value)
        return input.scheduleControl ? input.scheduleControl("session-interrupt", run) : run()
      },
      async pause(value: Parameters<CompatibleSessionApi["pause"]>[0]) {
        await post(input, `/session/${encodeURIComponent(value.sessionID)}/pause`)
      },
      async resume(value: Parameters<CompatibleSessionApi["resume"]>[0]) {
        await post(input, `/session/${encodeURIComponent(value.sessionID)}/resume`)
      },
      async regenerateTitle(value: Parameters<CompatibleSessionApi["regenerateTitle"]>[0]) {
        await post(input, `/session/${encodeURIComponent(value.sessionID)}/title/regenerate`, {
          model: value.model,
          prompt: value.prompt,
        }, "session-title")
      },
    }),
    question: overlayApi(input.current.question, {
      async reply(value: Parameters<CompatibleQuestionApi["reply"]>[0]) {
        const path = `/question/${encodeURIComponent(value.requestID)}/reply${
          input.directory ? `?directory=${encodeURIComponent(input.directory)}` : ""
        }`
        await post(input, path, { answers: value.answers, details: value.details })
      },
    }),
    find: {
      search() {
        return Promise.reject(new Error("find.search requires a v1 protocol server"))
      },
    },
    promptRevisor: {
      async revise(value: CompatiblePromptRevisorInput) {
        const directory = value.location?.directory ?? input.directory
        const path = `/prompt/revise${directory ? `?directory=${encodeURIComponent(directory)}` : ""}`
        return promptRevisorResult(await postJSON<unknown>(input, path, promptRevisorBody(value), value.signal))
      },
      progress: (value: Parameters<CompatiblePromptRevisorApi["progress"]>[0]) => promptRevisorProgress(input, value),
      runStatus: (value: Parameters<CompatiblePromptRevisorApi["runStatus"]>[0]) => promptRevisorRunStatus(input, value),
      cancel: (value: Parameters<CompatiblePromptRevisorApi["cancel"]>[0]) => promptRevisorCancel(input, value),
    },
    revisionDraft: {
      recover(value: Parameters<CompatibleRevisionDraftApi["recover"]>[0]) {
        return postJSON<CompatibleRevisionDraftArtifact | null>(input, "/revision-draft/recover", value)
      },
      async consume(value: Parameters<CompatibleRevisionDraftApi["consume"]>[0]) {
        await post(input, "/revision-draft/consume", value)
      },
    },
  }) as CompatibleApi
}

async function post(input: CompatibleInput, path: string, body?: unknown, errorService?: "session-title") {
  const headers = new Headers()
  if (body !== undefined) headers.set("content-type", "application/json")
  if (input.server.password) {
    headers.set(
      "authorization",
      `Basic ${authTokenFromCredentials({ username: input.server.username, password: input.server.password })}`,
    )
  }
  const response = await (input.fetch ?? globalThis.fetch)(new URL(path, input.server.url), {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) {
    const payload = await response.text().catch(() => "")
    const detail = serverErrorDetail(payload)
    if (errorService) {
      // A typed error from our own title endpoint is safe to display.
      // Plain text (including reverse-proxy responses) is not trusted.
      let trusted: { service: string; message: string } | undefined
      try {
        const value = JSON.parse(payload) as unknown
        if (value && typeof value === "object" && "service" in value && value.service === errorService &&
            "message" in value && typeof value.message === "string") {
          trusted = { service: errorService, message: value.message }
        }
      } catch {}
      if (trusted) throw Object.assign(new Error(trusted.message), { data: trusted })
    }
    throw new Error(detail || `POST ${path} failed: ${response.status}`)
  }
  try {
    await response.body?.cancel()
  } catch {}
}

async function postJSON<T>(input: CompatibleInput, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers = new Headers()
  if (body !== undefined) headers.set("content-type", "application/json")
  if (input.server.password) {
    headers.set(
      "authorization",
      `Basic ${authTokenFromCredentials({ username: input.server.username, password: input.server.password })}`,
    )
  }
  const response = await (input.fetch ?? globalThis.fetch)(new URL(path, input.server.url), {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    const detail = serverErrorDetail(body)
    throw new Error(detail || `POST ${path} failed: ${response.status}`)
  }
  return (await response.json()) as T
}

/**
 * Advisory reads are deliberately tolerant: an older server without the route,
 * a dropped connection, or a malformed body is "no update yet", never a
 * user-visible failure. Progress is display-only state for one in-flight
 * revision, so a failed poll simply lets the bounded cadence try again.
 */
async function getJSON<T>(
  input: CompatibleInput,
  path: string,
  signal?: AbortSignal,
  lifecycle = false,
): Promise<T | null> {
  const headers = new Headers()
  if (input.server.password) {
    headers.set(
      "authorization",
      `Basic ${authTokenFromCredentials({ username: input.server.username, password: input.server.password })}`,
    )
  }
  let response: Response
  try {
    response = await (input.fetch ?? globalThis.fetch)(new URL(path, input.server.url), {
      method: "GET",
      headers,
      signal,
    })
  } catch (error) {
    if (lifecycle) throw error
    return null
  }
  if (!response.ok) {
    try {
      await response.body?.cancel()
    } catch {
      // Nothing else to release; an already-drained body is fine.
    }
    if (lifecycle && response.status !== 404 && response.status !== 405)
      throw new Error(`GET ${path} failed: ${response.status}`)
    return null
  }
  try {
    return (await response.json()) as T
  } catch (error) {
    if (lifecycle) throw error
    return null
  }
}

function revisionProgressSnapshot(value: unknown): CompatibleRevisionProgress | null {
  if (!value || typeof value !== "object") return null
  const record = value as Partial<CompatibleRevisionProgress>
  if (typeof record.operationID !== "string" || typeof record.percent !== "number") return null
  if (!Number.isFinite(record.percent)) return null
  return record as CompatibleRevisionProgress
}

async function promptRevisorProgress(
  input: CompatibleInput,
  value: { operationID: string; signal?: AbortSignal },
): Promise<CompatibleRevisionProgress | null> {
  const raw = await getJSON<unknown>(
    input,
    `/prompt/revise/progress?operationID=${encodeURIComponent(value.operationID)}`,
    value.signal,
  )
  return revisionProgressSnapshot(raw)
}

function revisionRunStatus(value: unknown): CompatibleRevisionRunStatus | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  if (record.state === "running") {
    if (typeof record.sourceFingerprint !== "string" || typeof record.startedAt !== "number") return null
    if (record.operationID !== undefined && typeof record.operationID !== "string") return null
    return {
      state: "running",
      sourceFingerprint: record.sourceFingerprint,
      startedAt: record.startedAt,
      ...(record.operationID === undefined ? {} : { operationID: record.operationID }),
    }
  }
  if (record.state === "failed") {
    if (typeof record.sourceFingerprint !== "string") return null
    if (typeof record.message !== "string" || typeof record.at !== "number") return null
    if (record.operationID !== undefined && typeof record.operationID !== "string") return null
    return {
      state: "failed",
      sourceFingerprint: record.sourceFingerprint,
      message: record.message,
      at: record.at,
      ...(record.operationID === undefined ? {} : { operationID: record.operationID }),
    }
  }
  if (record.state === "completed" || record.state === "cancelled") {
    if (typeof record.sourceFingerprint !== "string" || typeof record.operationID !== "string" ||
        typeof record.at !== "number" || !Number.isFinite(record.at)) return null
    const base = { sourceFingerprint: record.sourceFingerprint, operationID: record.operationID, at: record.at }
    if (record.state === "cancelled") return { ...base, state: "cancelled" }
    if (record.artifactID !== undefined && typeof record.artifactID !== "string") return null
    return { ...base, state: "completed", ...(record.artifactID === undefined ? {} : { artifactID: record.artifactID }) }
  }
  return null
}

/**
 * Unlike advisory progress, lifecycle absence is authoritative. A dropped
 * connection or malformed response must not be confused with a settled run.
 */
async function promptRevisorRunStatus(
  input: CompatibleInput,
  value: Parameters<CompatiblePromptRevisorApi["runStatus"]>[0],
): Promise<CompatibleRevisionRunStatus | null> {
  const query = `kind=${encodeURIComponent(value.kind)}&key=${encodeURIComponent(value.key)}` +
    (value.operationID === undefined ? "" : `&operationID=${encodeURIComponent(value.operationID)}`)
  const raw = await getJSON<unknown>(input, `/prompt/revise/run?${query}`, value.signal, true)
  if (raw === null) return null
  const status = revisionRunStatus(raw)
  if (!status) throw new Error("Malformed prompt revision lifecycle response")
  return status
}

async function promptRevisorCancel(
  input: CompatibleInput,
  value: { kind: CompatibleRevisionDraftArtifact["kind"]; key: string; operationID?: string },
): Promise<boolean> {
  try {
    const result = await postJSON<unknown>(input, "/prompt/revise/cancel", {
      kind: value.kind,
      key: value.key,
      ...(value.operationID === undefined ? {} : { operationID: value.operationID }),
    }, AbortSignal.timeout(10_000))
    return result === true
  } catch {
    // An older server has no first-class cancel route; there the run is
    // request-scoped, so the caller's local abort remains true cancellation.
    return false
  }
}

/**
 * Server errors are tagged Effect payloads (`{_tag, message, service}`). Showing
 * the raw JSON in a toast buries the one part a user can act on, so lift
 * `message` out and keep the raw body only as a fallback.
 */
function serverErrorDetail(body: string) {
  const trimmed = body.trim()
  if (!trimmed) return ""
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>
      const message = record.message ?? record.error ?? record.detail
      if (typeof message === "string" && message.trim()) return message.trim()
    }
  } catch {
    // Not JSON: fall through to the raw body.
  }
  return trimmed.slice(0, 500)
}

function createV1Api(input: CompatibleInput): CompatibleApi {
  const directory = (location?: { directory?: string }) => location?.directory ?? input.directory
  const legacy = (location?: { directory?: string }) => input.legacy(directory(location))
  const located = <T>(data: T, value?: { directory?: string }) => ({
    location: {
      directory: directory(value) ?? "",
      project: { id: "", directory: directory(value) ?? "" },
    },
    data,
  })

  return overlayApi(input.current, {
    session: overlayApi(input.current.session, {
      async list(
        value?: Parameters<ServerApi["session"]["list"]>[0],
        options?: Parameters<ServerApi["session"]["list"]>[1],
      ) {
        if (!value?.directory && value?.search !== undefined) {
          const result = await legacy().experimental.session.list(
            {
              roots: value.parentID === null ? true : undefined,
              search: value.search,
              limit: value.limit,
            },
            options,
          )
          return { data: (result.data ?? []).map(sessionInfo), cursor: {} }
        }
        const result = await legacy({ directory: value?.directory }).session.list({
          directory: value?.directory,
          roots: value?.parentID === null ? true : undefined,
          search: value?.search,
          limit: value?.limit,
        })
        return { data: (result.data ?? []).map(sessionInfo), cursor: {} }
      },
      async create(value?: Parameters<ServerApi["session"]["create"]>[0]) {
        const result = await legacy(value?.location ?? undefined).session.create({
          directory: directory(value?.location ?? undefined),
        })
        if (!result.data) throw new Error("Failed to create session")
        return sessionInfo(result.data)
      },
      async get(value: Parameters<ServerApi["session"]["get"]>[0]) {
        const result = await legacy().session.get(value)
        if (!result.data) throw new Error(`Session not found: ${value.sessionID}`)
        return sessionInfo(result.data)
      },
      async active() {
        // Hybrid/current servers expose the bootstrap-free V2 active-session
        // surface even while protocol compatibility is still reported as v1.
        // Prefer it so a server-scoped status read never falls through the
        // legacy workspace router to process.cwd(). Genuine old servers simply
        // reject this request and retain the legacy fallback below.
        try {
          return await input.current.session.active()
        } catch {}
        const result = await legacy().session.status()
        const projected: Array<[string, { type: "running" | "interrupted" }]> = []
        for (const [sessionID, status] of Object.entries(result.data ?? {})) {
          if (status.type === "busy" || status.type === "retry")
            projected.push([sessionID, { type: "running" }])
          // A fenced, unverified lease is actionable recovery, not a spinner.
          else if (status.type === "interrupted")
            projected.push([sessionID, { type: "interrupted" }])
        }
        return Object.fromEntries(projected)
      },
      async rename(value: Parameters<ServerApi["session"]["rename"]>[0] & LegacyLocation) {
        await legacy(value).session.update({ sessionID: value.sessionID, title: value.title })
      },
      // async archive(value: Parameters<ServerApi["session"]["archive"]>[0] & LegacyLocation) {
      //   await legacy(value).session.update({ sessionID: value.sessionID, time: { archived: Date.now() } })
      // },
      async remove(value: Parameters<ServerApi["session"]["remove"]>[0] & LegacyLocation) {
        await legacy(value).session.delete(value)
      },
      async fork(value: Parameters<ServerApi["session"]["fork"]>[0]) {
        const result = await legacy().session.fork(value)
        if (!result.data) throw new Error("Failed to fork session")
        return sessionInfo(result.data)
      },
      async interrupt(value: Parameters<ServerApi["session"]["interrupt"]>[0]) {
        const run = () => legacy().session.abort(value)
        const result = await (input.scheduleControl ? input.scheduleControl("session-interrupt", run) : run())
        if (result.data !== true) throw new Error("Session abort was superseded by a newer execution")
      },
      async pause(value: Parameters<CompatibleSessionApi["pause"]>[0]) {
        await post(input, `/session/${encodeURIComponent(value.sessionID)}/pause`)
      },
      async resume(value: Parameters<CompatibleSessionApi["resume"]>[0]) {
        await post(input, `/session/${encodeURIComponent(value.sessionID)}/resume`)
      },
      async regenerateTitle(value: Parameters<CompatibleSessionApi["regenerateTitle"]>[0]) {
        await post(input, `/session/${encodeURIComponent(value.sessionID)}/title/regenerate`, {
          model: value.model,
          prompt: value.prompt,
        }, "session-title")
      },
      async prompt(value: SessionPromptInput & LegacyPrompt) {
        await legacy().session.promptAsync({
          sessionID: value.sessionID,
          messageID: value.id ?? undefined,
          agent: value.agent,
          model: value.model,
          variant: value.variant,
          subProvider: value.subProvider,
          parts: value.legacyParts ?? [
            { type: "text", text: value.text },
            ...(value.files ?? []).map((file) => ({
              type: "file" as const,
              mime: file.mention ? "text/plain" : mime(file.uri),
              url: file.uri,
              filename: file.name,
              source: file.mention
                ? {
                    type: "file" as const,
                    text: { value: file.mention.text, start: file.mention.start, end: file.mention.end },
                    path: file.uri,
                  }
                : undefined,
            })),
            ...(value.agents ?? []).map((agent) => ({
              type: "agent" as const,
              name: agent.name,
              source: agent.mention
                ? { value: agent.mention.text, start: agent.mention.start, end: agent.mention.end }
                : undefined,
            })),
          ],
        })
        return {
          admittedSeq: 0,
          id: value.id ?? "",
          sessionID: value.sessionID,
          timeCreated: Date.now(),
          type: "user",
          data: { text: value.text },
          delivery: value.delivery ?? "steer",
        }
      },
      async command(
        value: SessionCommandInput & {
          routeIntent?: import("@opencode-ai/schema/model-select/provider-route-intent").Info
        },
      ) {
        await legacy().session.command({
          sessionID: value.sessionID,
          messageID: value.id ?? undefined,
          command: value.command,
          arguments: value.arguments ?? "",
          agent: value.agent ?? undefined,
          model: value.model ? `${value.model.providerID}/${value.model.id}` : undefined,
          variant: value.model?.variant,
          routeIntent: value.routeIntent,
          parts: value.files?.map((file) => ({
            type: "file" as const,
            mime: mime(file.uri),
            url: file.uri,
            filename: file.name,
          })),
        })
        return {
          admittedSeq: 0,
          id: value.id ?? "",
          sessionID: value.sessionID,
          timeCreated: Date.now(),
          type: "user",
          data: { text: `/${value.command} ${value.arguments ?? ""}`.trim() },
          delivery: value.delivery ?? "steer",
        }
      },
      async shell(value: SessionShellInput & LegacyPrompt) {
        await legacy().session.shell({
          sessionID: value.sessionID,
          command: value.command,
          agent: value.agent,
          model: value.model,
        })
      },
      compact: async (value: SessionCompactInput & { model?: LegacyPrompt["model"] }) => {
        if (!value.model) throw new Error("A model is required to compact a V1 session")
        await legacy().session.summarize({
          sessionID: value.sessionID,
          providerID: value.model.providerID,
          modelID: value.model.modelID,
        })
        return {
          admittedSeq: 0,
          id: value.id ?? "",
          sessionID: value.sessionID,
          timeCreated: Date.now(),
          type: "compaction",
        }
      },
      revert: {
        stage: async (value: Parameters<ServerApi["session"]["revert"]["stage"]>[0]) => {
          await legacy().session.revert(value)
          return { messageID: value.messageID }
        },
        clear: async (value: Parameters<ServerApi["session"]["revert"]["clear"]>[0]) => {
          await legacy().session.unrevert(value)
        },
        commit: input.current.session.revert.commit,
      },
    }),
    promptRevisor: {
      async revise(value: CompatiblePromptRevisorInput) {
        const target = directory(value.location)
        const path = `/prompt/revise${target ? `?directory=${encodeURIComponent(target)}` : ""}`
        return promptRevisorResult(await postJSON<unknown>(input, path, promptRevisorBody(value), value.signal))
      },
      progress: (value: Parameters<CompatiblePromptRevisorApi["progress"]>[0]) => promptRevisorProgress(input, value),
      runStatus: (value: Parameters<CompatiblePromptRevisorApi["runStatus"]>[0]) => promptRevisorRunStatus(input, value),
      cancel: (value: Parameters<CompatiblePromptRevisorApi["cancel"]>[0]) => promptRevisorCancel(input, value),
    },
    revisionDraft: {
      recover(value: Parameters<CompatibleRevisionDraftApi["recover"]>[0]) {
        return postJSON<CompatibleRevisionDraftArtifact | null>(input, "/revision-draft/recover", value)
      },
      async consume(value: Parameters<CompatibleRevisionDraftApi["consume"]>[0]) {
        await post(input, "/revision-draft/consume", value)
      },
    },
    project: overlayApi(input.current.project, {
      async list() {
        return ((await legacy().project.list()).data ?? []) as Project[]
      },
      async current(value?: Parameters<ServerApi["project"]["current"]>[0]) {
        const result = await legacy(value?.location).project.current()
        if (!result.data) throw new Error("Project not found")
        return { id: result.data.id, directory: result.data.worktree } satisfies ProjectCurrent
      },
      // async update(value: Parameters<ServerApi["project"]["update"]>[0]) {
      //   const project = (await legacy().project.list()).data?.find((item) => item.id === value.projectID)
      //   const result = await legacy({ directory: project?.worktree }).project.update({
      //     ...value,
      //     directory: project?.worktree,
      //   })
      //   if (!result.data) throw new Error(`Project not found: ${value.projectID}`)
      //   return result.data as Project
      // },
      async directories(value: Parameters<ServerApi["project"]["directories"]>[0]) {
        const result = await legacy(value.location).worktree.list()
        return (result.data ?? []).map((item) => ({ directory: item }))
      },
    }),
    // path: {
    //   ...input.current.path,
    //   async get(value?: Parameters<ServerApi["path"]["get"]>[0]) {
    //     const result = await legacy(value?.location).path.get()
    //     if (!result.data) throw new Error("Path unavailable")
    //     return result.data
    //   },
    // },
    vcs: overlayApi(input.current.vcs, {
      // async get(value?: Parameters<ServerApi["vcs"]["get"]>[0]) {
      //   const result = await legacy(value?.location).vcs.get()
      //   return located({ branch: result.data?.branch, defaultBranch: result.data?.default_branch }, value?.location)
      // },
      async status(value?: Parameters<ServerApi["vcs"]["status"]>[0]) {
        const result = await legacy(value?.location).vcs.status()
        return located(result.data ?? [], value?.location)
      },
      async diff(value: Parameters<ServerApi["vcs"]["diff"]>[0]) {
        const result = await legacy(value.location).vcs.diff({
          mode: value.mode === "working" ? "git" : value.mode,
          context: value.context,
        })
        return located(
          (result.data ?? []).map((file) => ({
            file: file.file,
            patch: file.patch ?? "",
            additions: file.additions,
            deletions: file.deletions,
            status: file.status ?? "modified",
          })),
          value.location,
        )
      },
    }),
    file: overlayApi(input.current.file, {
      async list(value?: Parameters<ServerApi["file"]["list"]>[0]) {
        const result = await legacy(value?.location).file.list({ path: value?.path ?? "" })
        return located(result.data ?? [], value?.location)
      },
      async find(value: Parameters<ServerApi["file"]["find"]>[0]) {
        const result = await legacy(value.location).find.files({
          query: value.query,
          dirs: value.type === undefined ? undefined : value.type === "directory" ? "true" : "false",
          limit: value.limit,
        })
        return located(
          (result.data ?? []).map((path) => ({ path, type: value.type ?? "file" })),
          value.location,
        )
      },
    }),
    find: {
      async search(value: CompatibleFindSearchInput) {
        const result = await legacy(value.location).find.search(
          {
            query: value.query,
            limit: value.limit !== undefined ? String(value.limit) : undefined,
            offset: value.offset !== undefined ? String(value.offset) : undefined,
            symbols: value.symbols === undefined ? undefined : value.symbols ? "true" : "false",
          },
          { signal: value.signal },
        )
        const page = result.data
        const base = page?.base ?? directory(value.location) ?? ""
        return located(
          {
            base,
            results: page?.results ?? [],
            hasMore: page?.hasMore ?? false,
            total: page?.total ?? 0,
          },
          value.location,
        )
      },
    },
    integration: overlayApi(input.current.integration, {
      async get(value: Parameters<ServerApi["integration"]["get"]>[0]) {
        const methods = ((await legacy(value.location).provider.auth()).data?.[value.integrationID] ?? []).map(
          (method, index) =>
            method.type === "api"
              ? { type: "key" as const, label: method.label }
              : { type: "oauth" as const, id: String(index), label: method.label, prompts: method.prompts },
        )
        return located(
          {
            id: value.integrationID,
            name: value.integrationID,
            methods,
            connections: [],
          },
          value.location,
        )
      },
      connect: overlayApi(input.current.integration.connect, {
        key: async (value: Parameters<ServerApi["integration"]["connect"]["key"]>[0]) => {
          await legacy(value.location).auth.set({
            providerID: value.integrationID,
            auth: { type: "api", key: value.key },
          })
          await legacy(value.location).instance.dispose()
          await input.legacy().instance.dispose()
        },
      }),
      oauth: overlayApi(input.current.integration.oauth, {
        connect: async (value: Parameters<ServerApi["integration"]["oauth"]["connect"]>[0]) => {
          const method = Number(value.methodID)
          const result = await legacy(value.location).provider.oauth.authorize(
            { providerID: value.integrationID, method, inputs: value.inputs },
            { throwOnError: true },
          )
          if (!result.data) throw new Error("Failed to start OAuth authorization")
          return located(
            {
              attemptID: `${value.integrationID}:${method}`,
              url: result.data.url,
              instructions: result.data.instructions,
              mode: result.data.method,
              time: { created: Date.now(), expires: Date.now() + 10 * 60 * 1000 },
            },
            value.location,
          )
        },
        complete: async (value: Parameters<ServerApi["integration"]["oauth"]["complete"]>[0]) => {
          const method = Number(value.attemptID.split(":").at(-1))
          await legacy(value.location).provider.oauth.callback(
            { providerID: value.integrationID, method, code: value.code },
            { throwOnError: true },
          )
          await legacy(value.location).instance.dispose()
          await input.legacy().instance.dispose()
        },
        status: async (value: Parameters<ServerApi["integration"]["oauth"]["status"]>[0]) => {
          const method = Number(value.attemptID.split(":").at(-1))
          await legacy(value.location).provider.oauth.callback(
            { providerID: value.integrationID, method },
            { throwOnError: true },
          )
          await legacy(value.location).instance.dispose()
          await input.legacy().instance.dispose()
          return located(
            { status: "complete" as const, time: { created: Date.now(), expires: Date.now() } },
            value.location,
          )
        },
      }),
    }),
    pty: overlayApi(input.current.pty, {
      // async shells(value?: Parameters<ServerApi["pty"]["shells"]>[0]) {
      //   return located((await legacy(value?.location).pty.shells()).data ?? [], value?.location)
      // },
      async list(value?: Parameters<ServerApi["pty"]["list"]>[0]) {
        return located((await legacy(value?.location).pty.list()).data ?? [], value?.location)
      },
      async create(value?: Parameters<ServerApi["pty"]["create"]>[0]) {
        const result = await legacy(value?.location).pty.create({
          command: value?.command,
          args: value?.args ? [...value.args] : undefined,
          cwd: value?.cwd,
          title: value?.title,
          env: value?.env,
        })
        if (!result.data) throw new Error("Failed to create terminal")
        return located(result.data, value?.location)
      },
      async get(value: Parameters<ServerApi["pty"]["get"]>[0]) {
        const result = await legacy(value.location).pty.get({ ptyID: value.ptyID })
        if (!result.data) throw new Error(`Terminal not found: ${value.ptyID}`)
        return located(result.data, value.location)
      },
      async update(value: Parameters<ServerApi["pty"]["update"]>[0]) {
        const result = await legacy(value.location).pty.update({
          ptyID: value.ptyID,
          title: value.title,
          size: value.size,
        })
        if (!result.data) throw new Error(`Terminal not found: ${value.ptyID}`)
        return located(result.data, value.location)
      },
      async remove(value: Parameters<ServerApi["pty"]["remove"]>[0]) {
        await legacy(value.location).pty.remove({ ptyID: value.ptyID })
      },
      // async connectToken(value: Parameters<ServerApi["pty"]["connectToken"]>[0]) {
      //   const result = await legacy(value.location).pty.connectToken({ ptyID: value.ptyID })
      //   if (!result.data) throw new Error(`Failed to connect terminal: ${value.ptyID}`)
      //   return located(result.data, value.location)
      // },
    }),
    permission: overlayApi(input.current.permission, {
      async reply(value: Parameters<ServerApi["permission"]["reply"]>[0] & { location?: { directory?: string } }) {
        await legacy(value.location).permission.respond({
          sessionID: value.sessionID,
          permissionID: value.requestID,
          response: value.reply,
          directory: directory(value.location),
        })
      },
    }),
    question: overlayApi(input.current.question, {
      async reply(value: Parameters<ServerApi["question"]["reply"]>[0] & { details?: string[] }) {
        const details = value.details ?? []
        await legacy().question.reply({
          requestID: value.requestID,
          answers: value.answers.map((answer, index) => {
            const detail = details[index]?.trim()
            return detail ? [...answer, detail] : [...answer]
          }),
        })
      },
      async reject(value: Parameters<ServerApi["question"]["reject"]>[0]) {
        await legacy().question.reject({ requestID: value.requestID })
      },
    }),
  }) as CompatibleApi
}
