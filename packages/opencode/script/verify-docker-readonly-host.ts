/**
 * Explicitly invoked developer smoke test, not part of ordinary CI.
 * Uses the source runtime's real Docker process layer. Does not mutate the
 * daemon or display raw Docker/context/config data. Run from the package with
 * an explicit approved local workspace path argument.
 */
import path from "node:path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { DockerProcess } from "../src/docker/process"
import { DockerTyped } from "../src/docker/typed"

const suppliedRoot = process.argv[2]
if (!suppliedRoot) {
  console.error("Usage: bun script/verify-docker-readonly-host.ts <approved-workspace>")
  process.exit(2)
}
const rootPath = path.resolve(suppliedRoot)
const report = Effect.gen(function* () {
  const runner = yield* DockerProcess.Service
  const result = yield* DockerTyped.execute({ action: "status", timeoutMs: 4000 }, {
    rootPath,
    run: runner.run,
    // Standalone, explicitly invoked local diagnostic, not a Session or an
    // external grant. The production broker has separate authorization.
    revalidate: () => Effect.void,
    virtualize: () => "<approved-root>",
  })
  const { daemonReachable, client, server, compose, projects, projectsUnavailable, complete, transport } = result.metadata
  return {
    status: "observed" as const, daemonReachable, client, server, compose,
    projects, projectsUnavailable, complete, transport, mutation: result.mutation,
  }
}).pipe(
  Effect.match({
    onFailure: (error) => ({ status: "unavailable" as const, kind: error._tag, reason: error.detail }),
    onSuccess: (value) => value,
  }),
  Effect.provide(AppNodeBuilder.build(DockerProcess.node)),
)
const result = await Effect.runPromise(report)
console.log(JSON.stringify(result))
if (result.status !== "observed" || result.daemonReachable !== true) process.exitCode = 1
