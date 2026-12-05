export type SidecarOxpGrant = {
  read: boolean
  write: boolean
  process: boolean
  /** Added compatibly: older resident sidecars omit this and therefore mean false. */
  code?: boolean
  /** Added compatibly: older resident sidecars omit this and therefore mean false. */
  globalUsageAnalytics?: boolean
  /** Added compatibly: older resident sidecars omit this and therefore mean false. */
  ofxpManagement?: boolean
  git: boolean
  integrations: boolean
  browser: boolean
  filesReceive: boolean
  filesSend: boolean
  automation: boolean
  sessionSupervision: "none" | "approved-roots" | "all-native"
  requestSupervision: boolean
  delegation: "disabled" | "spawn"
  nestedDelegation: boolean
}

export type SidecarOxpModelSelection = {
  providerID: string
  modelID: string
  accountID?: string
  variant?: string
  routeIntent?: SidecarOxpRouteIntent
}

/** Secret-free provider routing preference carried with OXP worker defaults. */
export type SidecarOxpRouteIntent =
  | { kind: "strategy"; strategy?: "adaptive" | "round-robin" }
  | { kind: "public" }
  | { kind: "account"; accountID: string; pin?: "hard" | "soft" }

export type SidecarOxpWorkerPolicy = {
  /** Compatibility-only remnants of the retired selection allowlist. */
  models: SidecarOxpModelSelection[]
  /** Compatibility-only remnants of the retired selection allowlist. */
  agents: string[]
  /** Active durable OXP delegation preference. */
  defaultModel?: SidecarOxpModelSelection
  /** Legacy global preference; new state is root-scoped. */
  defaultAgent?: string
  agentRoots?: Array<{
    rootID: string
    /** Compatibility-only; defaults do not need to belong to this list. */
    agents: string[]
    defaultAgent?: string
  }>
}

export type SidecarOxpAgentCatalog = {
  rootID: string
  rootAlias: string
  agents: Array<{
    id: string
    description?: string
    mode: "subagent" | "primary" | "all"
  }>
  nativeDefaultAgent: string
}

export type SidecarLegacyImport = {
  roots: Array<{ path: string; alias?: string }>
  grant: Partial<SidecarOxpGrant>
}

export type SidecarOxpState = {
  version: 1
  enabled: boolean
  connector: { id: string; label: string }
  configRevision: number
  roots: Array<{ id: string; alias: string; path: string; available: boolean; managedByProject: boolean }>
  grant: SidecarOxpGrant
  workerPolicy: SidecarOxpWorkerPolicy
  endpoint: {
    state: "stopped" | "ready" | "error"
    generation?: number
    schemaFingerprint?: string
    /** Privileged sidecar -> Electron main only. */
    url?: string
    /** Privileged sidecar -> Electron main only. */
    metadataUrl?: string
    detail?: string
  }
  metrics: {
    lastRequestAt?: number
    lastOperationAt?: number
    calls: number
    failures: number
    augmentationCalls: number
    supervisionCalls: number
    delegationCalls: number
    parentEpochs: number
    parentEpochReminders: number
    unattributedParentCalls: number
    trackedParents: number
  }
}

export type OxpSidecarRequest =
  | { action: "get-state" }
  | { action: "start" }
  | { action: "stop" }
  | { action: "revoke" }
  | { action: "set-enabled"; enabled: boolean }
  | { action: "set-grant"; patch: Partial<SidecarOxpGrant> }
  | { action: "set-worker-default-model"; model?: SidecarOxpModelSelection }
  | { action: "list-worker-agents"; rootID: string }
  | { action: "set-worker-default-agent"; rootID: string; agent?: string }
  | { action: "approve-root"; path: string; alias?: string }
  | { action: "sync-project-roots"; paths: string[] }
  | { action: "rename-root"; rootID: string; alias: string }
  | { action: "remove-root"; rootID: string }
  | { action: "set-openai-api-key"; value?: string }
  | { action: "import-legacy-config"; plan: SidecarLegacyImport }

import { parseCompletionParentRequest, isCompletionTicket, isCompletionReceipt, type CompletionParentRequest, type CompletionParentResult } from "./completion-control-contract"

export type SidecarCommand =
  | {
      type: "start"
      hostname: string
      port: number
      password: string
      userDataPath: string
    }
  | { type: "stop" }
  /**
   * Host-only acknowledgment of a candidate publication. This never crosses
   * renderer IPC and is not part of the public OXP control surface.
   */
  | { type: "oxp-runtime-accept"; trialID: string }
  | { type: "oxp-request"; id: number; request: OxpSidecarRequest }
  | { type: "completion-control"; id: number; request: CompletionParentRequest }

export type SidecarMessage =
  | { type: "runtime-info"; nodeVersion: string; arch: string; heapLimitMiB: number }
  | { type: "ready" }
  | { type: "stopped" }
  | { type: "error"; error: { message: string; stack?: string } }
  | { type: "oxp-state"; state: SidecarOxpState }
  /**
   * Candidate state plus the exact trial nonce Electron main must acknowledge.
   * The state remains privileged sidecar↔main data and is never renderer state.
   */
  | { type: "oxp-runtime-trial"; trialID: string; state: SidecarOxpState }
  | { type: "oxp-response"; id: number; ok: true; state: SidecarOxpState }
  | { type: "oxp-response"; id: number; ok: false; error: { message: string; code?: string } }
  | { type: "oxp-agent-catalog-response"; id: number; ok: true; catalog: SidecarOxpAgentCatalog }
  | { type: "oxp-agent-catalog-response"; id: number; ok: false; error: { message: string; code?: string } }
  | { type: "completion-control-response"; id: number; ok: true; result: CompletionParentResult }
  | { type: "completion-control-response"; id: number; ok: false }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isBoundedString = (value: unknown, max: number, allowEmpty = false): value is string =>
  typeof value === "string" && value.length <= max && (allowEmpty || value.length > 0)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ROOT_ALIAS = /^[a-z0-9][a-z0-9._-]{0,31}$/
const SCHEMA_FINGERPRINT = /^[a-f0-9]{64}$/

function parseModelSelection(value: unknown): SidecarOxpModelSelection | undefined {
  if (!isRecord(value)) return
  const allowed = new Set(["providerID", "modelID", "accountID", "variant", "routeIntent"])
  if (Object.keys(value).some((key) => !allowed.has(key))) return
  const providerID = value.providerID
  const modelID = value.modelID
  if (!isBoundedString(providerID, 256) || !isBoundedString(modelID, 256)) return
  if (/[\x00-\x1f\x7f]/.test(providerID) || /[\x00-\x1f\x7f]/.test(modelID)) return
  const accountID =
    value.accountID === undefined
      ? undefined
      : isBoundedString(value.accountID, 256) && !/[\x00-\x1f\x7f]/.test(value.accountID)
        ? value.accountID
        : null
  if (accountID === null) return
  const variant =
    value.variant === undefined
      ? undefined
      : isBoundedString(value.variant, 256) && !/[\x00-\x1f\x7f]/.test(value.variant)
        ? value.variant
        : null
  if (variant === null) return
  const routeIntent = value.routeIntent === undefined ? undefined : parseSidecarOxpRouteIntent(value.routeIntent)
  if (value.routeIntent !== undefined && routeIntent === undefined) return
  return {
    providerID,
    modelID,
    ...(accountID === undefined ? {} : { accountID }),
    ...(variant === undefined ? {} : { variant }),
    ...(routeIntent === undefined ? {} : { routeIntent }),
  }
}

function parseSidecarOxpRouteIntent(value: unknown): SidecarOxpRouteIntent | undefined {
  if (!isRecord(value)) return
  if (value.kind === "strategy") {
    if (Object.keys(value).some((key) => key !== "kind" && key !== "strategy")) return
    if (value.strategy !== undefined && value.strategy !== "adaptive" && value.strategy !== "round-robin") return
    return { kind: "strategy", ...(value.strategy === undefined ? {} : { strategy: value.strategy }) }
  }
  if (value.kind === "public") {
    if (Object.keys(value).some((key) => key !== "kind")) return
    return { kind: "public" }
  }
  if (value.kind === "account") {
    if (Object.keys(value).some((key) => key !== "kind" && key !== "accountID" && key !== "pin")) return
    if (!isBoundedString(value.accountID, 256) || /[\x00-\x1f\x7f]/.test(value.accountID)) return
    if (value.pin !== undefined && value.pin !== "hard" && value.pin !== "soft") return
    return {
      kind: "account",
      accountID: value.accountID,
      ...(value.pin === undefined ? {} : { pin: value.pin }),
    }
  }
  return
}

function isWorkerPolicy(value: unknown): value is SidecarOxpWorkerPolicy {
  if (!isRecord(value) || !Array.isArray(value.models) || !Array.isArray(value.agents)) return false
  if (value.models.length > 64 || value.agents.length > 64) return false
  if (!value.models.every((model) => parseModelSelection(model) !== undefined)) return false
  if (!value.agents.every((agent) => isBoundedString(agent, 256) && !/[\x00-\x1f\x7f]/.test(agent))) return false
  if (value.defaultModel !== undefined && !parseModelSelection(value.defaultModel)) return false
  if (
    value.defaultAgent !== undefined &&
    (!isBoundedString(value.defaultAgent, 256) || /[\x00-\x1f\x7f]/.test(value.defaultAgent))
  ) return false
  if (value.agentRoots !== undefined) {
    if (!Array.isArray(value.agentRoots) || value.agentRoots.length > 256) return false
    const seen = new Set<string>()
    for (const scoped of value.agentRoots) {
      if (!isRecord(scoped) || !isBoundedString(scoped.rootID, 36) || !UUID.test(scoped.rootID) || seen.has(scoped.rootID)) return false
      seen.add(scoped.rootID)
      if (!Array.isArray(scoped.agents) || scoped.agents.length > 64) return false
      if (!scoped.agents.every((agent) => isBoundedString(agent, 256) && !/[\x00-\x1f\x7f]/.test(agent))) return false
      if (
        scoped.defaultAgent !== undefined &&
        (!isBoundedString(scoped.defaultAgent, 256) || /[\x00-\x1f\x7f]/.test(scoped.defaultAgent))
      ) return false
      if (Object.keys(scoped).some((key) => !["rootID", "agents", "defaultAgent"].includes(key))) return false
    }
  }
  return Object.keys(value).every((key) =>
    ["models", "agents", "defaultModel", "defaultAgent", "agentRoots"].includes(key),
  )
}

function isAgentCatalog(value: unknown): value is SidecarOxpAgentCatalog {
  if (
    !isRecord(value) ||
    !isBoundedString(value.rootID, 36) ||
    !UUID.test(value.rootID) ||
    !isBoundedString(value.rootAlias, 32) ||
    !ROOT_ALIAS.test(value.rootAlias)
  ) return false
  if (!Array.isArray(value.agents) || value.agents.length > 256 || !isBoundedString(value.nativeDefaultAgent, 256)) return false
  if (Object.keys(value).some((key) => !["rootID", "rootAlias", "agents", "nativeDefaultAgent"].includes(key))) return false
  return value.agents.every((agent) => {
    if (!isRecord(agent) || !isBoundedString(agent.id, 256) || /[\x00-\x1f\x7f]/.test(agent.id)) return false
    if (!["subagent", "primary", "all"].includes(String(agent.mode))) return false
    if (agent.description !== undefined && !isBoundedString(agent.description, 2048, true)) return false
    return Object.keys(agent).every((key) => ["id", "description", "mode"].includes(key))
  })
}




function parsePrivilegedEndpointUrl(value: unknown, metadata = false) {
  if (!isBoundedString(value, 8192)) return
  try {
    const url = new URL(value)
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      !url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) return
    const prefix = metadata ? "/.well-known/oauth-protected-resource/mcp/" : "/mcp/"
    if (!url.pathname.startsWith(prefix)) return
    const token = url.pathname.slice(prefix.length)
    // randomBytes(32).toString("base64url") is exactly 43 URL-safe chars.
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return
    return { origin: url.origin, token }
  } catch {
    return
  }
}

const grantKeys = new Set<keyof SidecarOxpGrant>([
  "read",
  "write",
  "process",
  "code",
  "globalUsageAnalytics",
  "git",
  "integrations",
  "browser",
  "filesReceive",
  "filesSend",
  "automation",
  "sessionSupervision",
  "requestSupervision",
  "delegation",
  "nestedDelegation",
  "ofxpManagement",
])

function isGrantValue(key: keyof SidecarOxpGrant, value: unknown) {
  if (key === "sessionSupervision") return value === "none" || value === "approved-roots" || value === "all-native"
  if (key === "delegation") return value === "disabled" || value === "spawn"
  return typeof value === "boolean"
}

export function parseSidecarGrantPatch(value: unknown): Partial<SidecarOxpGrant> | undefined {
  if (!isRecord(value)) return
  const patch: Partial<SidecarOxpGrant> = {}
  for (const [rawKey, item] of Object.entries(value)) {
    const key = rawKey as keyof SidecarOxpGrant
    if (!grantKeys.has(key) || !isGrantValue(key, item)) return
    Object.assign(patch, { [key]: item })
  }
  return patch
}

export function parseSidecarLegacyImport(value: unknown): SidecarLegacyImport | undefined {
  if (!isRecord(value) || !Array.isArray(value.roots) || value.roots.length > 64) return
  const roots: SidecarLegacyImport["roots"] = []
  for (const item of value.roots) {
    if (!isRecord(item) || !isBoundedString(item.path, 4096)) return
    let alias: string | undefined
    if (item.alias !== undefined) {
      if (!isBoundedString(item.alias, 64)) return
      alias = item.alias
    }
    if (Object.keys(item).some((key) => key !== "path" && key !== "alias")) return
    roots.push({
      path: item.path,
      ...(alias === undefined ? {} : { alias }),
    })
  }
  const grant = parseSidecarGrantPatch(value.grant)
  if (!grant) return
  if (Object.keys(value).some((key) => key !== "roots" && key !== "grant")) return
  return { roots, grant }
}

export function isSidecarOxpGrant(value: unknown): value is SidecarOxpGrant {
  if (!isRecord(value)) return false
  if (Object.keys(value).some((key) => !grantKeys.has(key as keyof SidecarOxpGrant))) return false
  return [...grantKeys].every((key) =>
    key === "code" || key === "globalUsageAnalytics" || key === "ofxpManagement"
      ? value[key] === undefined || isGrantValue(key, value[key])
      : key in value && isGrantValue(key, value[key]),
  )
}

export function isSidecarOxpState(value: unknown): value is SidecarOxpState {
  if (!isRecord(value) || value.version !== 1 || typeof value.enabled !== "boolean") return false
  if (
    !isRecord(value.connector) ||
    !isBoundedString(value.connector.id, 36) ||
    !UUID.test(value.connector.id) ||
    !isBoundedString(value.connector.label, 80)
  ) return false
  if (!Number.isSafeInteger(value.configRevision) || Number(value.configRevision) < 1) return false
  if (!Array.isArray(value.roots) || value.roots.length > 256) return false
  for (const root of value.roots) {
    if (!isRecord(root)) return false
    if (
      !isBoundedString(root.id, 36) ||
      !UUID.test(root.id) ||
      !isBoundedString(root.alias, 32) ||
      !ROOT_ALIAS.test(root.alias) ||
      !isBoundedString(root.path, 4096)
    ) return false
    if (typeof root.available !== "boolean" || typeof root.managedByProject !== "boolean") return false
  }
  if (!isSidecarOxpGrant(value.grant)) return false
  if (!isWorkerPolicy(value.workerPolicy)) return false
  if (value.workerPolicy.agentRoots) {
    const rootIDs = new Set(
      value.roots.map((root) => String((root as Record<string, unknown>).id)),
    )
    if (value.workerPolicy.agentRoots.some((entry) => !rootIDs.has(entry.rootID))) return false
  }
  if (!isRecord(value.endpoint) || !["stopped", "ready", "error"].includes(String(value.endpoint.state))) return false
  if (value.endpoint.generation !== undefined && (!Number.isSafeInteger(value.endpoint.generation) || Number(value.endpoint.generation) < 1)) return false
  if (
    value.endpoint.schemaFingerprint !== undefined &&
    (!isBoundedString(value.endpoint.schemaFingerprint, 64) || !SCHEMA_FINGERPRINT.test(value.endpoint.schemaFingerprint))
  ) return false
  const endpointUrl = value.endpoint.url === undefined ? undefined : parsePrivilegedEndpointUrl(value.endpoint.url)
  const metadataUrl = value.endpoint.metadataUrl === undefined ? undefined : parsePrivilegedEndpointUrl(value.endpoint.metadataUrl, true)
  if (value.endpoint.url !== undefined && !endpointUrl) return false
  if (value.endpoint.metadataUrl !== undefined && !metadataUrl) return false
  if (value.endpoint.state === "ready") {
    if (!endpointUrl || !metadataUrl || endpointUrl.origin !== metadataUrl.origin || endpointUrl.token !== metadataUrl.token) return false
    if (value.endpoint.generation === undefined || value.endpoint.schemaFingerprint === undefined) return false
  } else if (
    value.endpoint.url !== undefined ||
    value.endpoint.metadataUrl !== undefined ||
    value.endpoint.schemaFingerprint !== undefined
  ) {
    return false
  }
  if (value.endpoint.detail !== undefined && !isBoundedString(value.endpoint.detail, 2048, true)) return false
  if (!isRecord(value.metrics)) return false
  for (const key of [
    "calls",
    "failures",
    "augmentationCalls",
    "supervisionCalls",
    "delegationCalls",
    "parentEpochs",
    "parentEpochReminders",
    "unattributedParentCalls",
    "trackedParents",
  ] as const) {
    const metric = value.metrics[key]
    if (!Number.isSafeInteger(metric) || Number(metric) < 0) return false
  }
  for (const key of ["lastRequestAt", "lastOperationAt"] as const) {
    const metric = value.metrics[key]
    if (metric !== undefined && (!Number.isFinite(metric) || Number(metric) < 0)) return false
  }
  return true
}

export function parseSidecarCommand(value: unknown): SidecarCommand | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return
  if (value.type === "completion-control") {
    if (Object.keys(value).length !== 3 || !Number.isSafeInteger(value.id) || Number(value.id) < 1) return
    const request = parseCompletionParentRequest(value.request)
    if (!request) return
    return { type: "completion-control", id: value.id as number, request }
  }
  if (value.type === "stop") return { type: "stop" }
  if (value.type === "oxp-runtime-accept") {
    if (typeof value.trialID !== "string" || !UUID.test(value.trialID)) return
    return { type: "oxp-runtime-accept", trialID: value.trialID }
  }
  if (value.type === "start") {
    if (!isBoundedString(value.hostname, 255) || !Number.isSafeInteger(value.port) || Number(value.port) < 0 || Number(value.port) > 65535) return
    if (!isBoundedString(value.password, 16 * 1024, true) || !isBoundedString(value.userDataPath, 4096)) return
    return {
      type: "start",
      hostname: value.hostname,
      port: Number(value.port),
      password: value.password,
      userDataPath: value.userDataPath,
    }
  }
  if (value.type !== "oxp-request" || !Number.isSafeInteger(value.id) || Number(value.id) < 1 || !isRecord(value.request)) return
  const request = value.request
  switch (request.action) {
    case "get-state":
    case "start":
    case "stop":
    case "revoke":
      return { type: "oxp-request", id: value.id as number, request: { action: request.action } }
    case "set-enabled":
      if (typeof request.enabled !== "boolean") return
      return { type: "oxp-request", id: value.id as number, request: { action: request.action, enabled: request.enabled } }
    case "set-grant":
      {
        const patch = parseSidecarGrantPatch(request.patch)
        if (!patch) return
        return { type: "oxp-request", id: value.id as number, request: { action: request.action, patch } }
      }
    case "set-worker-default-model":
      if (request.model === undefined) {
        return { type: "oxp-request", id: value.id as number, request: { action: request.action } }
      }
      {
        const model = parseModelSelection(request.model)
        if (!model) return
        return { type: "oxp-request", id: value.id as number, request: { action: request.action, model } }
      }
    case "list-worker-agents":
      if (!isBoundedString(request.rootID, 128)) return
      return {
        type: "oxp-request",
        id: value.id as number,
        request: { action: request.action, rootID: request.rootID },
      }
    case "set-worker-default-agent":
      if (!isBoundedString(request.rootID, 128)) return
      {
        let agent: string | undefined
        if (request.agent !== undefined) {
          if (!isBoundedString(request.agent, 256) || /[\x00-\x1f\x7f]/.test(request.agent)) return
          agent = request.agent
        }
        return {
          type: "oxp-request",
          id: value.id as number,
          request: {
            action: request.action,
            rootID: request.rootID,
            ...(agent === undefined ? {} : { agent }),
          },
        }
      }
    case "approve-root":
      {
        if (!isBoundedString(request.path, 4096)) return
        let alias: string | undefined
        if (request.alias !== undefined) {
          if (!isBoundedString(request.alias, 64)) return
          alias = request.alias
        }
        return {
          type: "oxp-request",
          id: value.id as number,
          request: { action: request.action, path: request.path, ...(alias ? { alias } : {}) },
        }
      }
    case "sync-project-roots":
      if (
        !Array.isArray(request.paths) ||
        request.paths.length > 256 ||
        !request.paths.every((item) => isBoundedString(item, 4096))
      ) return
      return {
        type: "oxp-request",
        id: value.id as number,
        request: { action: request.action, paths: [...request.paths] },
      }
    case "rename-root":
      if (!isBoundedString(request.rootID, 128) || !isBoundedString(request.alias, 64)) return
      return { type: "oxp-request", id: value.id as number, request: { action: request.action, rootID: request.rootID, alias: request.alias } }
    case "remove-root":
      if (!isBoundedString(request.rootID, 128)) return
      return { type: "oxp-request", id: value.id as number, request: { action: request.action, rootID: request.rootID } }
    case "set-openai-api-key":
      {
        let apiKey: string | undefined
        if (request.value !== undefined) {
          if (!isBoundedString(request.value, 16 * 1024)) return
          apiKey = request.value
        }
        return {
          type: "oxp-request",
          id: value.id as number,
          request: {
            action: request.action,
            ...(apiKey === undefined ? {} : { value: apiKey }),
          },
        }
      }
    case "import-legacy-config":
      {
        const plan = parseSidecarLegacyImport(request.plan)
        if (!plan) return
        return { type: "oxp-request", id: value.id as number, request: { action: request.action, plan } }
      }
    default:
      return
  }
}

export function isSidecarMessage(value: unknown): value is SidecarMessage {
  if (!isRecord(value) || typeof value.type !== "string") return false
  if (value.type === "completion-control-response") {
    if (!Number.isSafeInteger(value.id) || Number(value.id) < 1) return false
    if (value.ok === false) return Object.keys(value).length === 3
    return value.ok === true && Object.keys(value).length === 4 &&
      (value.result === null || isCompletionTicket(value.result) || isCompletionReceipt(value.result))
  }
  if (value.type === "runtime-info") {
    return isBoundedString(value.nodeVersion, 32) && isBoundedString(value.arch, 16) &&
      Number.isSafeInteger(value.heapLimitMiB) && Number(value.heapLimitMiB) >= 1_024 && Number(value.heapLimitMiB) <= 131_072
  }
  if (value.type === "ready" || value.type === "stopped") return true
  if (value.type === "error") {
    return isRecord(value.error) && isBoundedString(value.error.message, 4096, true) && (value.error.stack === undefined || isBoundedString(value.error.stack, 64 * 1024, true))
  }
  if (value.type === "oxp-state") return isSidecarOxpState(value.state)
  if (value.type === "oxp-runtime-trial") {
    return typeof value.trialID === "string" && UUID.test(value.trialID) && isSidecarOxpState(value.state)
  }
  if (value.type === "oxp-agent-catalog-response") {
    if (!Number.isSafeInteger(value.id) || Number(value.id) < 1 || typeof value.ok !== "boolean") return false
    if (value.ok) return isAgentCatalog(value.catalog)
    return isRecord(value.error) && isBoundedString(value.error.message, 4096, true) && (value.error.code === undefined || isBoundedString(value.error.code, 128, true))
  }
  if (value.type !== "oxp-response" || !Number.isSafeInteger(value.id) || Number(value.id) < 1 || typeof value.ok !== "boolean") return false
  if (value.ok) return isSidecarOxpState(value.state)
  return isRecord(value.error) && isBoundedString(value.error.message, 4096, true) && (value.error.code === undefined || isBoundedString(value.error.code, 128, true))
}
