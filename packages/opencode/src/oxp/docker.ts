export * as OxpDocker from "./docker"

import path from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { DockerTyped } from "@/docker/typed"
import { DockerProcess } from "@/docker/process"
import { ExchangeError } from "@/exchange/error"
import { OxpAuthority } from "./authority"
import { OxpError } from "./error"
import { OxpRoot } from "./root"
import { OxpSchema } from "./schema"
import { OxpResult } from "./result"

export const Parameters = Schema.Struct({
  rootID: OxpSchema.RootID.annotate({ description: "Approved root containing the Compose project. Local daemon access requires read AND process grants." }),
  ...DockerTyped.Parameters.fields,
})
export type Input = Schema.Schema.Type<typeof Parameters>

export interface Interface {
  readonly execute: (input: Input, signal?: AbortSignal) => Effect.Effect<OxpResult.CapabilityResult, OxpError.Error>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/OxpDocker") {}
export const use = serviceUse(Service)

function mapError(error: ExchangeError.Error | OxpError.Error): OxpError.Error {
  if (OxpError.isError(error)) return error
  const detail = OxpError.boundDetail(error.detail)
  if (error instanceof ExchangeError.InvalidArgument) return new OxpError.InvalidArgument({ detail })
  if (error instanceof ExchangeError.PathEscape) return new OxpError.PathEscape({ detail })
  if (error instanceof ExchangeError.AuthorityDenied) return new OxpError.AuthDenied({ detail })
  if (error instanceof ExchangeError.NotFound) return new OxpError.NotFound({ detail })
  if (error instanceof ExchangeError.Conflict) return new OxpError.Conflict({ detail })
  if (error instanceof ExchangeError.Cancelled) return new OxpError.Cancelled({ detail })
  return new OxpError.DependencyUnavailable({ detail })
}

/** Keep the transport's actual admission and result projection testable with a fixture runner. */
export function make(
  authority: OxpAuthority.Interface,
  roots: OxpRoot.Interface,
  runDocker: (input: DockerTyped.RunInput) => Effect.Effect<DockerTyped.RunResult, ExchangeError.Error>,
): Interface {
  const execute = Effect.fn("OxpDocker.execute")(function* (input: Input, signal?: AbortSignal) {
    if (signal?.aborted) return yield* new OxpError.Cancelled({ detail: "Docker operation was cancelled" })
    const { rootID, ...params } = input
    if (params.workdir && (path.isAbsolute(params.workdir) || params.workdir.split(/[\\/]/).includes(".."))) {
      return yield* new OxpError.PathEscape({ detail: "Docker workdir must be relative to the approved root" })
    }
    const read = yield* authority.authorize({ plane: "augmentation", operation: "docker.read", phase: "read", rootID, path: params.workdir === "." ? undefined : params.workdir })
    const proc = yield* authority.authorize({ plane: "augmentation", operation: "process", phase: "control", rootID, path: params.workdir === "." ? undefined : params.workdir })
    if (!read.root || !proc.root) return yield* new OxpError.RootRequired({ detail: "Docker requires an approved root" })
    const root = read.root
    const revalidate = (phase: "read" | "egress") => Effect.gen(function* () {
      if (signal?.aborted) return yield* new OxpError.Cancelled({ detail: "Docker operation was cancelled" })
      const r = yield* authority.revalidate(read, phase)
      const p = yield* authority.revalidate(proc, phase === "egress" ? "egress" : "control")
      const same = (a: OxpAuthority.Admission) => a.root?.root.id === root.root.id && a.root.canonicalPath === root.canonicalPath && ("path" in a.root ? a.root.path : a.root.canonicalPath) === ("path" in root ? root.path : root.canonicalPath)
      if (!same(r) || !same(p)) return yield* new OxpError.AuthRevoked({ detail: "Docker root changed during observation" })
    })
    const result = yield* DockerTyped.execute(params, {
      rootPath: root.canonicalPath,
      run: (command) => revalidate("read").pipe(Effect.flatMap(() => runDocker(command))),
      revalidate,
      virtualize: (absolute) => roots.toVirtualPath(root.root, absolute),
    }, signal).pipe(Effect.mapError(mapError))
    yield* revalidate("egress")
    return {
      title: result.title,
      output: result.output,
      structured: DockerTyped.codeValue(result),
      metadata: { ...result.metadata, rootID, authority: "read+process" },
      mutation: result.mutation,
    } satisfies OxpResult.CapabilityResult
  })
  return Service.of({ execute })
}

const layer = Layer.effect(Service, Effect.gen(function* () {
  const authority = yield* OxpAuthority.Service
  const roots = yield* OxpRoot.Service
  const runner = yield* DockerProcess.Service
  return make(authority, roots, runner.run)
}))
export const node = makeGlobalNode({ service: Service, layer, deps: [OxpAuthority.node, OxpRoot.node, DockerProcess.node] })
