import { Effect, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { DockerProcess } from "@/docker/process"
import { DockerTyped } from "@/docker/typed"
import * as Tool from "./tool"
import DESCRIPTION from "./docker.txt"

export const Parameters = DockerTyped.Parameters
export type Metadata = DockerTyped.Result["metadata"]

export const DockerTool = Tool.define<typeof Parameters, Metadata, DockerProcess.Service>(
  "docker",
  Effect.gen(function* () {
    const process = yield* DockerProcess.Service
    return {
      exposure: "lazy" as const,
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const root = instance.worktree === "/" ? instance.directory : instance.worktree
          yield* ctx.ask({
            permission: "docker",
            patterns: [`docker:read:${params.action}`],
            always: [`docker:read:${params.action}`],
            metadata: {
              action: params.action,
              workdir: params.workdir ?? ".",
              ...(params.project ? { project: params.project } : {}),
              ...(params.service ? { service: params.service } : {}),
              ...(params.container ? { container: params.container } : {}),
              ...(params.context ? { context: params.context } : {}),
              ...(params.operation ? { operation: params.operation } : {}),
            },
          })
          const result = yield* DockerTyped.execute(
            params,
            {
              rootPath: root,
              run: process.run,
              revalidate: () => Effect.void,
            },
            ctx.abort,
          )
          return { ...result, data: DockerTyped.codeValue(result) }
        }).pipe(Effect.orDie),
    }
  }),
)

export * as Docker from "./docker"
