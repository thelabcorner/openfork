import { Effect, Schema, Stream } from "effect"
import path from "path"
import * as Tool from "./tool"
import DESCRIPTION from "./background.txt"
import { BackgroundJob } from "@/background/job"
import { BackgroundList } from "@/background/list"
import { JobArtifacts } from "@/background/job-artifacts"
import { ShellJobs } from "@/background/shell-jobs"
import { ShellID } from "./shell/id"
import { BashArity } from "@/permission/arity"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { NonNegativeInt, PositiveInt } from "@opencode-ai/core/schema"
import { Config } from "@/config/config"
import { Shell } from "@opencode-ai/core/shell"
import { containsPath } from "../project/instance-context"
import { Plugin } from "@/plugin"
import { ShellJob } from "@/background/shell-job"
import { MonitorDelivery } from "@/background/monitor-delivery"
import { InstanceState } from "@/effect/instance-state"
import { Agent } from "@/agent/agent"
import { Agent as AgentContract } from "@opencode-ai/schema/agent"
import { ShellLaunch } from "./shell/launch"
import { ShellPrompt } from "./shell/prompt"
import { userChildEnvironment } from "@/util/javascript-runtime"

export const Parameters = Schema.Struct({
  action: Schema.Literals(["list", "status", "kill", "read", "wait", "send", "monitor"]).annotate({
    description:
      "What to do: list/status/read/wait/send/kill manage jobs; monitor starts a long-running event-producing command that can wake this session on meaningful stdout lines.",
  }),
  id: Schema.optional(Schema.String).annotate({
    description: "Job id. Required for status/read/wait/send/kill; optional custom id when action=monitor.",
  }),
  offset: Schema.optional(NonNegativeInt).annotate({
    description: "For 'read': 1-indexed line to start from (default 1); use byteOffset for continued pages.",
  }),
  byteOffset: Schema.optional(NonNegativeInt).annotate({
    description: "For 'read': 0-indexed byte position; use the returned endByteOffset, not offset.",
  }),
  maxBytes: Schema.optional(PositiveInt).annotate({
    description: "For 'read': maximum source bytes per page (4–32768, default 32768).",
  }),
  limit: Schema.optional(PositiveInt).annotate({
    description: "For 'read': max lines (default and maximum 2000), subject to byte limit. For 'list': max rows (default 20, maximum 50).",
  }),
  scope: Schema.optional(Schema.Literals(["project", "session", "global"])).annotate({
    description: "For 'list': project (default, cross-session), current session, or explicit bounded global artifact history.",
  }),
  status: Schema.optional(Schema.Literals(["operational", "active", "terminal", "all", "unknown"])).annotate({
    description: "For 'list': operational (default, active plus recent terminal), active, terminal, all retained, or disk-only unknown.",
  }),
  kind: Schema.optional(Schema.Literals(["all", "shell", "monitor", "task", "delegated-worker"])).annotate({
    description: "For 'list': optional job kind filter (default all).",
  }),
  cursor: Schema.optional(Schema.String).annotate({
    description: "For 'list': opaque continuation cursor returned by the previous page.",
  }),
  timeout: Schema.optional(NonNegativeInt).annotate({
    description:
      "wait: max milliseconds to wait (omit = indefinitely, 0 = poll once). monitor: process timeout in ms (default 300000 unless persistent=true).",
  }),
  input: Schema.optional(Schema.String).annotate({
    description: "For 'send': text to write to the job's stdin (a newline is appended if missing)",
  }),
  command: Schema.optional(Schema.String).annotate({
    description:
      "monitor: long-running shell SCRIPT STRING interpreted by the same resolved runtime shell as the bash tool. It should print only meaningful state changes to stdout.",
  }),
  description: Schema.optional(Schema.String).annotate({
    description: "monitor: short description of the watched condition, shown in wake events and UI.",
  }),
  workdir: Schema.optional(Schema.String).annotate({
    description: "monitor: command working directory (defaults to project directory).",
  }),
  persistent: Schema.optional(Schema.Boolean).annotate({
    description: "monitor: run until explicitly killed. Default false.",
  }),
})

type Params = Schema.Schema.Type<typeof Parameters>

const exitOf = (info: BackgroundJob.Info | undefined): number | null => {
  if (!info) return null
  if (info.status === "completed") return 0
  if (info.status === "error") {
    const match = /exited with code (\d+)/.exec(info.error ?? "")
    return match ? Number(match[1]) : null
  }
  return null
}

const metaString = (meta: Record<string, unknown> | undefined, key: string): string | undefined => {
  const value = meta?.[key]
  return typeof value === "string" ? value : undefined
}

const metaNumber = (meta: Record<string, unknown> | undefined, key: string): number | undefined => {
  const value = meta?.[key]
  return typeof value === "number" ? value : undefined
}

const escapeXML = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

function renderMonitorStarted(
  jobId: string,
  command: string,
  description: string,
  logPath: string,
  persistent: boolean,
  admitted: boolean,
) {
  return [
    `<monitor job="${escapeXML(jobId)}" state="${admitted ? "monitoring" : "queued"}">`,
    `  <summary>${admitted ? "Monitoring" : "Queued to monitor"} ${escapeXML(description)}</summary>`,
    `  <command>${escapeXML(command)}</command>`,
    admitted
      ? "  Each meaningful stdout line may wake this session in a future turn."
      : "  Awaiting a free monitor process slot; no process or observation is active yet. Use background status to check admission.",
    "  Do not poll this job. Use background status/read/send/wait/kill with the returned id when management is needed.",
    `  Full output: ${escapeXML(logPath)}`,
    `  ${persistent ? "Persistent: runs until killed." : "Bounded monitor: exits at timeout unless it finishes first."}`,
    "</monitor>",
  ].join("\n")
}

export const BackgroundTool = Tool.define(
  "background",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const jobs = yield* ShellJobs.Service
    const fs = yield* FSUtil.Service
    const config = yield* Config.Service
    const plugin = yield* Plugin.Service
    const shellJob = yield* ShellJob.Service
    const monitorDelivery = yield* MonitorDelivery.Service
    const agents = yield* Agent.Service

    const resolvePath = Effect.fn("BackgroundTool.resolvePath")(function* (text: string, root: string) {
      if (process.platform === "win32") return FSUtil.normalizePath(path.resolve(root, FSUtil.windowsPath(text)))
      return path.resolve(root, text)
    })

    const shellEnv = Effect.fn("BackgroundTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      return userChildEnvironment(process.env, extra.env)
    })


    const jobRow = Effect.fn("BackgroundTool.jobRow")(function* (id: string) {
      const entry = yield* jobs.get(id)
      const info = yield* background.get(id)
      if (entry && !info) return BackgroundList.rowFromEntry(entry)
      if (info) return BackgroundList.rowFromInfo(info, new Set(entry ? [id] : []))
      const artifact = yield* JobArtifacts.readJobArtifact(fs, id)
      if (!artifact) return undefined
      const metadata = artifact.metadata
      const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
      const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
      return BackgroundList.rowFromArtifact({
        id: text(metadata.id) ?? id,
        command: text(metadata.command),
        startedAt: finite(metadata.startedAt),
        terminalAt: finite(metadata.terminalAt),
        kind: text(metadata.kind),
        description: text(metadata.description),
        timeoutMs: finite(metadata.timeoutMs),
        ownerSessionID: text(metadata.ownerSessionID),
        state: text(metadata.state),
        exitCode: finite(metadata.exitCode),
        logPath: artifact.logPath,
      })
    })

    const askCommand = Effect.fn("BackgroundTool.askCommand")(function* (
      ctx: Tool.Context,
      action: "kill" | "send",
      row: BackgroundList.Row,
    ) {
      const command = row.command
      const tokens = command.split(/\s+/)
      yield* ctx.ask({
        permission: ShellID.ToolID,
        patterns: [command],
        always: [BashArity.prefix(tokens).join(" ") + " *"],
        metadata: { action, jobId: row.id, command },
      })
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const monitorShell = Shell.acceptable(cfg.shell)
        const runtime = ShellLaunch.profile(monitorShell)
        const interpreter = ShellPrompt.interpreterSection(runtime.shellName)
        const description = `${DESCRIPTION}\n\n# Monitor shell profile\n- Host OS: ${runtime.platform}\n- Actual interpreter: ${runtime.shellName} (${runtime.shellPath})\n- Dialect: ${runtime.dialect}\n- Invocation protocol: ${runtime.invocationProtocol}\n- Path environment: ${runtime.pathEnvironment}\n- Native argument mode: ${runtime.nativeArgMode}\n- monitor.command is a shell SCRIPT STRING, not argv.\n- Each monitor starts a fresh shell process. Do not add a redundant same-shell wrapper.${interpreter ? `\n\n${interpreter}` : ""}`

        return {
          description,
          parameters: Parameters,
          formatValidationError: (error) => {
            const message = error instanceof Error ? error.message : String(error)
            // The common miss is calling `background` like the `bash` tool (no
            // `action`, or bash-only params like command/workdir). Guide instead of
            // leaking the raw SchemaError.
            if (message.includes("Missing key") && message.includes('["action"]')) {
              return [
                "The `background` tool manages jobs and can also start event-driven monitors.",
                'For an ordinary background process, call `bash` with `background: true`. For a condition/event watch, call background({ action: "monitor", command, description }).',
                'To manage a job, pass `action` (list | status | kill | read | wait | send) and its `id`, e.g. background({ action: "read", id: "job_abc" }).',
                'Call background({ action: "list" }) to see running jobs and ids.',
              ].join(" ")
            }
            return message
          },
          execute: (params: Params, ctx: Tool.Context): Effect.Effect<Tool.ExecuteResult> =>
            Effect.gen(function* () {
              switch (params.action) {
                case "monitor": {
                  const ag = yield* agents.get(ctx.agent).pipe(Effect.catch(() => Effect.succeed(undefined)))
                  if (ag && (ag.mode === "subagent" || AgentContract.isSpecialAgentID(ag.name))) {
                    throw new Error(
                      "background action=monitor is not available to subagents or host-owned special agents in V1; run it from the primary session",
                    )
                  }

                  const command = params.command
                  const description = params.description?.trim()
                  if (!command?.trim()) throw new Error("monitor requires command")
                  if (!description) throw new Error("monitor requires description")

                  // `monitorShell` is the same resolved interpreter advertised in
                  // this tool definition. Do not re-resolve here: a config change
                  // between tool materialization and invocation must not make the
                  // model-facing shell contract disagree with execution.
                  const shell = monitorShell
                  // Fail unsupported compatibility forms before any permission
                  // prompt, using the exact same launch contract as execution.
                  ShellLaunch.plan(shell, command)
                  // Monitor execution is Tier-3 workspace runtime. Missing
                  // instance ownership is a hard error; never invent a
                  // workspace by falling back to process.cwd().
                  const instance = yield* InstanceState.context
                  const cwd = params.workdir
                    ? yield* resolvePath(params.workdir, instance.directory)
                    : instance.directory
                  if (!containsPath(cwd, instance)) {
                    const globs = [
                      process.platform === "win32"
                        ? FSUtil.normalizePathPattern(path.join(cwd, "*"))
                        : path.join(cwd, "*"),
                    ]
                    yield* ctx.ask({
                      permission: "external_directory",
                      patterns: globs,
                      always: globs,
                      metadata: { command, directories: [cwd], patterns: globs },
                    })
                  }
                  const tokens = command.trim().split(/\s+/)
                  yield* ctx.ask({
                    permission: ShellID.ToolID,
                    patterns: [command],
                    always: [BashArity.prefix(tokens).join(" ") + " *"],
                    metadata: { command, action: "monitor" },
                  })

                  const env = yield* shellEnv(ctx, cwd)
                  Shell.validateInvocationEnvironment(shell, command, env)
                  const persistent = params.persistent ?? false
                  const timeoutMs = persistent ? params.timeout : (params.timeout ?? 5 * 60 * 1000)
                  const startedAt = Date.now()
                  const job = yield* shellJob.launch(
                    {
                      command,
                      shell,
                      cwd,
                      env,
                      kind: "monitor",
                      delivery: {
                        mode: "events",
                        ownerSessionID: ctx.sessionID,
                        description,
                        debounceMs: 200,
                        eventStream: "stdout",
                      },
                      description,
                      timeoutMs,
                      id: params.id,
                    },
                    ctx,
                  )
                  return {
                    title: `background monitor ${description}`,
                    metadata: {
                      action: "monitor",
                      jobId: job.jobId,
                      logPath: job.logPath,
                      kind: "monitor",
                      description,
                      command,
                      persistent,
                      timeoutMs,
                      startedAt,
                       status: job.admitted ? "running" : "queued",
                      delivery: {
                        mode: "events",
                        ownerSessionID: String(ctx.sessionID),
                        description,
                        eventStream: "stdout",
                        debounceMs: 200,
                      },
                    },
                     output: renderMonitorStarted(job.jobId, command, description, job.logPath, persistent, job.admitted),
                  }
                }

                case "list": {
                  const query: BackgroundList.Query = {
                    scope: params.scope ?? "project",
                    status: params.status ?? "operational",
                    kind: params.kind ?? "all",
                    sessionID: String(ctx.sessionID),
                    limit: Math.min(BackgroundList.MAX_LIST_LIMIT, Math.max(1, Math.floor(params.limit ?? BackgroundList.DEFAULT_LIST_LIMIT))),
                  }
                  const cursor = BackgroundList.decodeCursor(params.cursor, query)
                  if (query.scope === "global") {
                    if (query.status === "operational" || query.status === "active") {
                      throw new Error("Global artifact history cannot prove active liveness; use project scope for active jobs")
                    }
                    const files = (yield* JobArtifacts.listJobArtifactFiles(fs)).filter((file) => !cursor.key || file > cursor.key)
                    const rows: BackgroundList.Row[] = []
                    const seen = new Set<string>()
                    let fallbackSourceKey = cursor.key
                    let parsedFiles = 0
                    for (const file of files) {
                      if (rows.length > query.limit) break
                      if (parsedFiles >= BackgroundList.MAX_GLOBAL_SCAN_FILES) break
                      parsedFiles++
                      fallbackSourceKey = file
                      const metadata = yield* JobArtifacts.readJobArtifactFile(fs, file)
                      const id = typeof metadata.id === "string" ? metadata.id : undefined
                      if (!id || seen.has(id)) continue
                      const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
                      const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
                      const row = BackgroundList.rowFromArtifact({
                        id,
                        command: text(metadata.command),
                        startedAt: finite(metadata.startedAt),
                        terminalAt: finite(metadata.terminalAt),
                        kind: text(metadata.kind),
                        description: text(metadata.description),
                        timeoutMs: finite(metadata.timeoutMs),
                        ownerSessionID: text(metadata.ownerSessionID),
                        state: text(metadata.state),
                        exitCode: finite(metadata.exitCode),
                        logPath: JobArtifacts.logPathForMetaFile(file),
                        sourceKey: file,
                      })
                      if (!row) continue
                      if (query.kind !== "all" && row.kind !== query.kind) continue
                      if (query.status === "unknown" && row.status !== "unknown") continue
                      if (query.status === "terminal" && !["completed", "error", "cancelled"].includes(row.status)) continue
                      seen.add(row.id)
                      rows.push(row)
                    }
                    const projected = BackgroundList.projectList({
                      candidates: rows,
                      total: null,
                      offset: 0,
                      query,
                      sourceHasMore: files.length > parsedFiles,
                      fallbackSourceKey,
                      sort: false,
                    })
                    return { title: "background list", metadata: projected.metadata, output: projected.output }
                  }

                  const entries = (yield* jobs.list()).filter((entry) =>
                    BackgroundList.validID(entry.id) &&
                    BackgroundList.matchesEntryKind(entry, query) &&
                    (query.scope !== "session" || BackgroundList.matchesEntrySession(entry, query.sessionID!)) &&
                    query.status !== "terminal" && query.status !== "unknown",
                  )
                  const entryIDs = new Set(entries.map((entry) => entry.id))
                  const page = yield* background.listPage({
                    offset: 0,
                    limit: cursor.offset + query.limit + 1,
                    summary: true,
                    filter: (info) => !entryIDs.has(info.id) && BackgroundList.includeInfo(info, query, Date.now()),
                  })
                  const rows = [
                    ...entries.map(BackgroundList.rowFromEntry),
                    ...page.items.map((info) => BackgroundList.rowFromInfo(info, new Set())),
                  ]
                  const projected = BackgroundList.projectList({
                    candidates: rows,
                    total: page.total + entries.length,
                    offset: cursor.offset,
                    query,
                  })
                  return { title: "background list", metadata: projected.metadata, output: projected.output }
                }

                case "status": {
                  if (!params.id) throw new Error("status requires an id")
                  const row = yield* jobRow(params.id)
                  if (!row) throw new Error(`No such job: ${params.id}`)
                  const lines = [
                    `<job id="${row.id}" status="${row.status}" kind="${row.kind}">`,
                    `<command>${BackgroundList.clipUtf8(row.command, 192)}</command>`,
                    `Kind: ${row.kind}`,
                    ...(row.description ? [`Description: ${BackgroundList.clipUtf8(row.description, 128)}`] : []),
                    `Status: ${row.status}${row.exit !== null && row.exit !== undefined ? ` (exit ${row.exit})` : ""}`,
                  ]
                  if (row.startedAt) lines.push(`Started: ${new Date(row.startedAt).toISOString()}`)
                  if (row.logPath) lines.push(`Log: ${row.logPath}`)
                  const info = yield* background.get(params.id)
                  if (info?.status === "error" && info.error) lines.push(`Error: ${info.error}`)
                  if (info?.status === "completed" && info.output) {
                    lines.push("")
                     lines.push("Retained output preview (up to 2000 bytes):")
                     lines.push(BackgroundList.clipUtf8(info.output, 2000))
                  }
                  lines.push("</job>")
                  return {
                    title: `background status ${params.id}`,
                    metadata: {
                      action: "status",
                      jobId: params.id,
                      status: row.status,
                      logPath: row.logPath,
                      exit: row.exit ?? null,
                      startedAt: row.startedAt,
                      timeoutMs: row.timeoutMs,
                    },
                    output: lines.join("\n"),
                  }
                }

                case "read": {
                  if (!params.id) throw new Error("read requires an id")
                  const row = yield* jobRow(params.id)
                  if (!row) throw new Error(`No such job: ${params.id}`)
                  const logPath = row.logPath ?? (BackgroundList.validID(params.id) ? JobArtifacts.artifactPaths(params.id).logPath : undefined)
                  if (!logPath) throw new Error(`No such job: ${params.id}`)
                   const page = yield* JobArtifacts.readJobLogPage(params.id, logPath, {
                     offset: params.offset, byteOffset: params.byteOffset,
                     limit: Math.min(params.limit ?? 2000, Math.max(1, (cfg.tool_output?.max_lines ?? 2000) - 4)),
                     maxBytes: Math.min(params.maxBytes ?? JobArtifacts.MAX_JOB_LOG_PAGE_BYTES,
                       Math.max(4, (cfg.tool_output?.max_bytes ?? 50 * 1024) - 512)),
                     signal: ctx.abort,
                   })
                   const metadata = { action: "read", jobId: params.id, logPath, status: row.status, logState: page.state }
                   if (page.state !== "ok") {
                     return {
                       title: `background read ${params.id}`,
                       metadata,
                       output: page.state === "missing"
                         ? "Job log unavailable: the artifact is missing. This does not establish that the job produced no output."
                         : page.state === "scan-limit"
                           ? `Line offset requires scanning more than ${JobArtifacts.MAX_JOB_LOG_LINE_SCAN_BYTES} bytes. Read with byteOffset:0 and continue using endByteOffset.`
                           : `Requested offset is beyond the sampled log (${page.snapshotBytes} bytes). No output was read.`,
                     }
                   }
                   const output = [
                     page.text || (page.snapshotBytes === 0 ? "(no output yet)" : "(at sampled end of log)"),
                     page.lossy ? "[Log contains invalid UTF-8; text projection is lossy.]" : "",
                     `[Log bytes ${page.startByteOffset}–${page.endByteOffset} of sampled ${page.snapshotBytes}. ${page.more ? "More output available;" : "Sampled end; running logs may grow;"} continue with byteOffset:${page.endByteOffset}.]`,
                   ].filter(Boolean).join("\n")
                   return {
                     title: `background read ${params.id}`,
                     metadata: { ...metadata, startByteOffset: page.startByteOffset, endByteOffset: page.endByteOffset,
                       snapshotBytes: page.snapshotBytes, truncated: page.more, lossy: page.lossy },
                    output,
                  }
                }

                case "wait": {
                  if (!params.id) throw new Error("wait requires an id")
                  const result = yield* background.wait({
                    id: params.id,
                    ...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
                  })
                  if (!result.info) {
                    const stale = yield* jobRow(params.id)
                     if (stale?.status === "unknown")
                       throw new Error(`Job ${params.id} is not attached to this instance; its runtime state is unknown`)
                     if (stale && ["completed", "error", "cancelled"].includes(stale.status)) {
                       return {
                         title: `background wait ${params.id}`,
                         metadata: { action: "wait", jobId: params.id, status: stale.status, logPath: stale.logPath,
                           exit: stale.exit ?? null, timedOut: false, source: "terminal-artifact" },
                         output: `Job ${params.id} already ${stale.status} (durable terminal artifact). Use background read for retained log output.`,
                       }
                     }
                    throw new Error(`No such job: ${params.id}`)
                  }
                  const info = result.info
                  const exit = exitOf(info)
                  const lines = [
                    `<job id="${info.id}" status="${info.status}">`,
                    `Status: ${info.status}${exit !== null ? ` (exit ${exit})` : ""}`,
                    ...(info.error ? [`Error: ${info.error}`] : []),
                     ...(result.timedOut ? ["Wait deadline elapsed; this wait did not cancel the job."] : []),
                     ...(info.output ? ["", "Retained output preview (up to 2000 bytes):", BackgroundList.clipUtf8(info.output, 2000)] : []),
                    "</job>",
                  ]
                  return {
                    title: `background wait ${params.id}`,
                    metadata: {
                      action: "wait",
                      jobId: params.id,
                      status: info.status,
                      logPath: metaString(info.metadata, "logPath"),
                      exit,
                      timedOut: result.timedOut,
                      startedAt: info.started_at,
                    },
                    output: lines.join("\n"),
                  }
                }

                case "send": {
                  if (!params.id) throw new Error("send requires an id")
                  if (params.input === undefined) throw new Error("send requires an input string")
                  const entry = yield* jobs.get(params.id)
                  if (!entry) {
                    const info = yield* background.get(params.id)
                    if (info) throw new Error(`job no longer running: ${params.id}`)
                    throw new Error(`No such job: ${params.id}`)
                  }
                  yield* askCommand(ctx, "send", {
                    id: params.id,
                    status: "running",
                    kind: (entry as any)?.kind ?? "shell",
                    command: entry.command,
                    logPath: entry.logPath,
                  })
                  const text = params.input.endsWith("\n") ? params.input : params.input + "\n"
                  yield* Stream.run(Stream.make(new TextEncoder().encode(text)), entry.handle.stdin).pipe(
                    Effect.catch(() => Effect.fail(new Error(`job no longer running: ${params.id}`))),
                  )
                  return {
                    title: `background send ${params.id}`,
                    metadata: { action: "send", jobId: params.id },
                    output: `Sent input to job ${params.id}.`,
                  }
                }

                case "kill": {
                  if (!params.id) throw new Error("kill requires an id")
                  const entry = yield* jobs.get(params.id)
                  const info = yield* background.get(params.id)
                  if (!entry && !info) {
                    const row = yield* jobRow(params.id)
                    if (!row) throw new Error(`No such job: ${params.id}`)
                    if (row.status === "unknown")
                      throw new Error(`Job ${params.id} is not attached to this instance; refusing to cancel an unknown or foreign job`)
                    return {
                      title: `background kill ${params.id}`,
                      metadata: { action: "kill", jobId: params.id, status: row.status },
                      output: `Job ${params.id} is already ${row.status}; no cancellation was needed.`,
                    }
                  }
                  const command = entry?.command ?? info?.title ?? params.id
                  const kind = (entry as any)?.kind ?? (info?.metadata as any)?.kind ?? "shell"
                  yield* askCommand(ctx, "kill", {
                    id: params.id,
                    status: "running",
                    kind,
                    command,
                    logPath: entry?.logPath,
                  })
                  if (info?.status === "running") {
                    // BackgroundJob owns the process scope. Transition state
                    // first so completion/monitor delivery cannot wake the
                    // model, then let that single owner close the scope and
                    // terminate the child. Calling handle.kill() here as well
                    // races the same CrossSpawn process finalizer on Windows
                    // and can hang indefinitely while two taskkill paths wait
                    // on the same process-close signal.
                    if (kind === "monitor") yield* monitorDelivery.detach(params.id).pipe(Effect.ignore)
                    yield* background.cancel(params.id).pipe(Effect.ignore)
                  } else if (!info && entry) {
                    // Defensive orphan fallback: if the live handle exists but
                    // its owning BackgroundJob row does not, there is no scope
                    // owner left to terminate it for us.
                    yield* entry.handle
                      .kill({ forceKillAfter: "3 seconds" })
                      .pipe(Effect.timeout("4 seconds"), Effect.ignore)
                  }
                  const after = yield* background.get(params.id)
                  return {
                    title: `background kill ${params.id}`,
                    metadata: { action: "kill", jobId: params.id, status: after?.status ?? "cancelled" },
                    output: `Killed job ${params.id}. Status: ${after?.status ?? "cancelled"}.`,
                  }
                }

                default:
                  throw new Error(`Unknown background action: ${String(params.action)}`)
              }
            }).pipe(Effect.orDie),
        }
      })
  }),
)
