export * as DockerProcess from "./process"

import path from "node:path"
import fs from "node:fs/promises"
import { constants } from "node:fs"
import { Context, Effect, Layer } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { AppProcess } from "@opencode-ai/core/process"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { ExchangeError } from "@/exchange/error"
import { dockerChildEnvironment } from "./environment"
import type { RunInput, RunResult } from "./typed"

function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate)
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
}

/** Search only explicitly configured absolute host PATH entries. Do not use
 * implicit Windows current-directory search, PATHEXT, or an application bin
 * fallback. The host-installed PATH and Docker configuration remain trusted. */
export async function resolveDockerExecutable(env: NodeJS.ProcessEnv, cwd: string, scopeRoot = cwd): Promise<string | undefined> {
  const [workspace, directory] = await Promise.all([
    fs.realpath(scopeRoot).catch(() => undefined),
    fs.realpath(cwd).catch(() => undefined),
  ])
  if (!workspace || !directory || !inside(workspace, directory)) return
  const windows = process.platform === "win32"
  const executable = windows ? "docker.exe" : "docker"
  const search = env.PATH ?? env.Path ?? ""
  const seen = new Set<string>()
  for (const entry of search.split(path.delimiter)) {
    if (!path.isAbsolute(entry) || (windows && (/^\\\\/.test(entry) || !/^[a-z]:[\\/]/i.test(entry)))) continue
    try {
      const directory = await fs.realpath(entry)
      if (seen.has(directory) || inside(workspace, directory)) continue
      seen.add(directory)
      const binary = await fs.realpath(path.join(directory, executable))
      if (inside(workspace, binary) || (windows && /^\\\\/.test(binary))) continue
      if (!(await fs.stat(binary)).isFile()) continue
      if (!windows) await fs.access(binary, constants.X_OK)
      return binary
    } catch {
      // PATH commonly includes absent entries. Never fall back to cwd.
    }
  }
}

/** Shared exact-argv subprocess boundary. No user-selected executable or shell. */
export function run(app: AppProcess.Interface, input: RunInput): Effect.Effect<RunResult, ExchangeError.Error> {
  return Effect.gen(function* () {
    if (input.signal?.aborted) return yield* new ExchangeError.Cancelled({ detail: "Docker operation was cancelled" })
    if (input.argv[0] !== "docker") return yield* new ExchangeError.InvalidArgument({ detail: "Docker runner requires the canonical executable" })
    const env = dockerChildEnvironment()
    const binary = yield* Effect.promise(() => resolveDockerExecutable(env, input.cwd, input.scopeRoot))
    if (!binary) return yield* new ExchangeError.DependencyUnavailable({ detail: "docker_cli_unavailable: Docker CLI not found in explicit absolute host PATH entries outside the selected directory" })
    if (input.signal?.aborted) return yield* new ExchangeError.Cancelled({ detail: "Docker operation was cancelled" })
    const cap = Math.max(1, Math.min(input.maxOutputBytes ?? 256 * 1024, 256 * 1024))
    const result = yield* app.run(ChildProcess.make(binary, [...input.argv.slice(1)], {
      cwd: input.cwd, env, extendEnv: false, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    }), {
      maxOutputBytes: cap, maxErrorBytes: cap, combineOutput: input.combineOutput,
      timeout: input.timeoutMs, signal: input.signal,
    }).pipe(Effect.mapError(() => input.signal?.aborted
      ? new ExchangeError.Cancelled({ detail: "Docker operation was cancelled" })
      : new ExchangeError.DependencyUnavailable({ detail: "docker_process_failed: CLI process could not complete within the bounded execution window" })))
    return {
      exitCode: result.exitCode,
      stdout: (input.combineOutput ? result.output ?? result.stdout : result.stdout).toString("utf8"),
      stderr: result.stderr.toString("utf8"),
      truncated: result.stdoutTruncated || result.stderrTruncated || result.outputTruncated === true,
    }
  })
}

export interface Interface {
  readonly run: (input: RunInput) => Effect.Effect<RunResult, ExchangeError.Error>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/DockerProcess") {}
const layer = Layer.effect(Service, Effect.gen(function* () {
  const app = yield* AppProcess.Service
  return Service.of({ run: (input) => run(app, input) })
}))
export const node = makeGlobalNode({ service: Service, layer, deps: [AppProcess.node] })
