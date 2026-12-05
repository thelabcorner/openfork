import { Effect, Stream } from "effect"
import os from "os"
import { createWriteStream } from "node:fs"
import { readFile } from "node:fs/promises"
import * as Tool from "./tool"
import path from "path"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { lazy } from "@/util/lazy"
import { Language, type Node } from "web-tree-sitter"

import { FSUtil } from "@opencode-ai/core/fs-util"
import { fileURLToPath } from "url"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Shell } from "@opencode-ai/core/shell"
import { ShellID } from "./shell/id"
import { catastrophicDeleteReason } from "./shell-safety"

import * as Truncate from "./truncate"
import { Plugin } from "@/plugin"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { ShellPrompt, type Parameters } from "./shell/prompt"
import { BashArity } from "@/permission/arity"
import { BackgroundJob } from "@/background/job"
import { ShellJobs } from "@/background/shell-jobs"
import { JobArtifacts } from "@/background/job-artifacts"
import { withBackgroundProcessSlot } from "@/background/process-concurrency"
import { Snapshot } from "@/snapshot"
import { Identifier } from "@/id/id"
import type { SessionPromptOps } from "@/session/prompt-contract"
import { Scope } from "effect"
import { ShellLaunch } from "./shell/launch"
import { ShellHeal } from "./shell/heal"
import { shellGitGuidance, shellGitRoute } from "./shell/git-guidance"
import { shellDockerGuidance, shellDockerRoute } from "./shell/docker-guidance"
import { canRecommendNative } from "./guidance-availability"
import { withShellSlot } from "./shell-concurrency"
import { userChildEnvironment } from "@/util/javascript-runtime"
import { ToolOutputProjection } from "@opencode-ai/core/tool-output-projection"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { MessageID } from "@/session/schema"
import treeWasmAsset from "web-tree-sitter/tree-sitter.wasm" with { type: "wasm" }
import bashWasmAsset from "tree-sitter-bash/tree-sitter-bash.wasm" with { type: "wasm" }
import psWasmAsset from "tree-sitter-powershell/tree-sitter-powershell.wasm" with { type: "wasm" }

export { Parameters } from "./shell/prompt"

const MAX_METADATA_LENGTH = 30_000
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const FILES = new Set([
  ...CWD,
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  // Leave PowerShell aliases out for now. Common ones like cat/cp/mv/rm/mkdir
  // already hit the entries above, and alias normalization should happen in one
  // place later so we do not risk double-prompting.
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const CMD_FILES = new Set([
  "copy",
  "del",
  "dir",
  "erase",
  "md",
  "mkdir",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  "type",
])
const FLAGS = new Set(["-destination", "-literalpath", "-path"])
const SWITCHES = new Set(["-confirm", "-debug", "-force", "-nonewline", "-recurse", "-verbose", "-whatif"])

type Part = {
  type: string
  text: string
}

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
}

type Chunk = {
  text: string
  size: number
}

/**
 * Bounded output window for streaming command output. Retains the most recent
 * `keepBytes` (always keeping at least one chunk) so unbounded commands
 * cannot grow memory without limit.
 *
 * Uses a head index instead of Array.shift(): shift() memmoves the entire
 * backing store on every eviction, which is O(n²) over a long stream (a 10k
 * chunk build/test log burns hundreds of ms of event-loop time in memmoves).
 * The head index makes eviction O(1); the consumed prefix is reclaimed
 * wholesale once it dominates the array.
 */
export interface ChunkWindow {
  readonly cut: boolean
  readonly totalBytes: number
  readonly totalLines: number
  push(text: string): void
  text(): string
  snapshot(): { head: string; tail: string; cut: boolean; totalBytes: number; totalLines: number }
}

export function makeChunkWindow(keepBytes: number): ChunkWindow {
  const capacity = Math.max(0, Math.floor(keepBytes))
  const headBudget = Math.ceil(capacity / 2)
  const tailBudget = Math.floor(capacity / 2)
  const fixed: string[] = []
  const tail: Chunk[] = []
  let fixedBytes = 0
  let fixedSealed = headBudget === 0
  let tailHead = 0
  let tailBytes = 0
  let totalBytes = 0
  let totalLines = 1
  let cut = false

  const compactTail = () => {
    if (tailHead > 1024 && tailHead * 2 > tail.length) {
      tail.splice(0, tailHead)
      tailHead = 0
    }
  }

  const pushTail = (text: string) => {
    if (!text) return
    const size = Buffer.byteLength(text, "utf-8")
    if (tailBudget <= 0) {
      cut = true
      return
    }
    tail.push({ text, size })
    tailBytes += size
    while (tailBytes > tailBudget && tailHead < tail.length) {
      const item = tail[tailHead]!
      const excess = tailBytes - tailBudget
      if (item.size <= excess) {
        tailBytes -= item.size
        tailHead++
        cut = true
        continue
      }
      const kept = ToolOutputProjection.takeSuffixBytes(item.text, item.size - excess)
      const keptBytes = Buffer.byteLength(kept, "utf-8")
      tailBytes -= item.size - keptBytes
      item.text = kept
      item.size = keptBytes
      cut = true
      break
    }
    compactTail()
  }

  return {
    get cut() {
      return cut
    },
    get totalBytes() {
      return totalBytes
    },
    get totalLines() {
      return totalLines
    },
    push(text: string) {
      const size = Buffer.byteLength(text, "utf-8")
      totalBytes += size
      let from = 0
      while (true) {
        const at = text.indexOf("\n", from)
        if (at === -1) break
        totalLines++
        from = at + 1
      }

      let remainder = text
      if (!fixedSealed && fixedBytes < headBudget) {
        const prefix = ToolOutputProjection.takePrefixBytes(remainder, headBudget - fixedBytes)
        if (prefix) {
          fixed.push(prefix)
          fixedBytes += Buffer.byteLength(prefix, "utf-8")
          remainder = remainder.slice(prefix.length)
        }
        if (remainder.length > 0 || fixedBytes >= headBudget) fixedSealed = true
      }
      pushTail(remainder)
    },
    text() {
      const headText = fixed.join("")
      const tailText = tail
        .slice(tailHead)
        .map((item) => item.text)
        .join("")
      if (!cut) return headText + tailText
      return [headText, "... [middle output omitted] ...", tailText].filter(Boolean).join("\n")
    },
    snapshot() {
      return {
        head: fixed.join(""),
        tail: tail
          .slice(tailHead)
          .map((item) => item.text)
          .join(""),
        cut,
        totalBytes,
        totalLines,
      }
    },
  }
}

function projectChunkWindow(
  window: ChunkWindow,
  limits: { maxLines: number; maxBytes: number },
  marker: string,
) {
  const snapshot = window.snapshot()
  const sample = snapshot.head + snapshot.tail
  const analysis: ToolOutputProjection.Analysis = {
    originalLines: snapshot.totalLines,
    originalBytes: snapshot.totalBytes,
    overLines: snapshot.totalLines > limits.maxLines,
    overBytes: snapshot.totalBytes > limits.maxBytes,
    truncated: snapshot.cut || snapshot.totalLines > limits.maxLines || snapshot.totalBytes > limits.maxBytes,
  }
  if (!analysis.truncated) return sample
  return ToolOutputProjection.project(
    sample,
    { ...limits, marker, strategy: "balanced" },
    analysis,
  ).content
}

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

// Start reading the parser assets as soon as the shell module is loaded. In
// Desktop development this module executes from packages/opencode/dist/node,
// which is also a build output directory. Keeping the bytes process-owned
// means a later CLI rebuild cannot break the already-running sidecar before
// its first shell call. The promise is handled immediately so a genuinely
// broken startup does not create an unhandled rejection before shell is used.
const loadParserAssets = () =>
  Promise.all([
    readFile(resolveWasm(treeWasmAsset)),
    readFile(resolveWasm(bashWasmAsset)),
    readFile(resolveWasm(psWasmAsset)),
  ]).then(
    ([tree, bash, ps]) => ({ tree, bash, ps }) as const,
    (error) => ({ error }) as const,
  )

let parserAssetBytes = loadParserAssets()

const getParserAssets = async () => {
  let assets = await parserAssetBytes
  if (!("error" in assets)) return assets

  // A dev build may have briefly removed the generated directory while this
  // process was starting. Retry from disk on demand rather than permanently
  // poisoning every shell call for the lifetime of the sidecar.
  parserAssetBytes = loadParserAssets()
  assets = await parserAssetBytes
  if ("error" in assets) throw assets.error
  return assets
}

function parts(node: Node) {
  const out: Part[] = []
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (!child) continue
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const item = child.child(j)
        if (!item || item.type === "command_argument_sep" || item.type === "redirection") continue
        out.push({ type: item.type, text: item.text })
      }
      continue
    }
    if (
      child.type !== "command_name" &&
      child.type !== "command_name_expr" &&
      child.type !== "word" &&
      child.type !== "string" &&
      child.type !== "raw_string" &&
      child.type !== "concatenation"
    ) {
      continue
    }
    out.push({ type: child.type, text: child.text })
  }
  return out
}

function source(node: Node) {
  return (node.parent?.type === "redirected_statement" ? node.parent.text : node.text).trim()
}

function commands(node: Node) {
  return node.descendantsOfType("command").filter((child): child is Node => Boolean(child))
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

function home(text: string) {
  if (text === "~") return os.homedir()
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2))
  return text
}

function envValue(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function auto(key: string, cwd: string, shell: string) {
  const name = key.toUpperCase()
  if (name === "HOME") return os.homedir()
  if (name === "PWD") return cwd
  if (name === "PSHOME") return path.dirname(shell)
}

function expand(text: string, cwd: string, shell: string) {
  const out = unquote(text)
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$(HOME|PWD|PSHOME)(?=$|[\\/])/gi, (_, key: string) => auto(key, cwd, shell) || "")
  return home(out)
}

function provider(text: string) {
  const match = text.match(/^([A-Za-z]+)::(.*)$/)
  if (match) {
    if (match[1].toLowerCase() !== "filesystem") return
    return match[2]
  }
  const prefix = text.match(/^([A-Za-z]+):(.*)$/)
  if (!prefix) return text
  if (prefix[1].length === 1) return text
  return
}

function dynamic(text: string, ps: boolean) {
  if (text.startsWith("(") || text.startsWith("@(")) return true
  if (text.includes("$(") || text.includes("${") || text.includes("`")) return true
  if (ps) return /\$(?!env:)/i.test(text)
  return text.includes("$")
}

function prefix(text: string) {
  const match = /[?*[]/.exec(text)
  if (!match) return text
  if (match.index === 0) return
  return text.slice(0, match.index)
}

function pathArgs(list: Part[], ps: boolean, cmd = false) {
  if (!ps) {
    return list
      .slice(1)
      .filter(
        (item) =>
          !item.text.startsWith("-") &&
          !(cmd && item.text.startsWith("/")) &&
          !(list[0]?.text === "chmod" && item.text.startsWith("+")),
      )
      .map((item) => item.text)
  }

  const out: string[] = []
  let want = false
  for (const item of list.slice(1)) {
    if (want) {
      out.push(item.text)
      want = false
      continue
    }
    if (item.type === "command_parameter") {
      const flag = item.text.toLowerCase()
      if (SWITCHES.has(flag)) continue
      want = FLAGS.has(flag)
      continue
    }
    out.push(item.text)
  }
  return out
}

function preview(text: string) {
  if (text.length <= MAX_METADATA_LENGTH) return text
  return "...\n\n" + text.slice(-MAX_METADATA_LENGTH)
}

function tail(text: string, maxLines: number, maxBytes: number) {
  const lines = text.split("\n")
  if (lines.length <= maxLines && Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return {
      text,
      cut: false,
    }
  }

  const out: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const size = Buffer.byteLength(lines[i], "utf-8") + (out.length > 0 ? 1 : 0)
    if (bytes + size > maxBytes) {
      if (out.length === 0) {
        const buf = Buffer.from(lines[i], "utf-8")
        let start = buf.length - maxBytes
        if (start < 0) start = 0
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
        out.unshift(buf.subarray(start).toString("utf-8"))
      }
      break
    }
    out.unshift(lines[i])
    bytes += size
  }
  return {
    text: out.join("\n"),
    cut: true,
  }
}

const parse = Effect.fn("ShellTool.parse")(function* (command: string, ps: boolean) {
  const tree = yield* Effect.promise(() => parser().then((p) => (ps ? p.ps : p.bash).parse(command)))
  if (!tree) throw new Error("Failed to parse command")
  return tree
})

const escapeXML = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

type BackgroundMeta = {
  jobId: string
  command: string
  logPath: string
  notify: boolean
  timeoutMs?: number
}

function renderRunning(meta: BackgroundMeta) {
  return [
    `<background_shell job="${meta.jobId}" state="running">`,
    `<summary>Background command started: ${escapeXML(meta.command)}</summary>`,
    `<command>${escapeXML(meta.command)}</command>`,
    meta.notify ? "You will be notified when it finishes." : "Notify is off; check on it with the `background` tool.",
    `Use the \`background\` tool with id \`${meta.jobId}\` to: status, read, wait, send, kill.`,
    `Full output streams to: ${meta.logPath}`,
    "</background_shell>",
  ].join("\n")
}

function renderCompleted(meta: BackgroundMeta, preview: string, exit: number | null) {
  return [
    `<background_shell job="${meta.jobId}" state="completed" exit="${exit ?? 0}">`,
    `<summary>Background command completed: ${escapeXML(meta.command)}</summary>`,
    `<command>${escapeXML(meta.command)}</command>`,
    "<preview>",
    preview || "(no output)",
    "</preview>",
    `Full output: ${meta.logPath}`,
    "</background_shell>",
  ].join("\n")
}

function renderError(meta: BackgroundMeta, error: string, preview: string, exit: number | null) {
  return [
    `<background_shell job="${meta.jobId}" state="error" exit="${exit ?? 1}">`,
    `<summary>Background command failed: ${escapeXML(meta.command)}</summary>`,
    `<command>${escapeXML(meta.command)}</command>`,
    `<error>${error}</error>`,
    "<preview>",
    preview || "(no output)",
    "</preview>",
    `Full output: ${meta.logPath}`,
    "</background_shell>",
  ].join("\n")
}

function renderTimeout(meta: BackgroundMeta, preview: string) {
  return [
    `<background_shell job="${meta.jobId}" state="cancelled" reason="timeout">`,
    `<summary>Background command timed out after ${meta.timeoutMs} ms: ${escapeXML(meta.command)}</summary>`,
    `<command>${escapeXML(meta.command)}</command>`,
    `<error>Killed after exceeding the explicit timeout of ${meta.timeoutMs} ms.</error>`,
    "<preview>",
    preview || "(no output)",
    "</preview>",
    `Full output: ${meta.logPath}`,
    "</background_shell>",
  ].join("\n")
}

const ask = Effect.fn("ShellTool.ask")(function* (ctx: Tool.Context, scan: Scan, input: { command: string }) {
  if (scan.dirs.size > 0) {
    const directories = Array.from(scan.dirs)
    const globs = directories.map((dir) => {
      if (process.platform === "win32") return FSUtil.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {
        command: input.command,
        directories,
        patterns: globs,
      },
    })
  }

  if (scan.patterns.size === 0) return
  yield* ctx.ask({
    permission: ShellID.ToolID,
    patterns: Array.from(scan.patterns),
    always: Array.from(scan.always),
    metadata: {
      command: input.command,
    },
  })
})

const parser = lazy(async () => {
  try {
    const { Parser } = await import("web-tree-sitter")
    const assets = await getParserAssets()
    await Parser.init({ wasmBinary: assets.tree } as any)
    const [bashLanguage, psLanguage] = await Promise.all([Language.load(assets.bash), Language.load(assets.ps)])
    const bash = new Parser()
    bash.setLanguage(bashLanguage)
    const ps = new Parser()
    ps.setLanguage(psLanguage)
    return { bash, ps }
  } catch (error) {
    // `lazy()` normally memoizes rejected promises forever. Parser asset
    // failures are recoverable in dev once the build finishes, so let the next
    // invocation make a fresh initialization attempt.
    parser.reset()
    throw error
  }
})

export const ShellTool = Tool.define(
  ShellID.ToolID,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const spawner = yield* ChildProcessSpawner
    const fs = yield* FSUtil.Service
    const trunc = yield* Truncate.Service
    const plugin = yield* Plugin.Service
    const flags = yield* RuntimeFlags.Service
    const background = yield* BackgroundJob.Service
    const snapshot = yield* Snapshot.Service
    const jobs = yield* ShellJobs.Service
    const scope = yield* Scope.Scope
    const defaultTimeoutMs = flags.bashDefaultTimeoutMs ?? 2 * 60 * 1000

    const cygpath = Effect.fn("ShellTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      const file = lines[0]?.trim()
      if (!file) return
      return FSUtil.normalizePath(file)
    })

    const resolvePath = Effect.fn("ShellTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && FSUtil.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return file
        }
        return FSUtil.normalizePath(path.resolve(root, FSUtil.windowsPath(text)))
      }
      return path.resolve(root, text)
    })

    const argPath = Effect.fn("ShellTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    const collect = Effect.fn("ShellTool.collect")(function* (
      root: Node,
      cwd: string,
      ps: boolean,
      shell: string,
      instance: InstanceContext,
    ) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
      }
      const shellKind = ShellID.toKind(Shell.name(shell))

      for (const node of commands(root)) {
        const command = parts(node)
        const tokens = command.map((item) => item.text)
        const cmd = ps || shellKind === "cmd" ? tokens[0]?.toLowerCase() : tokens[0]

        if (cmd && (FILES.has(cmd) || (shellKind === "cmd" && CMD_FILES.has(cmd)))) {
          for (const arg of pathArgs(command, ps, shellKind === "cmd")) {
            const resolved = yield* argPath(arg, cwd, ps, shell)
            yield* Effect.logInfo("resolved path", { arg, resolved })
            if (!resolved || containsPath(resolved, instance)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        if (tokens.length && (!cmd || !CWD.has(cmd))) {
          scan.patterns.add(source(node))
          scan.always.add(BashArity.prefix(tokens).join(" ") + " *")
        }
      }

      return scan
    })

    const shellEnv = Effect.fn("ShellTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      return userChildEnvironment(process.env, extra.env)
    })

    const run = Effect.fn("ShellTool.run")(function* (
      input: {
        shell: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
      },
      ctx: Tool.Context,
    ) {
      const limits = yield* trunc.limits()
      const window = makeChunkWindow(limits.maxBytes * 2)
      let full = ""
      let fullNewlines = 0
      let last = ""
      let file = ""
      let spill: Truncate.Writer | undefined
      let timelineOutput = false
      let cut = false
      let expired = false
      let aborted = false
      const queuedAt = Date.now()
      let startedAt = queuedAt

      const closeSpill = Effect.fnUntraced(function* () {
        const current = spill
        if (!current) return
        spill = undefined
        yield* current.close
        timelineOutput = current.timelineHealthy()
        if (!current.healthy()) file = ""
      })

      yield* ctx.metadata({
        metadata: {
          output: "",
          timeout: input.timeout,
          queueStartedAt: queuedAt,
        },
      })

      // Bound the number of concurrently RUNNING foreground commands
      // process-wide (see shell-concurrency.ts): each session fans out
      // parallel shell calls, and unbounded heavy children (tsc, test
      // runners, builds) saturate every core until the sidecar event loop and
      // the renderer starve. Queued commands still run; detached background
      // launches (runBackground below) are intentionally NOT gated — they are
      // few, long-lived, and user-visible, so they would squat slots forever.
      const code: number | null = yield* withShellSlot(
        input.command,
        Effect.scoped(
          Effect.gen(function* () {
            startedAt = Date.now()
            yield* ctx.metadata({
              metadata: {
                output: "",
                timeout: input.timeout,
                queueStartedAt: queuedAt,
                startedAt,
              },
            })
            yield* Effect.addFinalizer(closeSpill)
            const handle = yield* spawner.spawn(ShellLaunch.command(input.shell, input.command, input.cwd, input.env))

            yield* Effect.forkScoped(
              Stream.runForEach(Stream.decodeText(handle.all), (chunk) => {
                window.push(chunk)
                if (window.cut) cut = true

                last = preview(last + chunk)

                if (spill) {
                  return Effect.gen(function* () {
                    yield* spill!.write(chunk)
                    timelineOutput = spill!.timelineHealthy()
                    yield* ctx.metadata({
                      metadata: {
                        output: last,
                        timeout: input.timeout,
                        queueStartedAt: queuedAt,
                        startedAt,
                      },
                    })
                  })
                } else {
                  full += chunk
                  // Spill before either reservoir bound can discard a byte.
                  // Keep the complete decoded prefix in `full` until its first
                  // durable DB flush succeeds.
                  fullNewlines += (chunk.match(/\n/g) ?? []).length
                  const fullLines = fullNewlines + (full.length > 0 && !full.endsWith("\n") ? 1 : 0)
                  if (Buffer.byteLength(full, "utf-8") > limits.maxBytes || fullLines > limits.maxLines) {
                    return trunc.writer(full, Tool.timelineOwner(ctx)).pipe(
                      Effect.andThen((next) =>
                        Effect.sync(() => {
                          spill = next
                          file = next.outputPath ?? ""
                          timelineOutput = next.timelineHealthy()
                          cut = true
                          full = ""
                          fullNewlines = 0
                        }),
                      ),
                      Effect.andThen(() =>
                        ctx.metadata({
                          metadata: {
                            output: last,
                            timeout: input.timeout,
                            queueStartedAt: queuedAt,
                            startedAt,
                          },
                        }),
                      ),
                    )
                  }
                }

                return ctx.metadata({
                  metadata: {
                    output: last,
                    timeout: input.timeout,
                    queueStartedAt: queuedAt,
                    startedAt,
                  },
                })
              }),
            )

            const abort = Effect.callback<void>((resume) => {
              if (ctx.abort.aborted) return resume(Effect.void)
              const handler = () => resume(Effect.void)
              ctx.abort.addEventListener("abort", handler, { once: true })
              return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
            })

            const timeout = Effect.sleep(`${input.timeout + 100} millis`)

            const exit = yield* Effect.raceAll([
              handle.exitCode.pipe(Effect.map((code) => ({ kind: "exit" as const, code }))),
              abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null }))),
              timeout.pipe(Effect.map(() => ({ kind: "timeout" as const, code: null }))),
            ])

            if (exit.kind === "abort") {
              aborted = true
              yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
            }
            if (exit.kind === "timeout") {
              expired = true
              yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
            }

            return exit.kind === "exit" ? exit.code : null
          }),
        ),
        input.shell,
      ).pipe(Effect.orDie)

      const meta: string[] = []
      if (expired) {
        meta.push(
          `shell tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
        )
      }
      if (aborted) meta.push("User aborted the command")
      const snapshot = window.snapshot()
      if (window.cut || snapshot.totalBytes > limits.maxBytes || snapshot.totalLines > limits.maxLines) cut = true
      if (!file && (cut || snapshot.totalBytes > limits.maxBytes || snapshot.totalLines > limits.maxLines)) {
        // If the complete source is still resident, opportunistically retain it.
        // If streaming retention was unavailable and the bounded reservoir has
        // already cut, return the explicit lossy projection rather than turning
        // a successful command into a Session error.
        if (!snapshot.cut && full) {
          const owner = Tool.timelineOwner(ctx)
          timelineOutput = owner ? yield* trunc.retainTimeline(owner, full) : false
          file = yield* trunc.write(full).pipe(
            Effect.catchDefect((defect) =>
              Effect.logWarning("failed to write optional line-truncated shell archive", {
                defect: String(defect),
              }).pipe(Effect.as("")),
            ),
          )
        }
      }

      const marker = file
         ? `... shell output truncated (original: ${snapshot.totalLines} lines, ${snapshot.totalBytes} bytes; showing beginning + end). Full output saved to ${file}. ${Truncate.archiveRecoveryHint()} ...`
        : timelineOutput
          ? `... shell output truncated (original: ${snapshot.totalLines} lines, ${snapshot.totalBytes} bytes; showing beginning + end). Full output is retained in the durable session timeline; archive recovery is unavailable. ...`
          : `... shell output truncated (original: ${snapshot.totalLines} lines, ${snapshot.totalBytes} bytes; showing beginning + end). Full-output recovery is unavailable. ...`
      let output = projectChunkWindow(window, limits, marker)
      if (!output) output = "(no output)"
      output = ShellHeal.stripAnsi(output)

      if (meta.length > 0) {
        output += "\n\n<shell_metadata>\n" + meta.join("\n") + "\n</shell_metadata>"
      }
      const heal = ShellHeal.hints({
        command: input.command,
        output,
        dialect: ShellLaunch.profile(input.shell).dialect,
        exit: code,
      })
      if (heal) output += "\n\n" + heal
      return {
        title: input.command,
        metadata: {
          output: last || preview(output),
          exit: code,
          truncated: cut,
          ...(cut && timelineOutput ? { timelineOutput: true } : {}),
          timeout: input.timeout,
          queueStartedAt: queuedAt,
          queueDurationMs: Math.max(0, startedAt - queuedAt),
          startedAt,
          endedAt: Date.now(),
          ...(cut && file ? { outputPath: file } : {}),
        },
        output,
      }
    })

    const inject = Effect.fn("ShellTool.injectBackgroundResult")(function* (
      ctx: Tool.Context,
      jobID: string,
      text: string,
    ) {
      const ops = ctx.extra?.promptOps as SessionPromptOps | undefined
      if (!ops) return
      const workerRootMessageID = ctx.extra?.workerRootMessageID
      if (typeof workerRootMessageID !== "string" || workerRootMessageID.length === 0) {
        yield* Effect.logWarning("dropping background shell notification without a launch worker root", {
          sessionID: ctx.sessionID,
          jobID,
        })
        return
      }
      yield* ops
        .prompt({
          sessionID: ctx.sessionID,
          agent: ctx.agent,
          parts: [{ type: "text", synthetic: true, text }],
        }, {
          source: SessionTurnProvenance.Source.BackgroundShellSummary,
          sourceMessageID: MessageID.make(workerRootMessageID),
          ref: jobID,
        })
        .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }))
    })

    const readLogTail = Effect.fn("ShellTool.readLogTail")(function* (logPath: string) {
      const limits = yield* trunc.limits()
      const text = yield* fs.readFileStringSafe(logPath)
      if (!text) return "(no output)"
      return tail(ShellHeal.stripAnsi(text), limits.maxLines, limits.maxBytes).text || "(no output)"
    })

    const runBackground = Effect.fn("ShellTool.runBackground")(function* (
      input: {
        shell: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        jobId: string
        artifactPaths: JobArtifacts.JobArtifactPaths
        artifactMetadata: JobArtifacts.JobArtifactMetadata
        notify: boolean
        timeoutMs?: number
      },
      ctx: Tool.Context,
    ) {
      const limits = yield* trunc.limits()
      const window = makeChunkWindow(limits.maxBytes * 2)
      let last = ""
      let sink: ReturnType<typeof createWriteStream> | undefined
      let timedOut = false
      let childPid: number | undefined

      const closeSink = Effect.fnUntraced(function* () {
        const stream = sink
        if (!stream) return
        sink = undefined
        if (stream.destroyed || stream.closed) return
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              let settled = false
              const done = () => {
                if (settled) return
                settled = true
                stream.off("close", done)
                stream.off("error", done)
                stream.off("finish", done)
                resolve()
              }
              stream.once("close", done)
              stream.once("error", done)
              stream.once("finish", done)
              stream.end(done)
            }),
        ).pipe(Effect.catch(() => Effect.void))
      })

    const meta: BackgroundMeta = {
      jobId: input.jobId,
      command: input.command,
      logPath: input.artifactPaths.logPath,
      notify: input.notify,
      timeoutMs: input.timeoutMs,
    }

      const previewText = Effect.fnUntraced(function* () {
        const snapshot = window.snapshot()
        const marker = `... background output truncated (original: ${snapshot.totalLines} lines, ${snapshot.totalBytes} bytes; showing beginning + end). Full log: ${input.artifactPaths.logPath}. Use Read with offset/limit to inspect specific sections. ...`
        return projectChunkWindow(window, limits, marker) || "(no output)"
      })

      const code: number | null = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(closeSink)
          sink = createWriteStream(input.artifactPaths.logPath, { flags: "a" })
          const handle = yield* spawner.spawn(
            ShellLaunch.command(
              input.shell,
              input.command,
              input.cwd,
              input.env,
              { stream: "pipe", endOnDone: false },
              {
                forceKillAfter: "3 seconds",
              },
            ),
          )
          const shellDelivery = input.notify
            ? { mode: "completion" as const, ownerSessionID: ctx.sessionID as unknown as string }
            : { mode: "none" as const }
          yield* jobs.register({
            id: input.jobId,
            handle,
            command: input.command,
            shell: input.shell,
            cwd: input.cwd,
            env: input.env,
            logPath: input.artifactPaths.logPath,
            metaPath: input.artifactPaths.metaPath,
            notify: input.notify,
            timeoutMs: input.timeoutMs,
            kind: "shell",
            delivery: shellDelivery,
            startedAt: Date.now(),
          } as any)
          yield* Effect.addFinalizer(() => jobs.remove(input.jobId).pipe(Effect.ignore))
          childPid = typeof handle.pid === "number" ? handle.pid : undefined
          if (childPid !== undefined) {
            yield* JobArtifacts.writeJobArtifactMetadata(fs, input.artifactPaths, { ...input.artifactMetadata, childPid }).pipe(Effect.ignore)
          }

          yield* Effect.forkScoped(
            Stream.runForEach(Stream.decodeText(handle.all), (chunk) => {
              window.push(chunk)
              last = preview(last + chunk)
              sink?.write(chunk)
              return Effect.void
            }),
          )

          const exit = yield* input.timeoutMs !== undefined
            ? Effect.raceAll([
                handle.exitCode.pipe(Effect.map((code) => ({ kind: "exit" as const, code }))),
                Effect.sleep(`${input.timeoutMs + 100} millis`).pipe(
                  Effect.map(() => ({ kind: "timeout" as const, code: null })),
                ),
              ])
            : handle.exitCode.pipe(Effect.map((code) => ({ kind: "exit" as const, code })))

          if (exit.kind === "timeout") {
            timedOut = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
            if (input.notify) {
              yield* inject(ctx, input.jobId, renderTimeout(meta, yield* previewText()))
            }
            yield* background.cancel(input.jobId).pipe(Effect.ignore)
          }
          return exit.code
        }),
      ).pipe(Effect.orDie)

      let receiptWritten = false
      const settleArtifacts = Effect.fn("ShellTool.settleArtifacts")(function* (terminal: { status: "completed" | "error" | "cancelled"; at: number; exitCode?: number }) {
        receiptWritten = true
        yield* Effect.acquireUseRelease(
          JobArtifacts.acquireJobArtifactLease(input.jobId),
          () => JobArtifacts.finalizeJobArtifacts(fs, input.artifactPaths, input.artifactMetadata, terminal),
          (lease) => Effect.promise(() => lease.release()).pipe(Effect.ignore),
        ).pipe(Effect.ignore)
      })

      return yield* Effect.ensuring(
        Effect.gen(function* () {
          if (timedOut) {
            yield* settleArtifacts({ status: "cancelled", at: Date.now() })
            return yield* previewText()
          }
          if (code !== 0) {
            yield* settleArtifacts({ status: "error", at: Date.now(), exitCode: code ?? undefined })
            return yield* Effect.fail(new Error(`Command exited with code ${code}`))
          }
          yield* settleArtifacts({ status: "completed", at: Date.now(), exitCode: code ?? 0 })
          return yield* previewText()
        }),
        Effect.suspend(() => (receiptWritten ? Effect.void : settleArtifacts({ status: "cancelled", at: Date.now() }))),
      )
    })

    const pollUntilRegistered = Effect.fn("ShellTool.pollUntilRegistered")(function* (jobId: string) {
      let waited = 0
      while (waited < 2000) {
        const entry = yield* jobs.get(jobId)
        if (entry) return
        const info = yield* background.get(jobId)
        if (info && info.status !== "running") return
        yield* Effect.sleep("10 millis")
        waited += 10
      }
    })

    const notify = Effect.fn("ShellTool.notifyBackgroundResult")(function* (
      input: {
        jobId: string
        command: string
        logPath: string
        notify: boolean
        shell: string
      },
      ctx: Tool.Context,
    ) {
      if (!ctx.extra?.promptOps) return
      const meta: BackgroundMeta = {
        jobId: input.jobId,
        command: input.command,
        logPath: input.logPath,
        notify: input.notify,
      }
      yield* background.wait({ id: input.jobId }).pipe(
        Effect.flatMap((result) => {
          if (result.info?.status === "completed") {
            return inject(ctx, input.jobId, renderCompleted(meta, result.info.output ?? "", 0))
          }
          if (result.info?.status === "error") {
            return readLogTail(input.logPath).pipe(
              Effect.map((preview) => {
                const heal = ShellHeal.hints({
                  command: input.command,
                  output: preview,
                  dialect: ShellLaunch.profile(input.shell).dialect,
                  exit: null,
                })
                return heal ? preview + "\n\n" + heal : preview
              }),
              Effect.flatMap((preview) =>
                inject(ctx, input.jobId, renderError(meta, result.info?.error ?? "Command failed", preview, null)),
              ),
            )
          }
          return Effect.void
        }),
        Effect.forkIn(scope, { startImmediately: true }),
      )
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const shell = Shell.acceptable(cfg.shell)
        const name = Shell.name(shell)
        const limits = yield* trunc.limits()
        const prompt = ShellPrompt.render(shell, process.platform, limits, defaultTimeoutMs)
        yield* Effect.logInfo("shell tool using shell", { shell })

        return {
          description: prompt.description,
          parameters: prompt.parameters,
          execute: (params: Parameters, ctx: Tool.Context) =>
            Effect.gen(function* () {
              const instanceCtx = yield* InstanceState.context
              // Guidance is advisory and only for a real model-facing capability
              // graph. Never translate a script, run a second tool, change cwd,
              // borrow credentials, or interfere with explicit shell fallback.
              if (!params.forceShell && !params.background && !params.id &&
                  (!params.workdir || params.workdir === instanceCtx.directory) &&
                  ctx.captureCapabilities && ctx.permissionRuleset) {
                const route = shellGitRoute(params.command, ShellLaunch.profile(shell).dialect, {
                  atWorktreeRoot: instanceCtx.directory === instanceCtx.worktree && instanceCtx.worktree !== "/",
                })
                 if (route && (yield* canRecommendNative(ctx, route.tool))) return shellGitGuidance(route)
                const dockerRoute = shellDockerRoute(params.command, ShellLaunch.profile(shell).dialect)
                if (dockerRoute && (yield* canRecommendNative(ctx, dockerRoute.tool))) return shellDockerGuidance(dockerRoute)
              }
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, instanceCtx.directory, shell)
                : instanceCtx.directory
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
              }
              const timeout = params.timeout ?? defaultTimeoutMs
              const ps = Shell.ps(shell)
              // Validate the exact execution contract before asking for
              // permission. This prevents an unsupported compatibility form
              // (notably an expanding Bash heredoc on PowerShell) from prompting
              // the user for a command that the launcher will deterministically
              // refuse. Permission patterns still describe the source command.
              ShellLaunch.plan(shell, params.command)
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const tree = yield* Effect.acquireRelease(parse(params.command, ps), (tree) =>
                    Effect.sync(() => tree.delete()),
                  )
                  const safetyKind = ps ? "powershell" : ShellID.toKind(name) === "cmd" ? "cmd" : "bash"
                  for (const node of commands(tree.rootNode)) {
                    const reason = catastrophicDeleteReason(
                      parts(node).map((item) => item.text),
                      { kind: safetyKind, home: os.homedir(), cwd },
                    )
                    if (reason) throw new Error(reason)
                  }
                  const scan = yield* collect(tree.rootNode, cwd, ps, shell, instanceCtx)
                  if (!containsPath(cwd, instanceCtx)) scan.dirs.add(cwd)
                  yield* ask(ctx, scan, params)
                }),
              )

              const env = yield* shellEnv(ctx, cwd)
              // shell.env is the authoritative child environment. cmd.exe can
              // silently treat an inherited >8191-character value as empty when
              // authored source expands %NAME%; refuse that transport before
              // creating a background job or spawning the foreground process.
              Shell.validateInvocationEnvironment(shell, params.command, env)

              if (params.background === true) {
                const jobId = params.id ?? Identifier.ascending("job")
                if (params.id && !/^[A-Za-z0-9_-]+$/.test(params.id)) {
                  throw new Error(`Invalid job id: ${params.id}. Must match ^[A-Za-z0-9_-]+$ (letters, digits, _ and -).`)
                }
                const registered = params.id ? yield* background.get(params.id) : undefined
                if (registered) {
                  throw new Error(`job id "${params.id}" is already in use`)
                }
                const wantsNotify = params.notify ?? true
                const timeoutMs = params.timeout
                const startedAt = Date.now()
                const metadata: Record<string, unknown> = {
                  background: true,
                  jobId,
                  kind: "shell",
                  delivery: wantsNotify ? { mode: "completion", ownerSessionID: ctx.sessionID } : { mode: "none" },
                  startedAt,
                  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                  ownerSessionID: String(ctx.sessionID),
                  processId: process.pid,
                }

                const artifacts = yield* Effect.acquireUseRelease(
                  JobArtifacts.acquireJobArtifactLease(jobId),
                  () =>
                    JobArtifacts.prepareJobArtifacts(fs, jobId, {
                        command: params.command,
                        shell,
                        cwd,
                        startedAt,
                        notify: wantsNotify,
                        kind: "shell",
                        delivery: metadata.delivery,
                        ownerSessionID: metadata.ownerSessionID,
                        processId: metadata.processId,
                        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                      }),
                  (lease) => Effect.promise(() => lease.release()).pipe(Effect.ignore),
                )
                const launched: Record<string, unknown> = {
                  ...metadata,
                  logPath: artifacts.paths.logPath,
                  notify: wantsNotify,
                }
                let admitted = false
                try {
                  yield* background.start({
                    id: jobId,
                    type: "shell",
                    title: params.command,
                    metadata: launched,
                    run: snapshot.withMutation(
                      withBackgroundProcessSlot(
                        runBackground(
                          {
                            shell,
                            command: params.command,
                            cwd,
                            env,
                            jobId,
                            artifactPaths: artifacts.paths,
                            artifactMetadata: artifacts.metadata,
                            notify: wantsNotify,
                            timeoutMs,
                          },
                          ctx,
                        ),
                      ),
                      "tool:shell:background",
                    ),
                  })
                  admitted = true
                } finally {
                  if (!admitted) {
                    yield* JobArtifacts.finalizeJobArtifacts(fs, artifacts.paths, artifacts.metadata, { status: "cancelled", at: Date.now() }).pipe(Effect.ignore)
                  }
                }
                const prepared = { launched, logPath: artifacts.paths.logPath }
                // The run effect (forked by start) registers the handle in
                // ShellJobs; wait briefly so the manager tool's kill/send can
                // resolve the handle without racing the launch. If the process
                // dies before registration (spawn failure), settle quickly.
                yield* pollUntilRegistered(jobId)
                if (wantsNotify)
                  yield* notify({ jobId, command: params.command, logPath: prepared.logPath, notify: wantsNotify, shell }, ctx)

                return {
                  title: params.command,
                  metadata: prepared.launched,
                  output: renderRunning({ jobId, command: params.command, logPath: prepared.logPath, notify: wantsNotify, timeoutMs }),
                }
              }

              return yield* run(
                {
                  shell,
                  command: params.command,
                  cwd,
                  env,
                  timeout,
                },
                ctx,
              )
            }).pipe(Effect.orDie),
        }
      })
  }),
)
