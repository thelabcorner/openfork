import path from "path"
import fs from "node:fs/promises"
import { Effect } from "effect"
import { InstanceState } from "@/effect/instance-state"
import type * as Tool from "./tool"
import { containsPath } from "../project/instance-context"
import { FSUtil } from "@opencode-ai/core/fs-util"

type Kind = "file" | "directory"

type Options = {
  bypass?: boolean
  kind?: Kind
}

/** Canonical permission identity, including missing descendants of existing links. */
export async function resolvePermissionPath(target: string): Promise<string> {
  let current = path.resolve(FSUtil.windowsPath(target))
  const suffix: string[] = []
  for (;;) {
    try {
      return path.resolve(await fs.realpath(current), ...suffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      // A dangling link is not an ordinary missing destination. In particular,
      // do not infer permission from its lexical parent and follow it on write.
      const entry = await fs.lstat(current).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return undefined
        throw cause
      })
      if (entry?.isSymbolicLink()) throw new Error(`Cannot resolve dangling link: ${current}`)
      const parent = path.dirname(current)
      if (parent === current) throw error
      suffix.unshift(path.basename(current))
      current = parent
    }
  }
}

export const assertExternalDirectoryEffect = Effect.fn("Tool.assertExternalDirectory")(function* (
  ctx: Tool.Context,
  target?: string,
  options?: Options,
) {
  if (!target) return false

  if (options?.bypass) return false

  const ins = yield* InstanceState.context
  const full = yield* Effect.promise(() => resolvePermissionPath(path.resolve(ins.directory, FSUtil.windowsPath(target))))
  const canonical = yield* Effect.promise(async () => ({
    ...ins,
    directory: await resolvePermissionPath(ins.directory),
    worktree: ins.worktree === "/" ? "/" : await resolvePermissionPath(ins.worktree),
  }))
  if (containsPath(full, canonical)) return false

  const kind = options?.kind ?? "file"
  const dir = kind === "directory" ? full : path.dirname(full)
  const glob =
    process.platform === "win32"
      ? FSUtil.normalizePathPattern(path.join(dir, "*"))
      : path.join(dir, "*").replaceAll("\\", "/")

  yield* ctx.ask({
    permission: "external_directory",
    patterns: [glob],
    always: [glob],
    metadata: {
      filepath: full,
      parentDir: dir,
    },
  })
  return true
})

export async function assertExternalDirectory(ctx: Tool.Context, target?: string, options?: Options) {
  return Effect.runPromise(assertExternalDirectoryEffect(ctx, target, options))
}
