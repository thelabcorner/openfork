/**
 * Presentation-only projection of the read-only Docker tool.
 *
 * The backend owns Docker semantics. This module only reads the bounded,
 * versioned `metadata.observations` projection plus scalar metadata; it never
 * parses free-form output, invokes Docker, or scans session history.
 */

type ObjectRecord = Record<string, unknown>

const ACTIONS = [
  "status",
  "discover",
  "overview",
  "containers",
  "inspect",
  "logs",
  "topology",
  "diagnose",
  "plan",
] as const

export type DockerAction = (typeof ACTIONS)[number]

const OBSERVATION_ACTIONS = new Set<DockerAction>([
  "discover",
  "overview",
  "containers",
  "inspect",
  "topology",
  "diagnose",
  "plan",
])

const MAX_ROWS = 512
const MAX_PORTS = 16
const MAX_DEPENDENCIES = 16
const MAX_FINDINGS = 64

function record(value: unknown): ObjectRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as ObjectRecord) : undefined
}

function text(value: unknown, max = 512): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

export type DockerProjectRow = {
  name: string
  status?: string
  configFiles?: number
}

export type DockerPort = {
  container: string
  host?: string
  published?: string
}

export type DockerContainerRow = {
  id?: string
  name: string
  service?: string
  state?: string
  running?: boolean
  health?: string
  exitCode?: number
  restartCount?: number
  portCount?: number
  ports: readonly DockerPort[]
  portsTruncated: boolean
  dependencies: readonly string[]
  dependenciesTruncated: boolean
}

export type DockerObservations =
  | {
      version: 1
      kind: "projects"
      rows: readonly DockerProjectRow[]
      observed: number
      truncated: boolean
    }
  | {
      version: 1
      kind: "containers"
      rows: readonly DockerContainerRow[]
      observed: number
      truncated: boolean
    }

function port(raw: unknown): DockerPort | undefined {
  const value = record(raw)
  const container = text(value?.container, 64)
  if (!container) return undefined
  const host = text(value?.host, 80)
  const published = text(value?.published, 16)
  return { container, ...(host ? { host } : {}), ...(published ? { published } : {}) }
}

function projectRow(raw: unknown): DockerProjectRow | undefined {
  const value = record(raw)
  const name = text(value?.name, 256)
  if (!name) return undefined
  const status = text(value?.status, 160)
  const configFiles = num(value?.configFiles)
  return { name, ...(status ? { status } : {}), ...(configFiles !== undefined ? { configFiles } : {}) }
}

function containerRow(raw: unknown): DockerContainerRow | undefined {
  const value = record(raw)
  const name = text(value?.name, 256)
  if (!name) return undefined
  const id = text(value?.id, 128)
  const service = text(value?.service, 256)
  const state = text(value?.state, 64)
  const running = bool(value?.running)
  const health = text(value?.health, 32)
  const exitCode = num(value?.exitCode)
  const restartCount = num(value?.restartCount)
  const portCount = num(value?.portCount)
  const ports = Array.isArray(value?.ports)
    ? value.ports.slice(0, MAX_PORTS).flatMap((entry) => {
        const parsed = port(entry)
        return parsed ? [parsed] : []
      })
    : []
  const dependencies = Array.isArray(value?.dependencies)
    ? value.dependencies.slice(0, MAX_DEPENDENCIES).flatMap((entry) => {
        const parsed = text(entry, 64)
        return parsed ? [parsed] : []
      })
    : []
  return {
    name,
    ...(id ? { id } : {}),
    ...(service ? { service } : {}),
    ...(state ? { state } : {}),
    ...(running !== undefined ? { running } : {}),
    ...(health ? { health } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(restartCount !== undefined ? { restartCount } : {}),
    ...(portCount !== undefined ? { portCount } : {}),
    ports,
    portsTruncated: value?.portsTruncated === true,
    dependencies,
    dependenciesTruncated: value?.dependenciesTruncated === true,
  }
}

export function dockerAction(metadata: unknown): DockerAction | undefined {
  const value = text(record(metadata)?.action, 32)
  return value && (ACTIONS as readonly string[]).includes(value) ? (value as DockerAction) : undefined
}

/** Validate and bound the versioned observation projection. Unknown versions are ignored. */
export function dockerObservations(metadata: unknown): DockerObservations | undefined {
  const raw = record(record(metadata)?.observations)
  if (!raw || raw.version !== 1) return undefined
  const kind = raw.kind
  if (kind !== "projects" && kind !== "containers") return undefined
  const all = Array.isArray(raw.rows) ? raw.rows : []
  const retained = all.slice(0, MAX_ROWS)
  const observed = num(raw.observed)
  if (kind === "projects") {
    const rows = retained.flatMap((entry) => {
      const parsed = projectRow(entry)
      return parsed ? [parsed] : []
    })
    return {
      version: 1,
      kind,
      rows,
      observed: Math.max(observed ?? all.length, rows.length),
      truncated: raw.truncated === true || all.length > retained.length,
    }
  }
  const rows = retained.flatMap((entry) => {
    const parsed = containerRow(entry)
    return parsed ? [parsed] : []
  })
  return {
    version: 1,
    kind,
    rows,
    observed: Math.max(observed ?? all.length, rows.length),
    truncated: raw.truncated === true || all.length > retained.length,
  }
}

export function dockerProjectRows(metadata: unknown): readonly DockerProjectRow[] {
  const observations = dockerObservations(metadata)
  return observations?.kind === "projects" ? observations.rows : []
}

export function dockerContainerRows(metadata: unknown): readonly DockerContainerRow[] {
  const observations = dockerObservations(metadata)
  return observations?.kind === "containers" ? observations.rows : []
}

export type DockerFinding = {
  severity: "info" | "warning" | "critical"
  code?: string
  detail?: string
}

export function dockerFindings(metadata: unknown): readonly DockerFinding[] {
  const raw = record(metadata)?.findings
  if (!Array.isArray(raw)) return []
  return raw.slice(0, MAX_FINDINGS).flatMap((entry) => {
    const value = record(entry)
    const severity = value?.severity
    if (severity !== "info" && severity !== "warning" && severity !== "critical") return []
    const code = text(value?.code, 120)
    const detail = text(value?.detail, 400)
    return [{ severity, ...(code ? { code } : {}), ...(detail ? { detail } : {}) }]
  })
}

export type DockerPlanOperation = "start" | "stop" | "restart"
export type DockerPlanDisposition = "change" | "noop"

export type DockerPlan = {
  version: 1
  operation: DockerPlanOperation
  disposition: DockerPlanDisposition
  fingerprint: string
  target: {
    project: string
    service: string
    container: string
    id: string
  }
  observed: {
    state: string
    running: boolean
    startedAt?: string
    finishedAt?: string
    restartCount?: number
    exitCode?: number
  }
  desiredRunning: boolean
  approvalGranted: false
  executionAvailable: false
}

const PLAN_OPERATIONS = new Set<DockerPlanOperation>(["start", "stop", "restart"])
const PLAN_DISPOSITIONS = new Set<DockerPlanDisposition>(["change", "noop"])
const FINGERPRINT = /^[0-9a-f]{64}$/i

/**
 * Validate the read-only lifecycle preview. This parser intentionally rejects
 * anything that could read as approval or execution, and never infers an
 * "applied" state from the presence of a plan.
 */
export function dockerPlan(metadata: unknown): DockerPlan | undefined {
  const raw = record(record(metadata)?.plan)
  if (!raw || raw.version !== 1) return undefined
  const operation = text(raw.operation, 16) as DockerPlanOperation | undefined
  const disposition = text(raw.disposition, 16) as DockerPlanDisposition | undefined
  const fingerprint = text(raw.fingerprint, 128)
  const target = record(raw.target)
  const observed = record(raw.observed)
  if (!operation || !PLAN_OPERATIONS.has(operation)) return undefined
  if (!disposition || !PLAN_DISPOSITIONS.has(disposition)) return undefined
  if (!fingerprint || !FINGERPRINT.test(fingerprint)) return undefined
  if (raw.approvalGranted !== false || raw.executionAvailable !== false) return undefined
  const project = text(target?.project, 256)
  const service = text(target?.service, 256)
  const container = text(target?.container, 256)
  const id = text(target?.id, 128)
  const state = text(observed?.state, 64)
  const running = bool(observed?.running)
  if (!project || !service || !container || !id || !state || running === undefined) return undefined
  const startedAt = text(observed?.startedAt, 64)
  const finishedAt = text(observed?.finishedAt, 64)
  const restartCount = num(observed?.restartCount)
  const exitCode = num(observed?.exitCode)
  if (typeof raw.desiredRunning !== "boolean") return undefined
  return {
    version: 1,
    operation,
    disposition,
    fingerprint,
    target: { project, service, container, id },
    observed: {
      state,
      running,
      ...(startedAt ? { startedAt } : {}),
      ...(finishedAt ? { finishedAt } : {}),
      ...(restartCount !== undefined ? { restartCount } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    },
    desiredRunning: raw.desiredRunning,
    approvalGranted: false,
    executionAvailable: false,
  }
}

export type DockerPortInfo = {
  container: string
  host?: string
  published?: string
}

export function dockerInspectPorts(metadata: unknown): readonly DockerPortInfo[] {
  const raw = record(metadata)?.ports
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 64).flatMap((entry) => {
    const parsed = port(entry)
    return parsed ? [parsed] : []
  })
}

export type DockerMountInfo = {
  type?: string
  destination: string
  readOnly: boolean
}

export function dockerInspectMounts(metadata: unknown): readonly DockerMountInfo[] {
  const raw = record(metadata)?.mounts
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 64).flatMap((entry) => {
    const value = record(entry)
    const destination = text(value?.destination, 240)
    if (!destination) return []
    const type = text(value?.type, 32)
    return [{ destination, readOnly: value?.readOnly === true, ...(type ? { type } : {}) }]
  })
}

export function dockerNetworks(metadata: unknown): readonly string[] {
  const raw = record(metadata)?.networks
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 32).flatMap((entry) => {
    const parsed = text(entry, 120)
    return parsed ? [parsed] : []
  })
}

export type DockerState = "complete" | "partial" | "unavailable"

export function dockerState(input: { metadata?: unknown; status?: string }): DockerState | undefined {
  if (input.status === "pending" || input.status === "running" || input.status === "error") return undefined
  const metadata = record(input.metadata)
  if (!metadata) return "unavailable"
  const action = dockerAction(metadata)
  if ((action === "status" || action === "discover") && metadata.daemonReachable === false) return "unavailable"
  const observations = dockerObservations(metadata)
  if (metadata.complete === true && observations?.truncated !== true) return "complete"
  if (metadata.complete === false) return "partial"
  if (metadata.truncated === true || metadata.outputTruncated === true) return "partial"
  if (observations?.truncated) return "partial"
  if (text(metadata.projectsUnavailable)) return "partial"
  return metadata.complete === true ? "complete" : "partial"
}

export type DockerGap =
  | { kind: "rowsTruncated"; shown: number; observed: number }
  | { kind: "excluded"; count: number }
  | { kind: "invalid"; count: number }
  | { kind: "truncated" }
  | { kind: "projectsUnavailable"; reason: string }
  | { kind: "outputTruncated" }
  | { kind: "noObservations" }
  | { kind: "logsPartial" }
  | { kind: "portsTruncated" }
  | { kind: "dependenciesTruncated" }

export function dockerGaps(metadata: unknown): readonly DockerGap[] {
  const value = record(metadata)
  if (!value) return [{ kind: "noObservations" }]
  const action = dockerAction(value)
  const observations = dockerObservations(value)
  const gaps: DockerGap[] = []
  if (observations?.truncated) {
    gaps.push({ kind: "rowsTruncated", shown: observations.rows.length, observed: observations.observed })
  } else if (!observations && action && OBSERVATION_ACTIONS.has(action)) {
    gaps.push({ kind: "noObservations" })
  }
  const projectsUnavailable = text(value.projectsUnavailable, 240)
  if (projectsUnavailable) gaps.push({ kind: "projectsUnavailable", reason: projectsUnavailable })
  if (value.outputTruncated === true) gaps.push({ kind: "outputTruncated" })
  if (action !== "logs") {
    const excluded = num(value.excluded) ?? num(value.projectsExcluded)
    const invalid = num(value.invalid)
    if (excluded !== undefined && excluded > 0) gaps.push({ kind: "excluded", count: excluded })
    if (invalid !== undefined && invalid > 0) gaps.push({ kind: "invalid", count: invalid })
    if (value.truncated === true || value.projectsTruncated === true) gaps.push({ kind: "truncated" })
  }
  if (action === "logs") gaps.push({ kind: "logsPartial" })
  const rows = observations?.kind === "containers" ? observations.rows : []
  if (rows.some((row) => row.portsTruncated)) gaps.push({ kind: "portsTruncated" })
  if (rows.some((row) => row.dependenciesTruncated)) gaps.push({ kind: "dependenciesTruncated" })
  return gaps
}

export type DockerCounts = {
  projects?: number
  services?: number
  containers?: number
  findings?: number
  excluded?: number
  invalid?: number
  duplicates?: number
}

export function dockerCounts(metadata: unknown): DockerCounts {
  const value = record(metadata) ?? {}
  const observations = dockerObservations(value)
  const findings = dockerFindings(value)
  const projects = num(value.projects) ?? (observations?.kind === "projects" ? observations.observed : undefined)
  const containers = num(value.containers) ?? (observations?.kind === "containers" ? observations.observed : undefined)
  const services = num(value.services)
  const excluded = num(value.excluded) ?? num(value.projectsExcluded)
  const invalid = num(value.invalid)
  const duplicates = num(value.projectsDuplicates)
  return {
    ...(projects !== undefined ? { projects } : {}),
    ...(services !== undefined ? { services } : {}),
    ...(containers !== undefined ? { containers } : {}),
    ...(findings.length > 0 ? { findings: findings.length } : {}),
    ...(excluded !== undefined ? { excluded } : {}),
    ...(invalid !== undefined ? { invalid } : {}),
    ...(duplicates !== undefined ? { duplicates } : {}),
  }
}

export type DockerIdentity = {
  action?: DockerAction
  project?: string
  service?: string
  container?: string
  id?: string
  context?: string
  transport?: string
}

export function dockerIdentity(metadata: unknown): DockerIdentity {
  const value = record(metadata) ?? {}
  return {
    action: dockerAction(value),
    project: text(value.project, 256),
    service: text(value.service, 256),
    container: text(value.container, 256),
    id: text(value.id, 128),
    context: text(value.context, 128),
    transport: text(value.transport, 32),
  }
}

export function dockerScalar(metadata: unknown, key: string): unknown {
  return record(metadata)?.[key]
}
