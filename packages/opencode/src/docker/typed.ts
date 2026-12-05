export * as DockerTyped from "./typed"

import path from "node:path"
import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"
import { ExchangeError } from "@/exchange/error"
import { dockerAmbientOverrides, dockerChildEnvironment } from "./environment"
import {
  localDockerEndpoint,
  resolveDockerScope,
  verifyComposeOwnership,
  type DockerScope,
} from "./scope"

/**
 * Authoritative typed Docker/Compose adapter.
 *
 * Owns argv construction, verified local-endpoint pinning, scoped project and
 * container resolution, full-ID immutable identity, bounded parsing, redaction
 * and factual diagnostics. Never shells out through a string, never accepts a
 * model-authored executable/environment/context destination, and never renders
 * raw Compose config, inspect payloads or unredacted logs. Lifecycle/build/
 * apply/verify and `compose config` execution are intentionally deferred.
 */

export const Parameters = Schema.Struct({
  action: Schema.Literals([
    "status",
    "discover",
    "overview",
    "containers",
    "inspect",
    "logs",
    "topology",
    "diagnose",
    "plan",
  ]).annotate({
    description:
      "Read-only Docker inspection and lifecycle planning. plan: preview start/stop/restart of one existing scoped container by full ID. No lifecycle execution, build, exec, prune or arbitrary argv.",
  }),
  workdir: Schema.optional(Schema.String).annotate({
    description: "Subdirectory inside the authorized root used to scope Compose projects (default: root).",
  }),
  project: Schema.optional(Schema.String).annotate({
    description: "Exact Compose project name. Required when the root contains more than one project.",
  }),
  service: Schema.optional(Schema.String).annotate({
    description: "Optional Compose service filter for containers/overview/topology/diagnose.",
  }),
  container: Schema.optional(Schema.String).annotate({
    description: "Container name or immutable full ID for inspect/logs. plan requires a full 64-hex container ID and explicit project.",
  }),
  operation: Schema.optional(Schema.Literals(["start", "stop", "restart"])).annotate({
    description: "plan only: proposed lifecycle operation on one existing container. Never executes the operation.",
  }),
  tail: Schema.optional(Schema.Int).annotate({ description: "logs: trailing line count (default 100, max 500)." }),
  since: Schema.optional(Schema.String).annotate({
    description: "logs: Docker --since value (for example 10m or a timestamp).",
  }),
  context: Schema.optional(Schema.String).annotate({
    description: "Optional explicit local Docker context name. Remote/SSH/TCP contexts and inherited overrides are rejected.",
  }),
  timeoutMs: Schema.optional(Schema.Int).annotate({
    description: "Per-command timeout in milliseconds (default 15000, max 120000).",
  }),
})

export type Input = Schema.Schema.Type<typeof Parameters>

export interface RunInput {
  readonly argv: readonly [string, ...string[]]
  readonly cwd: string
  /** Host-owned approved root; never a model-supplied process destination. */
  readonly scopeRoot?: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly combineOutput?: boolean
  readonly maxOutputBytes?: number
}

export interface RunResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly truncated?: boolean
}

export interface Hooks<E> {
  /** Already-authorized native directory or external approved root. */
  readonly rootPath: string
  readonly run: (input: RunInput) => Effect.Effect<RunResult, ExchangeError.Error | E>
  /** Revalidate the surface grant before reading the daemon and before egress. */
  readonly revalidate: (phase: "read" | "egress") => Effect.Effect<void, ExchangeError.Error | E>
  /** External surfaces virtualize the approved root; native may use a marker. */
  readonly virtualize?: (absolute: string) => string
}

export interface Result {
  readonly title: string
  readonly output: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly mutation: { readonly attempted: false; readonly committed: false }
}

const MAX_OUTPUT_BYTES = 256 * 1024
const LOG_BYTES = 64 * 1024
const DEFAULT_TAIL = 100
const MAX_TAIL = 500
const MAX_CONTAINERS = 200
const MAX_INSPECT_CHUNK = 32
const MAX_COMMANDS = 80
const MAX_TOTAL_MS = 120_000
const MAX_PROJECTS = 64
const MAX_PROJECT_FILES = 16
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 120_000
const MAX_FIELD_CHARS = 200
const MAX_OBSERVATION_BYTES = 24 * 1024
const MAX_RESULT_BYTES = 64 * 1024
const FULL_ID = /^[0-9a-f]{64}$/i

const invalid = (detail: string) => new ExchangeError.InvalidArgument({ detail })

function safe(value: unknown, max = MAX_FIELD_CHARS): string {
  if (value === undefined || value === null) return ""
  return String(value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .slice(0, max)
}

function stripName(value: unknown): string {
  return safe(value).replace(/^\//, "")
}

function bool(value: unknown): boolean {
  return value === true
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function firstRecord(value: unknown): Record<string, unknown> | undefined {
  const parsed = typeof value === "string" ? tryJson(value) : value
  const direct = record(parsed)
  if (direct) return direct
  return record(array(parsed)[0])
}

function parseLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parsed = record(tryJson(trimmed))
    if (parsed) out.push(parsed)
  }
  return out
}

/** `docker inspect --format` with multiple IDs emits one JSON object per line. */
function parseInspectOutput(text: string): Record<string, unknown>[] {
  const value = tryJson(text)
  if (Array.isArray(value)) return value.map(record).filter((item): item is Record<string, unknown> => !!item)
  return parseLines(text)
}

/** Docker label maps from inspect are JSON objects; ps labels stay unused. */
function parseLabels(value: unknown): Record<string, string> {
  const obj = record(value)
  if (!obj) return {}
  // Identity/path witnesses must never be sanitized or truncated into a
  // different valid witness. Retain only the five required Compose labels.
  return Object.fromEntries([
    "com.docker.compose.project",
    "com.docker.compose.service",
    "com.docker.compose.project.working_dir",
    "com.docker.compose.project.config_files",
    "com.docker.compose.depends_on",
  ].flatMap((key) => {
    const raw = obj[key]
    return typeof raw === "string" && raw.length <= 32768 && !/[\u0000-\u001f\u007f]/.test(raw)
      ? [[key, raw] as const]
      : []
  }))
}

function label(labels: Record<string, string>, name: string): string | undefined {
  const value = labels[name]
  return value === undefined || value === "" ? undefined : value
}

const SECRET_ASSIGNMENT =
  /(\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization|private[_-]?key|client[_-]?secret)\b\s*[=:]\s*)(["']?)([^\s"',;]+)\2/gi
const SECRET_AUTH = /\b(authorization\s*[:=]\s*)(?:(?:basic|bearer|digest|token)\s+)?[A-Za-z0-9._~+/=-]{6,}/gi
const SECRET_BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const SECRET_URL = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi

/** Best-effort redaction for log/diagnostic text; never a completeness claim. */
export function redactDockerText(text: string): string {
  return text
    .replace(SECRET_AUTH, "$1[REDACTED]")
    .replace(SECRET_BEARER, "$1[REDACTED]")
    .replace(SECRET_URL, "$1[REDACTED]@")
    .replace(SECRET_ASSIGNMENT, "$1$2[REDACTED]$2")
}

function render(text: string, scope: DockerScope, rootPath: string, virtualize?: (absolute: string) => string): string {
  const redacted = redactDockerText(text)
  const variants = new Set([
    scope.root,
    scope.directory,
    rootPath,
    scope.root.replaceAll("\\", "/"),
    scope.root.replaceAll("/", "\\"),
    rootPath.replaceAll("\\", "/"),
    rootPath.replaceAll("/", "\\"),
  ])
  const replacement = virtualize ? virtualize(scope.root) : "<root>"
  let out = redacted
  for (const variant of variants) if (variant) out = out.split(variant).join(replacement)
  return out
}

function budgeted<E>(hooks: Hooks<E>, totalMs: number): Hooks<E> {
  const deadline = Date.now() + totalMs
  let commands = 0
  return {
    ...hooks,
    run: (input) =>
      Effect.gen(function* () {
        commands++
        if (commands > MAX_COMMANDS) {
          return yield* new ExchangeError.Conflict({
            detail: "docker_command_budget_exhausted: the inspection required too many daemon commands",
          })
        }
        yield* hooks.revalidate("read")
        if (Date.now() >= deadline) {
          return yield* new ExchangeError.Conflict({
            detail: "docker_budget_exhausted: the overall inspection deadline was exceeded before the next daemon command",
          })
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          return yield* new ExchangeError.Conflict({
            detail: "docker_budget_exhausted: no bounded execution window remains for the next daemon command",
          })
        }
        return yield* hooks.run({
          ...input,
          scopeRoot: hooks.rootPath,
          timeoutMs: Math.max(1, Math.min(input.timeoutMs, remaining)),
        })
      }),
  }
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}

function sameFiles(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const set = new Set(right)
  return left.every((file) => [...set].some((candidate) => samePath(candidate, file)))
}

export interface Project {
  readonly name: string
  readonly directory: string
  readonly files: readonly string[]
  readonly status?: string
}

export interface Inspected {
  readonly id: string
  readonly name: string
  readonly service?: string
  readonly image?: string
  readonly state: string
  readonly running: boolean
  readonly exitCode?: number
  readonly health?: string
  readonly restartCount?: number
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly ports: ReadonlyArray<{ readonly container: string; readonly host?: string; readonly published?: string }>
  readonly mounts: ReadonlyArray<{ readonly type: string; readonly destination: string; readonly readOnly: boolean }>
  readonly networks: readonly string[]
  readonly dependsOn: readonly string[]
  readonly labels: Readonly<Record<string, string>>
}

export interface Scan {
  readonly containers: readonly Inspected[]
  readonly observed: number
  readonly excluded: number
  readonly invalid: number
  readonly truncated: boolean
}

export interface ContextInfo {
  readonly name: string
  readonly endpoint: string
  readonly transport: "unix" | "npipe"
}

/** A small versioned projection for Code and timeline consumers. Never
 * serialize Inspected or Project wholesale: those retain host-only evidence. */
function observationRows(kind: "projects" | "containers", rows: readonly Record<string, unknown>[]) {
  const retained: Record<string, unknown>[] = []
  let bytes = 2
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row), "utf8") + 1
    if (bytes + size > MAX_OBSERVATION_BYTES) break
    retained.push(row)
    bytes += size
  }
  return { version: 1, kind, rows: retained, observed: rows.length, truncated: retained.length !== rows.length } as const
}

function containerObservations(containers: readonly Inspected[]) {
  return observationRows("containers", containers.map((item) => ({
    id: item.id, name: safe(item.name, 96), service: item.service ? safe(item.service, 64) : null,
    state: safe(item.state, 64), running: item.running, health: item.health ?? null,
    exitCode: item.exitCode ?? null, restartCount: item.restartCount ?? null,
    portCount: item.ports.length,
    ports: item.ports.slice(0, 4).map((port) => ({
      container: port.container, ...(port.published ? { published: port.published } : {}),
      ...(port.host ? { host: port.host } : {}),
    })),
    portsTruncated: item.ports.length > 4,
    dependencies: item.dependsOn.slice(0, 8).map((name) => safe(name, 64)),
    dependenciesTruncated: item.dependsOn.length > 8,
  })))
}

/** Stable structured leaf result: same domain fields on every Code route.
 * Adapter-owned root and authority receipts are not part of the domain value. */
export function codeValue(result: { readonly metadata: Readonly<Record<string, unknown>>; readonly output: string }) {
  const { rootID: _rootID, authority: _authority, mutation: _mutation, ...facts } = result.metadata
  return { ...facts, output: result.output }
}

/** Bound the whole textual result, not only subprocess output. The observation
 * metadata remains independently bounded and carries its own row coverage. */
function boundResult(result: Result): Result {
  const buffer = Buffer.from(result.output, "utf8")
  if (buffer.length <= MAX_RESULT_BYTES) return result
  const notice = "\nnote result text truncated at byte budget; use structured observations or narrow scope"
  const retained = buffer.subarray(0, MAX_RESULT_BYTES - Buffer.byteLength(notice)).toString("utf8").replace(/\uFFFD$/, "")
  return { ...result, output: retained + notice, metadata: { ...result.metadata, outputTruncated: true, complete: false } }
}

const runArgv = (context: ContextInfo, args: readonly string[]): readonly [string, ...string[]] =>
  ["docker", "--host", context.endpoint, ...args] as unknown as readonly [string, ...string[]]

const contextArgv = (args: readonly string[]): readonly [string, ...string[]] =>
  ["docker", ...args] as unknown as readonly [string, ...string[]]

const executeContext = Effect.fn("DockerTyped.context")(function* <E>(
  hooks: Hooks<E>,
  requested: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return yield* new ExchangeError.Cancelled({ detail: "Docker operation was cancelled" })

  const ambient = dockerAmbientOverrides()
  const forbidden = ambient.filter(
    (name) =>
      name === "DOCKER_HOST" ||
      name === "DOCKER_CONTEXT" ||
      name === "CONTAINER_HOST" ||
      name === "CONTAINER_CONNECTION",
  )
  if (forbidden.length > 0) {
    return yield* invalid(
      `docker_context_override_forbidden: ambient ${forbidden.join(", ")} must be unset; the tool pins one explicit local endpoint and never inherits a daemon destination`,
    )
  }

  const cwd = hooks.rootPath
  const show = yield* hooks.run({ argv: contextArgv(["context", "show"]), cwd, timeoutMs, signal })
  if (show.exitCode !== 0) {
    return yield* new ExchangeError.DependencyUnavailable({
      detail: "docker_cli_unavailable: `docker context show` failed; is the Docker CLI installed?",
    })
  }
  if (show.truncated === true) {
    return yield* invalid("docker_context_output_truncated: `docker context show` output was truncated; context identity is not trustworthy")
  }
  const observed = show.stdout.replace(/[\r\n]+$/, "")
  if (!observed || /[\r\n]/.test(observed)) {
    return yield* invalid("docker_context_missing: Docker did not report exactly one context name")
  }
  const name = requested ?? observed
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) {
    return yield* invalid("docker_context_invalid: context name must be 1-128 safe identifier characters")
  }

  const inspected = yield* hooks.run({
    argv: contextArgv(["context", "inspect", name, "--format", "{{json .}}"]),
    cwd,
    timeoutMs,
    signal,
  })
  if (inspected.exitCode !== 0) {
    return yield* invalid(`docker_context_not_found: cannot inspect Docker context ${name}`)
  }
  if (inspected.truncated === true) {
    return yield* invalid("docker_context_output_truncated: `docker context inspect` output was truncated; endpoint identity is not trustworthy")
  }
  const parsed = firstRecord(inspected.stdout)
  if (!parsed || typeof parsed.Name !== "string" || parsed.Name !== name) {
    return yield* invalid("docker_context_identity_mismatch: the inspected context name did not exactly match the selected context")
  }
  const endpoints = record(parsed?.Endpoints)
  const docker = record(endpoints?.docker)
  const host = docker?.Host ?? docker?.host
  const transport = localDockerEndpoint(host)
  if (!transport || typeof host !== "string") {
    return yield* invalid(
      `docker_remote_endpoint_forbidden: context ${name} is not a trusted local unix/npipe daemon; remote SSH/TCP contexts are unsupported`,
    )
  }
  // Preserve the verified endpoint verbatim: it is the pinned destination, not
  // display text. Truncating it could silently redirect or misidentify a daemon.
  return { name, endpoint: host, transport } satisfies ContextInfo
})

const listProjects = Effect.fn("DockerTyped.projects")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return yield* new ExchangeError.Cancelled({ detail: "Docker operation was cancelled" })
  const result = yield* hooks.run({
    argv: runArgv(context, ["compose", "ls", "--all", "--format", "json"]),
    cwd: scope.directory,
    timeoutMs,
    signal,
  })
  if (result.exitCode !== 0) {
    return yield* new ExchangeError.DependencyUnavailable({
      detail: "docker_compose_unavailable: `docker compose ls` failed; Docker Compose v2 is required for scoped project discovery",
    })
  }
  const parsed = tryJson(result.stdout)
  if (!Array.isArray(parsed)) {
    return yield* new ExchangeError.DependencyUnavailable({
      detail: "docker_compose_output_invalid: Compose project discovery did not return a JSON array",
    })
  }
  const projects: Project[] = []
  const names = new Set<string>()
  let excluded = 0
  let duplicates = 0
  for (const row of parsed.slice(0, MAX_PROJECTS)) {
    const item = record(row)
    const rawName = item?.Name ?? item?.name
    if (
      typeof rawName !== "string" ||
      rawName.length === 0 ||
      rawName.length > 256 ||
      /[\u0000-\u001f\u007f]/.test(rawName)
    ) {
      excluded++
      continue
    }
    const name = rawName
    if (names.has(name)) {
      duplicates++
      continue
    }
    names.add(name)
    const rawFiles = item?.ConfigFiles ?? item?.configFiles
    const rawList =
      typeof rawFiles === "string" ? rawFiles.split(",") : Array.isArray(rawFiles) ? rawFiles : undefined
    if (!rawList || rawList.length === 0 || rawList.length > MAX_PROJECT_FILES) {
      excluded++
      continue
    }
    // Do not drop empty or malformed elements: they are evidence that the
    // project's file set is not trustworthy, so exclude the project.
    const files = rawList.map((value) => (typeof value === "string" ? value : ""))
    if (files.some((file) => !file || !path.isAbsolute(file))) {
      excluded++
      continue
    }
    const firstFile = files[0]!
    const ownership = yield* Effect.promise(() =>
      verifyComposeOwnership(scope, { workingDir: path.dirname(firstFile), configFiles: files }),
    )
    if (!ownership) {
      excluded++
      continue
    }
    projects.push({
      name,
      directory: ownership.directory,
      files: ownership.files,
      status: typeof (item?.Status ?? item?.status) === "string" ? safe(item?.Status ?? item?.status, 120) : undefined,
    })
  }
  return {
    projects,
    total: parsed.length,
    excluded,
    duplicates,
    truncated: parsed.length > MAX_PROJECTS || result.truncated === true,
  }
})

function selectProject(projects: readonly Project[], requested: string | undefined): Project | undefined {
  if (requested) return projects.find((project) => project.name === requested)
  if (projects.length !== 1) return undefined
  return projects[0]
}

const resolveScopedProject = Effect.fn("DockerTyped.project")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  input: Input,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const discovered = yield* listProjects(hooks, scope, context, timeoutMs, signal)
  if (discovered.truncated) {
    return yield* invalid(
      "docker_project_inventory_truncated: Compose project discovery was truncated; refusing to choose a project from incomplete evidence",
    )
  }
  if (discovered.duplicates > 0) {
    return yield* invalid(
      "docker_project_duplicate: Compose project discovery returned duplicate project names; refusing to choose one silently",
    )
  }
  const selected = selectProject(discovered.projects, input.project)
  if (selected) return { project: selected, coverage: discovered }
  if (input.project) {
    return yield* new ExchangeError.NotFound({
      detail: `docker_project_not_found: no Compose project named ${safe(input.project)} has config files inside the authorized root`,
    })
  }
  if (discovered.projects.length === 0) {
    return yield* new ExchangeError.NotFound({
      detail: "docker_project_not_found: no Compose project config files were found inside the authorized root",
    })
  }
  return yield* invalid(
    `docker_project_ambiguous: ${discovered.projects.length} scoped Compose projects exist; pass project explicitly (${discovered.projects
      .slice(0, 8)
      .map((project) => safe(project.name, 64))
      .join(", ")})`,
  )
})

const toInspected = Effect.fn("DockerTyped.toInspected")(function* (
  scope: DockerScope,
  project: Project,
  raw: Record<string, unknown>,
  expectedId: string,
  expectedService?: string,
) {
  const id = safe(raw.Id, 128)
  if (!FULL_ID.test(id) || id.toLowerCase() !== expectedId.toLowerCase()) {
    return { ok: false as const, reason: "invalid" as const }
  }
  const config = record(raw.Config)
  const labels = parseLabels(config?.Labels)
  if (label(labels, "com.docker.compose.project") !== project.name) {
    return { ok: false as const, reason: "excluded" as const }
  }
  if (expectedService !== undefined && label(labels, "com.docker.compose.service") !== expectedService) {
    return { ok: false as const, reason: "excluded" as const }
  }
  const ownership = yield* Effect.promise(() =>
    verifyComposeOwnership(scope, {
      workingDir: label(labels, "com.docker.compose.project.working_dir"),
      configFiles: label(labels, "com.docker.compose.project.config_files"),
    }),
  )
  if (
    !ownership ||
    !samePath(ownership.directory, project.directory) ||
    !sameFiles(ownership.files, project.files)
  ) {
    return { ok: false as const, reason: "excluded" as const }
  }
  const state = record(raw.State)
  if (!state || typeof state.Status !== "string" || !state.Status || typeof state.Running !== "boolean") {
    return { ok: false as const, reason: "invalid" as const }
  }
  const health = record(state?.Health)
  const networkSettings = record(raw.NetworkSettings)
  const portMap = record(networkSettings?.Ports)
  const ports: Array<{ container: string; host?: string; published?: string }> = []
  for (const [containerPort, bindings] of Object.entries(portMap ?? {})) {
    const entries = array(bindings)
    if (entries.length === 0) {
      ports.push({ container: safe(containerPort, 64) })
      continue
    }
    for (const entry of entries.slice(0, 8)) {
      const binding = record(entry)
      ports.push({
        container: safe(containerPort, 64),
        ...(binding?.HostIp ? { host: safe(binding.HostIp, 80) } : {}),
        ...(binding?.HostPort ? { published: safe(binding.HostPort, 16) } : {}),
      })
    }
  }
  const mounts: Array<{ type: string; destination: string; readOnly: boolean }> = []
  for (const item of array(raw.Mounts).slice(0, 32)) {
    const mount = record(item)
    if (!mount) continue
    mounts.push({
      type: safe(mount.Type, 32),
      destination: safe(mount.Destination, 240),
      readOnly: bool(mount.RW) === false,
    })
  }
  const dependsRaw = label(labels, "com.docker.compose.depends_on") ?? ""
  const dependsOn = [
    ...new Set(
      dependsRaw
        .split(",")
        .map((part) => part.split(":")[0]?.trim())
        .filter((value): value is string => !!value)
        .slice(0, 32),
    ),
  ]
  return {
    ok: true as const,
    value: {
      id,
      name: stripName(raw.Name),
      service: label(labels, "com.docker.compose.service"),
      image: safe(config?.Image, 200),
      state: safe(state?.Status ?? "unknown", 64),
      running: bool(state?.Running),
      ...(typeof state?.ExitCode === "number" ? { exitCode: state.ExitCode } : {}),
      ...(health?.Status ? { health: safe(health.Status, 32) } : {}),
      ...(typeof raw.RestartCount === "number" ? { restartCount: raw.RestartCount } : {}),
      ...(typeof state?.StartedAt === "string" ? { startedAt: safe(state.StartedAt, 64) } : {}),
      ...(typeof state?.FinishedAt === "string" ? { finishedAt: safe(state.FinishedAt, 64) } : {}),
      ports,
      mounts,
      networks: Object.keys(record(networkSettings?.Networks) ?? {})
        .slice(0, 32)
        .map((name) => safe(name, 120)),
      dependsOn,
      labels,
    } satisfies Inspected,
  }
})

const scanProject = Effect.fn("DockerTyped.scanProject")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  project: Project,
  timeoutMs: number,
  signal?: AbortSignal,
  service?: string,
) {
  if (signal?.aborted) return yield* new ExchangeError.Cancelled({ detail: "Docker operation was cancelled" })
  const listed = yield* hooks.run({
    argv: runArgv(context, [
      "ps",
      "-a",
      "--no-trunc",
      "--filter",
      `label=com.docker.compose.project=${project.name}`,
      ...(service !== undefined ? ["--filter", `label=com.docker.compose.service=${service}`] : []),
      "--format",
      "{{.ID}}",
    ]),
    cwd: scope.directory,
    timeoutMs,
    signal,
  })
  if (listed.exitCode !== 0) {
    return yield* new ExchangeError.DependencyUnavailable({
      detail: "docker_daemon_unavailable: `docker ps` failed for the scoped Compose project",
    })
  }
  if (listed.truncated === true) {
    return yield* invalid("docker_inventory_truncated: `docker ps` output was truncated; container identity evidence is incomplete")
  }
  const rawIds = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const seen = new Set<string>()
  for (const id of rawIds) {
    if (!FULL_ID.test(id)) {
      return yield* invalid("docker_id_invalid: Docker returned a shortened or non-hex container ID; refusing partial identity evidence")
    }
    const key = id.toLowerCase()
    if (seen.has(key)) {
      return yield* invalid("docker_id_duplicate: Docker returned duplicate container identity evidence")
    }
    seen.add(key)
  }
  const ids = [...seen]
  const limited = ids.slice(0, MAX_CONTAINERS)
  const truncated = ids.length > MAX_CONTAINERS
  const containers: Inspected[] = []
  let excluded = 0
  let invalidCount = 0
  for (let index = 0; index < limited.length; index += MAX_INSPECT_CHUNK) {
    const chunk = limited.slice(index, index + MAX_INSPECT_CHUNK)
    const inspected = yield* hooks.run({
      argv: runArgv(context, ["inspect", "--type", "container", "--format", "{{json .}}", ...chunk]),
      cwd: scope.directory,
      timeoutMs,
      signal,
    })
    if (inspected.exitCode !== 0) {
      invalidCount += chunk.length
      continue
    }
    if (inspected.truncated === true) {
      return yield* invalid("docker_inspect_truncated: container inspect output was truncated; ownership evidence is incomplete")
    }
    const records = parseInspectOutput(inspected.stdout)
    if (records.length > chunk.length) {
      return yield* invalid("docker_inspect_identity_invalid: container inspect returned more objects than requested IDs")
    }
    const seenRecords = new Set<string>()
    const byId = new Map<string, Record<string, unknown>>()
    for (const item of records) {
      const recordId = safe(item.Id, 128)
      if (!FULL_ID.test(recordId)) {
        return yield* invalid("docker_inspect_identity_invalid: container inspect returned a non-immutable ID")
      }
      const key = recordId.toLowerCase()
      if (seenRecords.has(key)) {
        return yield* invalid("docker_inspect_identity_duplicate: container inspect returned duplicate identity evidence")
      }
      seenRecords.add(key)
      byId.set(key, item)
    }
    for (const id of chunk) {
      const raw = byId.get(id.toLowerCase())
      if (!raw) {
        invalidCount++
        continue
      }
      const built = yield* toInspected(scope, project, raw, id, service)
      if (!built.ok) {
        if (built.reason === "invalid") invalidCount++
        else excluded++
        continue
      }
      containers.push(built.value)
    }
  }
  return { containers, observed: ids.length, excluded, invalid: invalidCount, truncated }
})

function resolveContainer(containers: readonly Inspected[], target: string): Inspected | undefined | "ambiguous" {
  const wanted = target.replace(/^\//, "")
  const exact = containers.filter((container) => container.id.toLowerCase() === wanted.toLowerCase() || container.name === wanted)
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return "ambiguous"
  if (wanted.length < 4) return undefined
  const prefixed = containers.filter((container) => container.id.toLowerCase().startsWith(wanted.toLowerCase()))
  if (prefixed.length === 1) return prefixed[0]
  if (prefixed.length > 1) return "ambiguous"
  return undefined
}

function contextLine(context: ContextInfo): string {
  return `context=${safe(context.name)} transport=${context.transport}`
}

function portsText(container: Inspected): string {
  return container.ports
    .map((port) => `${port.container}${port.published ? `->${port.published}` : ""}${port.host ? `@${port.host}` : ""}`)
    .join(",")
}

function coverageComplete(scan: Scan): boolean {
  return !scan.truncated && scan.excluded === 0 && scan.invalid === 0
}

/**
 * An incomplete/ambiguous inventory cannot prove that a name or ID prefix
 * identifies one owned container. A full immutable ID that already matched an
 * ownership-verified record remains safe; everything else fails closed.
 */
function incompleteTargetReason(scan: Scan, raw: string, target: Inspected): string | undefined {
  if (FULL_ID.test(raw) && target.id.toLowerCase() === raw.toLowerCase()) return undefined
  if (scan.truncated || scan.invalid > 0 || scan.excluded > 0) {
    return "docker_container_inventory_incomplete: scoped container evidence is incomplete or ambiguous; pass the immutable full container ID or narrow the service scope"
  }
  return undefined
}

const statusResult = Effect.fn("DockerTyped.status")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  detail: boolean,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const version = yield* hooks.run({
    argv: runArgv(context, ["version", "--format", "{{json .}}"]),
    cwd: scope.directory,
    timeoutMs,
    signal,
  })
  const versionJson = version.truncated ? undefined : firstRecord(version.stdout)
  const versionString = (value: unknown) =>
    typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,119}$/.test(value) ? value : null
  const server = versionString(record(versionJson?.Server)?.Version)
  const client = versionString(record(versionJson?.Client)?.Version)
  const reachable = version.exitCode === 0 && server !== null

  const composeVersion = yield* hooks.run({
    argv: runArgv(context, ["compose", "version", "--format", "json"]),
    cwd: scope.directory,
    timeoutMs,
    signal,
  }).pipe(
    Effect.catchIf(
      (error): error is ExchangeError.DependencyUnavailable => error instanceof ExchangeError.DependencyUnavailable,
      () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "", truncated: false } satisfies RunResult),
    ),
  )
  const composeJson = composeVersion.truncated ? undefined : firstRecord(composeVersion.stdout)
  const compose = composeVersion.exitCode === 0 && !composeVersion.truncated
    ? versionString(composeJson?.version ?? composeJson?.Version ?? composeVersion.stdout.trim())
    : null

  let projectsError: string | undefined
  const projects = yield* listProjects(hooks, scope, context, timeoutMs, signal).pipe(
    Effect.catchIf(
      (error): error is ExchangeError.DependencyUnavailable => error instanceof ExchangeError.DependencyUnavailable,
      (error) =>
        Effect.sync(() => {
          projectsError = error.detail
          return { projects: [] as Project[], total: 0, excluded: 0, duplicates: 0, truncated: false }
        }),
    ),
  )

  const lines = [
    `docker-status root=${hooks.virtualize ? hooks.virtualize(scope.root) : "<root>"}`,
    contextLine(context),
    `daemon=${reachable ? "reachable" : "unreachable"}${reachable ? "" : " reason=version observation unavailable or incomplete"}`,
    `client=${client ?? "unknown"} server=${server ?? "unknown"} compose=${compose ?? "unknown"}`,
    projectsError
      ? `projects=unavailable reason=${safe(projectsError, 240)}`
      : `projects=${projects.projects.length}${projects.excluded > 0 ? ` excluded=${projects.excluded}` : ""}${projects.duplicates > 0 ? ` duplicates=${projects.duplicates}` : ""}${projects.truncated ? " truncated=true" : ""}`,
    "coverage daemonWide=false composeConfig=deferred lifecycle=deferred",
  ]
  if (detail) {
    for (const project of projects.projects.slice(0, MAX_PROJECTS)) {
      const files = project.files
        .map((file) => (hooks.virtualize ? hooks.virtualize(file) : path.basename(file)))
        .join(", ")
      lines.push(
        `project name=${safe(project.name, 96)} dir=${hooks.virtualize ? hooks.virtualize(project.directory) : "."} files=${safe(files, 400)}${project.status ? ` status=${safe(project.status, 80)}` : ""}`,
      )
    }
    if (projects.projects.length === 0 && !projectsError) lines.push("note no scoped Compose project was discovered")
  }
  return {
    title: detail ? "docker discover" : "docker status",
    output: lines.join("\n"),
    metadata: {
      action: detail ? "discover" : "status",
      context: context.name,
      transport: context.transport,
      daemonReachable: reachable,
      client,
      server,
      compose,
      projects: projects.projects.length,
      projectsExcluded: projects.excluded,
      projectsTruncated: projects.truncated,
      projectsDuplicates: projects.duplicates,
      projectsUnavailable: projectsError ?? null,
      complete: reachable && compose !== null && !projectsError && !projects.truncated && projects.excluded === 0 && projects.duplicates === 0,
      ...(detail ? { observations: observationRows("projects", projects.projects.map((project) => ({
        name: safe(project.name, 96),
        status: project.status ?? null,
        configFiles: project.files.length,
      }))) } : {}),
      coverage: { daemonWide: false, composeConfig: "deferred", lifecycle: "deferred" },
    },
    mutation: { attempted: false, committed: false },
  } satisfies Result
})

function containerLine(container: Inspected): string {
  return [
    `container=${safe(container.name, 96)}`,
    `id=${safe(container.id)}`,
    container.service ? `service=${safe(container.service, 64)}` : "",
    `state=${safe(container.state)}`,
    container.health ? `health=${safe(container.health)}` : "",
    container.ports.length ? `ports=${safe(portsText(container), 240)}` : "",
  ]
    .filter(Boolean)
    .join(" ")
}

const overviewResult = Effect.fn("DockerTyped.overview")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  input: Input,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const resolved = yield* resolveScopedProject(hooks, scope, context, input, timeoutMs, signal)
  const scan = yield* scanProject(hooks, scope, context, resolved.project, timeoutMs, signal, input.service)
  const filtered = input.service
    ? scan.containers.filter((container) => container.service === input.service)
    : scan.containers
  const byService = new Map<string, Inspected[]>()
  for (const container of filtered) {
    const key = container.service ?? "(unscoped)"
    byService.set(key, [...(byService.get(key) ?? []), container])
  }
  const lines = [
    `docker-overview project=${safe(resolved.project.name, 96)} dir=${hooks.virtualize ? hooks.virtualize(resolved.project.directory) : "."}`,
    contextLine(context),
    `services=${byService.size} containers=${filtered.length} observed=${scan.observed} excluded=${scan.excluded} invalid=${scan.invalid}`,
  ]
  for (const [service, items] of [...byService.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(0, 64)) {
    const states = items.map((item) => `${item.state}${item.health ? `/${item.health}` : ""}`).join(",")
    const ports = items.map(portsText).filter(Boolean).join(" ")
    lines.push(
      `service name=${safe(service, 64)} containers=${items.length} state=${safe(states, 160)}${ports ? ` ports=${safe(ports, 240)}` : ""}`,
    )
  }
  if (filtered.length === 0) lines.push("note no owned containers matched the selected scope")
  lines.push("coverage daemonWide=false composeConfig=deferred lifecycle=deferred")
  return {
    title: `docker overview ${resolved.project.name}`,
    output: lines.join("\n"),
    metadata: {
      action: "overview",
      project: resolved.project.name,
      service: input.service ?? null,
      observations: containerObservations(filtered),
      services: byService.size,
      containers: filtered.length,
      observed: scan.observed,
      excluded: scan.excluded,
      invalid: scan.invalid,
      truncated: scan.truncated,
      complete: coverageComplete(scan),
      coverage: { daemonWide: false, composeConfig: "deferred", lifecycle: "deferred" },
    },
    mutation: { attempted: false, committed: false },
  } satisfies Result
})

const containersResult = Effect.fn("DockerTyped.containersResult")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  input: Input,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const resolved = yield* resolveScopedProject(hooks, scope, context, input, timeoutMs, signal)
  const scan = yield* scanProject(hooks, scope, context, resolved.project, timeoutMs, signal, input.service)
  const filtered = input.service
    ? scan.containers.filter((container) => container.service === input.service)
    : scan.containers
  return {
    title: `docker containers ${resolved.project.name}`,
    output: [
      `docker-containers project=${safe(resolved.project.name, 96)} count=${filtered.length} observed=${scan.observed} excluded=${scan.excluded} invalid=${scan.invalid}`,
      ...filtered.map(containerLine),
      "coverage daemonWide=false composeConfig=deferred lifecycle=deferred",
    ].join("\n"),
    metadata: {
      action: "containers",
      project: resolved.project.name,
      service: input.service ?? null,
      observations: containerObservations(filtered),
      containers: filtered.length,
      observed: scan.observed,
      excluded: scan.excluded,
      invalid: scan.invalid,
      truncated: scan.truncated,
      complete: coverageComplete(scan),
    },
    mutation: { attempted: false, committed: false },
  } satisfies Result
})

const inspectResult = Effect.fn("DockerTyped.inspectResult")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  input: Input,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  if (!input.container) return yield* invalid("docker_container_required: inspect requires container")
  const resolved = yield* resolveScopedProject(hooks, scope, context, input, timeoutMs, signal)
  const scan = yield* scanProject(hooks, scope, context, resolved.project, timeoutMs, signal, input.service)
  const inspected = resolveContainer(scan.containers, input.container)
  if (inspected === "ambiguous") {
    return yield* invalid(
      `docker_container_ambiguous: ${safe(input.container)} matches multiple containers in project ${safe(resolved.project.name)}; pass the immutable full ID`,
    )
  }
  if (!inspected) {
    return yield* new ExchangeError.NotFound({
      detail: `docker_container_not_found: ${safe(input.container)} is not an owned container of project ${safe(resolved.project.name)}`,
    })
  }
  const incomplete = incompleteTargetReason(scan, input.container, inspected)
  if (incomplete) return yield* invalid(incomplete)
  const virtual = (value: string) => (hooks.virtualize ? hooks.virtualize(value) : value)
  const lines = [
    `docker-inspect container=${safe(inspected.name, 96)} id=${safe(inspected.id)} project=${safe(resolved.project.name, 96)}`,
    `service=${safe(inspected.service ?? "unknown", 64)} image=${safe(inspected.image ?? "unknown")}`,
    `state=${safe(inspected.state)} running=${inspected.running}${inspected.exitCode !== undefined ? ` exitCode=${inspected.exitCode}` : ""}${inspected.health ? ` health=${safe(inspected.health)}` : ""}${inspected.restartCount !== undefined ? ` restarts=${inspected.restartCount}` : ""}`,
    `compose dir=${virtual(resolved.project.directory)} files=${safe(resolved.project.files.map(virtual).join(", "), 400)}`,
    ...(inspected.networks.length ? [`networks=${safe(inspected.networks.join(", "))}`] : []),
    ...inspected.ports.map(
      (port) =>
        `port container=${safe(port.container)}${port.published ? ` published=${safe(port.published)}` : ""}${port.host ? ` host=${safe(port.host)}` : ""}`,
    ),
    ...inspected.mounts.map(
      (mount) => `mount type=${safe(mount.type)} destination=${safe(mount.destination)} readOnly=${mount.readOnly}`,
    ),
    "coverage env=not-exposed labels=selected composeConfig=deferred lifecycle=deferred",
  ]
  return {
    title: `docker inspect ${inspected.name}`,
    output: lines.join("\n"),
    metadata: {
      action: "inspect",
      project: resolved.project.name,
      observations: containerObservations([inspected]),
      service: inspected.service ?? null,
      container: inspected.name,
      id: inspected.id,
      state: inspected.state,
      running: inspected.running,
      exitCode: inspected.exitCode ?? null,
      health: inspected.health ?? null,
      restartCount: inspected.restartCount ?? null,
      ports: inspected.ports,
      mounts: inspected.mounts,
      networks: inspected.networks,
      complete: !scan.truncated && scan.invalid === 0,
    },
    mutation: { attempted: false, committed: false },
  } satisfies Result
})

const logsResult = Effect.fn("DockerTyped.logsResult")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  input: Input,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  if (!input.container) return yield* invalid("docker_container_required: logs requires container")
  const tail = Math.min(Math.max(input.tail ?? DEFAULT_TAIL, 1), MAX_TAIL)
  if (input.since !== undefined && (input.since.length > 64 || /[\u0000-\u001f\u007f]/.test(input.since))) {
    return yield* invalid("docker_since_invalid: since must be a short Docker --since value")
  }
  const resolved = yield* resolveScopedProject(hooks, scope, context, input, timeoutMs, signal)
  const scan = yield* scanProject(hooks, scope, context, resolved.project, timeoutMs, signal, input.service)
  const inspected = resolveContainer(scan.containers, input.container)
  if (inspected === "ambiguous") {
    return yield* invalid(
      `docker_container_ambiguous: ${safe(input.container)} matches multiple containers in project ${safe(resolved.project.name)}; pass the immutable full ID`,
    )
  }
  if (!inspected) {
    return yield* new ExchangeError.NotFound({
      detail: `docker_container_not_found: ${safe(input.container)} is not an owned container of project ${safe(resolved.project.name)}`,
    })
  }
  const incomplete = incompleteTargetReason(scan, input.container, inspected)
  if (incomplete) return yield* invalid(incomplete)
  const result = yield* hooks.run({
    argv: runArgv(context, [
      "logs",
      "--timestamps",
      "--tail",
      String(tail),
      ...(input.since ? ["--since", input.since] : []),
      inspected.id,
    ]),
    cwd: scope.directory,
    timeoutMs,
    signal,
    combineOutput: true,
    maxOutputBytes: LOG_BYTES,
  })
  if (result.exitCode !== 0) {
    return yield* new ExchangeError.DependencyUnavailable({
      detail: `docker_logs_failed: \`docker logs\` failed (exit ${result.exitCode}); raw CLI diagnostics withheld`,
    })
  }
  const raw = result.stdout
  const text = render(raw, scope, hooks.rootPath, hooks.virtualize)
  const truncated = result.truncated === true || Buffer.byteLength(raw, "utf8") >= LOG_BYTES || Buffer.byteLength(text, "utf8") > LOG_BYTES
  const output = [
    `docker-logs container=${safe(inspected.name, 96)} service=${safe(inspected.service ?? "unknown", 64)} project=${safe(resolved.project.name, 96)} tail=${tail}${input.since ? ` since=${safe(input.since)}` : ""} truncated=${truncated} redacted=true`,
    text.slice(0, LOG_BYTES),
    truncated ? "note log output reached the retained byte cap; narrow tail/since for more precision" : "",
    "coverage daemonWide=false env=not-exposed completeness=partial",
  ]
    .filter(Boolean)
    .join("\n")
  return {
    title: `docker logs ${inspected.name}`,
    output,
    metadata: {
      action: "logs",
      project: resolved.project.name,
      service: inspected.service ?? null,
      container: inspected.name,
      id: inspected.id,
      tail,
      since: input.since ?? null,
      truncated,
      redacted: true,
      complete: false,
    },
    mutation: { attempted: false, committed: false },
  } satisfies Result
})

const topologyResult = Effect.fn("DockerTyped.topology")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  input: Input,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const resolved = yield* resolveScopedProject(hooks, scope, context, input, timeoutMs, signal)
  const scan = yield* scanProject(hooks, scope, context, resolved.project, timeoutMs, signal, input.service)
  const inspected = input.service
    ? scan.containers.filter((container) => container.service === input.service)
    : scan.containers
  const services = new Map<string, { containers: number; states: string[] }>()
  for (const item of inspected) {
    const key = item.service ?? "(unscoped)"
    const entry = services.get(key) ?? { containers: 0, states: [] }
    entry.containers++
    entry.states.push(`${item.state}${item.health ? `/${item.health}` : ""}`)
    services.set(key, entry)
  }
  const lines = [
    `docker-topology project=${safe(resolved.project.name, 96)} services=${services.size} containers=${inspected.length} observed=${scan.observed}`,
  ]
  for (const [service, entry] of [...services.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`service name=${safe(service, 64)} containers=${entry.containers} state=${safe(entry.states.join(","), 160)}`)
  }
  for (const item of inspected) {
    const networks = item.networks.length ? ` networks=${safe(item.networks.join(","))}` : ""
    const ports = item.ports.length ? ` ports=${safe(portsText(item))}` : ""
    lines.push(
      `node service=${safe(item.service ?? "unknown", 64)} container=${safe(item.name, 96)} state=${safe(item.state)}${networks}${ports}`,
    )
    for (const dependency of item.dependsOn) {
      lines.push(`edge from=${safe(item.service ?? "unknown", 64)} to=${safe(dependency, 64)} evidence=compose_depends_on_label`)
    }
  }
  lines.push(
    `coverage dependencySource=compose_label containerNetwork=selected daemonWide=false composeConfig=deferred invalid=${scan.invalid} truncated=${scan.truncated}`,
  )
  return {
    title: `docker topology ${resolved.project.name}`,
    output: lines.join("\n"),
    metadata: {
      action: "topology",
      project: resolved.project.name,
      service: input.service ?? null,
      observations: containerObservations(inspected),
      services: services.size,
      containers: inspected.length,
      observed: scan.observed,
      excluded: scan.excluded,
      invalid: scan.invalid,
      truncated: scan.truncated,
      complete: coverageComplete(scan),
      coverage: {
        dependencies: "compose_depends_on_label",
        composeConfig: "deferred",
        daemonWide: false,
      },
    },
    mutation: { attempted: false, committed: false },
  } satisfies Result
})

const diagnoseResult = Effect.fn("DockerTyped.diagnose")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  input: Input,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const resolved = yield* resolveScopedProject(hooks, scope, context, input, timeoutMs, signal)
  const scan = yield* scanProject(hooks, scope, context, resolved.project, timeoutMs, signal, input.service)
  const inspected = input.service
    ? scan.containers.filter((container) => container.service === input.service)
    : scan.containers
  const findings: Array<{ severity: "info" | "warning" | "critical"; code: string; detail: string }> = []
  if (inspected.length === 0) {
    findings.push({
      severity: "warning",
      code: "no_owned_containers",
      detail: "No containers attributable to this scoped Compose project are present.",
    })
  }
  for (const item of inspected) {
    if (!item.running) {
      findings.push({
        severity: "warning",
        code: "container_not_running",
        detail: `${item.service ?? "unknown"}/${item.name} state=${item.state}${item.exitCode !== undefined ? ` exitCode=${item.exitCode}` : ""}`,
      })
    }
    if (item.health === "unhealthy") {
      findings.push({
        severity: "warning",
        code: "container_unhealthy",
        detail: `${item.service ?? "unknown"}/${item.name} health=unhealthy`,
      })
    }
    if (item.restartCount !== undefined && item.restartCount > 0) {
      findings.push({
        severity: "info",
        code: "container_restarted",
        detail: `${item.service ?? "unknown"}/${item.name} restartCount=${item.restartCount}`,
      })
    }
  }
  const complete = coverageComplete(scan)
  const lines = [
    `docker-diagnose project=${safe(resolved.project.name, 96)} complete=${complete}`,
    contextLine(context),
    `evidence containers=${inspected.length} observed=${scan.observed} excluded=${scan.excluded} invalid=${scan.invalid}`,
    ...inspected.map(
      (item) =>
        `evidence service=${safe(item.service ?? "unknown", 64)} container=${safe(item.name, 96)} state=${safe(item.state)} running=${item.running}${item.exitCode !== undefined ? ` exitCode=${item.exitCode}` : ""}${item.health ? ` health=${safe(item.health)}` : ""}${item.restartCount !== undefined ? ` restarts=${item.restartCount}` : ""}`,
    ),
    ...findings.map((finding) => `finding severity=${finding.severity} code=${finding.code} detail=${safe(finding.detail, 400)}`),
    "coverage logs=not-read composeConfig=deferred lifecycle=deferred daemonWide=false projectScoped=true",
    "note config validation/diff and lifecycle/build actions are intentionally deferred because Compose can resolve includes, env_file, extends and remote references outside the authorized root.",
  ]
  return {
    title: `docker diagnose ${resolved.project.name}`,
    output: lines.join("\n"),
    metadata: {
      action: "diagnose",
      project: resolved.project.name,
      service: input.service ?? null,
      observations: containerObservations(inspected),
      containers: inspected.length,
      observed: scan.observed,
      excluded: scan.excluded,
      invalid: scan.invalid,
      findings,
      complete,
      coverage: {
        logs: "not-read",
        composeConfig: "deferred",
        lifecycle: "deferred",
        daemonWide: false,
      },
    },
    mutation: { attempted: false, committed: false },
  } satisfies Result
})

/** Lifecycle preview deliberately has no command capable of changing Docker.
 * A fingerprint is an observation, not an approval token, durable receipt,
 * or promise that the state will remain unchanged. */
const planResult = Effect.fn("DockerTyped.plan")(function* <E>(
  hooks: Hooks<E>,
  scope: DockerScope,
  context: ContextInfo,
  input: Input,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const id = input.container?.toLowerCase()
  const operation = input.operation
  if (!input.project || !id || !FULL_ID.test(id) || !operation || !["start", "stop", "restart"].includes(operation)) {
    return yield* invalid("docker_plan_target_required: plan requires explicit project, full immutable container ID and operation start/stop/restart")
  }
  const daemonIdentity = () => Effect.gen(function* () {
    const result = yield* hooks.run({
      argv: runArgv(context, ["info", "--format", "{{json .ID}}"]),
      cwd: scope.directory, timeoutMs, signal,
    })
    const identity = tryJson(result.stdout)
    if (result.exitCode !== 0 || result.truncated || typeof identity !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(identity)) {
      return yield* new ExchangeError.DependencyUnavailable({ detail: "docker_plan_daemon_identity_unavailable: stable daemon identity was not observed" })
    }
    return identity
  })
  const daemon = yield* daemonIdentity()
  const { project } = yield* resolveScopedProject(hooks, scope, context, input, timeoutMs, signal)
  const result = yield* hooks.run({
    argv: runArgv(context, ["inspect", "--type", "container", "--format", "{{json .}}", id]),
    cwd: scope.directory, timeoutMs, signal,
  })
  if (result.exitCode !== 0 || result.truncated) {
    return yield* new ExchangeError.DependencyUnavailable({ detail: "docker_plan_inspect_unavailable: exact target inspection failed or was incomplete" })
  }
  // One exact ID requires exactly one object. Unlike inventory parsing, no
  // recovery from partially valid records is acceptable for a preview.
  const raw = record(tryJson(result.stdout))
  if (!raw || typeof raw.Id !== "string" || raw.Id.toLowerCase() !== id) {
    return yield* invalid("docker_plan_identity_invalid: exact container identity was not observed")
  }
  const target = yield* toInspected(scope, project, raw, id, input.service)
  if (!target.ok || !target.value.service) {
    return yield* invalid("docker_plan_ownership_unverified: target does not have matching scoped Compose ownership evidence")
  }
  const state = record(raw.State)
  const timestamp = (value: unknown): value is string =>
    typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)
  if (!state || !timestamp(state.StartedAt) || !timestamp(state.FinishedAt)
    || typeof raw.RestartCount !== "number" || !Number.isSafeInteger(raw.RestartCount) || raw.RestartCount < 0
    || typeof state.Paused !== "boolean" || typeof state.Restarting !== "boolean"
    || typeof state.Dead !== "boolean"
    || typeof state.ExitCode !== "number" || !Number.isSafeInteger(state.ExitCode)) {
    return yield* invalid("docker_plan_state_incomplete: lifecycle state evidence is incomplete")
  }
  const item = target.value
  const running = state.Status === "running" && state.Running === true
  const stopped = (state.Status === "created" || state.Status === "exited") && state.Running === false
  if (state.Paused || state.Restarting || state.Dead || (!running && !stopped)) {
    return yield* invalid("docker_plan_state_unsupported: target is not in a stable running, created or exited state")
  }
  if (operation === "restart" && !running) {
    return yield* invalid("docker_plan_restart_requires_running: use start to preview starting a stopped container")
  }
  const daemonAfter = yield* daemonIdentity()
  if (daemonAfter !== daemon) {
    return yield* new ExchangeError.Conflict({ detail: "docker_plan_daemon_changed: daemon identity changed during observation" })
  }
  const observed = {
    state: item.state, running: item.running, startedAt: state.StartedAt, finishedAt: state.FinishedAt,
    restartCount: raw.RestartCount, exitCode: state.ExitCode,
  }
  const disposition = (operation === "start" && running) || (operation === "stop" && stopped) ? "noop" : "change"
  const fingerprint = createHash("sha256").update(JSON.stringify({
    version: 1, daemon, endpoint: context.endpoint, root: scope.root, workdir: scope.directory,
    project: project.name, directory: project.directory, files: [...project.files].sort(),
    id, service: item.service, operation, observed,
  })).digest("hex")
  const plan = {
    version: 1, operation, disposition, fingerprint,
    target: { project: project.name, service: item.service, container: item.name, id },
    observed, desiredRunning: operation !== "stop",
    approvalGranted: false, executionAvailable: false,
  } as const
  return {
    title: `docker plan ${operation} ${item.name}`,
    output: [
      `docker-plan operation=${operation} disposition=${disposition} approvalGranted=false executionAvailable=false`,
      `project=${safe(project.name, 96)} service=${safe(item.service, 64)} container=${safe(item.name, 96)} id=${id}`,
      `state=${item.state} running=${item.running} desiredRunning=${plan.desiredRunning}`,
      `fingerprint=${fingerprint}`,
      "note preview only; no operation executed or approved. State and ownership must be observed again before any later authorized execution.",
      "note start/restart can execute the existing container workload; stop/restart can interrupt service. No Compose recreation, build, pull, removal, or dependency changes are planned.",
    ].join("\n"),
    metadata: {
      action: "plan", project: project.name, service: item.service, container: item.name, id,
      plan, observations: containerObservations([item]), complete: true,
    },
    mutation: { attempted: false, committed: false },
  } satisfies Result
})

/**
 * Shared executor for native, OXP, OFXP and ACP routes. The caller supplies
 * the authorized root, exact-argv runner, grant revalidation and optional root
 * virtualization; this function owns Docker semantics.
 */
export const execute = Effect.fn("DockerTyped.execute")(function* <E>(
  input: Input,
  hooks: Hooks<E>,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return yield* new ExchangeError.Cancelled({ detail: "Docker operation was cancelled" })
  if (input.action !== "plan" && input.operation !== undefined) {
    return yield* invalid("docker_operation_plan_only: operation is accepted only for lifecycle preview")
  }
  if (input.action === "plan" && (!input.project || !input.container || !FULL_ID.test(input.container) || !input.operation)) {
    return yield* invalid("docker_plan_target_required: plan requires explicit project, full immutable container ID and operation")
  }
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
  if (input.workdir !== undefined && (input.workdir.includes("\0") || path.isAbsolute(input.workdir))) {
    return yield* invalid("docker_workdir_invalid: workdir must be relative to the authorized root")
  }
  if (input.project !== undefined && (input.project.length === 0 || input.project.length > 256)) {
    return yield* invalid("docker_project_invalid: project name must be 1-256 characters")
  }
  if (input.service !== undefined && (input.service.length === 0 || input.service.length > 256)) {
    return yield* invalid("docker_service_invalid: service name must be 1-256 characters")
  }
  if (input.container !== undefined && (input.container.length === 0 || input.container.length > 256)) {
    return yield* invalid("docker_container_invalid: container must be 1-256 characters")
  }
  if (
    input.context !== undefined &&
    (input.context.length === 0 || input.context.length > 128 || /[\u0000-\u001f\u007f]/.test(input.context))
  ) {
    return yield* invalid("docker_context_invalid: context must be a short Docker context name")
  }

  const scope = yield* Effect.promise(() => resolveDockerScope(hooks.rootPath, input.workdir))
  if (!scope) {
    return yield* new ExchangeError.PathEscape({
      detail: "docker_workdir_out_of_scope: workdir does not resolve to an existing directory inside the authorized root",
    })
  }

  // Every daemon command revalidates through the guarded hook, which also
  // enforces one overall deadline and a bounded command count.
  const guarded = budgeted(hooks, Math.min(timeoutMs * 8, MAX_TOTAL_MS))
  const context = yield* executeContext(guarded, input.context, timeoutMs, signal)
  let result: Result
  switch (input.action) {
    case "status":
      result = yield* statusResult(guarded, scope, context, false, timeoutMs, signal)
      break
    case "discover":
      result = yield* statusResult(guarded, scope, context, true, timeoutMs, signal)
      break
    case "overview":
      result = yield* overviewResult(guarded, scope, context, input, timeoutMs, signal)
      break
    case "containers":
      result = yield* containersResult(guarded, scope, context, input, timeoutMs, signal)
      break
    case "inspect":
      result = yield* inspectResult(guarded, scope, context, input, timeoutMs, signal)
      break
    case "logs":
      result = yield* logsResult(guarded, scope, context, input, timeoutMs, signal)
      break
    case "topology":
      result = yield* topologyResult(guarded, scope, context, input, timeoutMs, signal)
      break
    case "diagnose":
      result = yield* diagnoseResult(guarded, scope, context, input, timeoutMs, signal)
      break
    case "plan":
      result = yield* planResult(guarded, scope, context, input, timeoutMs, signal)
      break
    default:
      return yield* invalid("docker_action_unsupported: unsupported Docker inspection action")
  }
  yield* hooks.revalidate("egress")
  return boundResult(result)
})

/** Exposed for adapters that need the same sanitized child environment. */
export { dockerChildEnvironment }
