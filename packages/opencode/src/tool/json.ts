import path from "path"
import fs from "node:fs/promises"
import { Effect } from "effect"
import { createTwoFilesPatch } from "diff"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { JsonEngine } from "@/json/engine"
import { assertExternalDirectoryEffect, resolvePermissionPath } from "./external-directory"
import { trimDiff } from "./edit"
import { atomicWrite } from "./edit/commit"
import { withLock } from "./file-lock"
import * as Tool from "./tool"
import DESCRIPTION from "./json.txt"

export const Parameters = JsonEngine.Parameters

type JsonInput = {
  readonly raw: Buffer
  readonly source: string
  readonly abs: string
  readonly rel: string
  readonly requested?: string
}

const readJsonInput = Effect.fn("JsonTool.readInput")(function* (
  ctx: Tool.Context,
  instance: { directory: string; worktree: string },
  filePath: string | undefined,
  jsonText: string | undefined,
  maxBytes: number,
) {
  if (jsonText !== undefined) {
    const raw = Buffer.from(jsonText, "utf8")
    if (raw.length > maxBytes) throw new Error(`JSON text exceeds maxBytes (${raw.length} > ${maxBytes})`)
    return { raw, source: "jsonText", abs: "", rel: "" } satisfies JsonInput
  }
  if (!filePath) throw new Error("Either filePath or jsonText is required")
  const abs = path.resolve(instance.directory, FSUtil.windowsPath(filePath))
  const normalized = yield* Effect.promise(() => resolvePermissionPath(abs))
  const rel = path.relative(instance.worktree, normalized)
  yield* ctx.ask({ permission: "read", patterns: [rel], always: [rel], metadata: { filepath: normalized } })
  yield* assertExternalDirectoryEffect(ctx, normalized, { kind: "file" })
  const stat = yield* Effect.promise(() => fs.stat(normalized))
  if (!stat.isFile()) throw new Error(`Not a file: ${filePath}`)
  if (stat.size > maxBytes) throw new Error(`File exceeds maxBytes (${stat.size} > ${maxBytes}): ${filePath}`)
  const raw = yield* Effect.promise(() => fs.readFile(normalized))
  return {
    raw,
    source: "file",
    abs: normalized,
    rel: rel.split(path.sep).join("/"),
    requested: abs,
  } satisfies JsonInput
})

const writeJson = Effect.fn("JsonTool.write")(function* (
  afs: FSUtil.Interface,
  ctx: Tool.Context,
  input: JsonInput,
  before: Uint8Array,
  after: string | Uint8Array,
  maxBytes: number,
) {
  const beforePreview = typeof after === "string" ? Buffer.from(before).toString("utf8") : Buffer.from(before).toString("base64").slice(0, 64)
  const afterPreview =
    typeof after === "string" ? after : Buffer.from(after).toString("base64").slice(0, 64)
  yield* ctx.ask({
    permission: "edit",
    patterns: [input.rel],
    always: [input.rel],
    metadata: {
      filepath: input.abs,
      diff: trimDiff(createTwoFilesPatch(input.rel, input.rel, beforePreview, afterPreview)),
    },
  })
  yield* withLock(input.abs, Effect.gen(function* () {
    const conflict = () => new Error(`JSON file ${input.rel} changed while approval was pending. Nothing was written; re-read and reissue the operation.`)
    if (ctx.abort.aborted) throw new Error("JSON write cancelled before commit; nothing was written.")
    const canonical = yield* Effect.promise(() => resolvePermissionPath(input.requested ?? input.abs))
    if (path.relative(input.abs, canonical) !== "") throw conflict()
    const stat = yield* Effect.promise(() => fs.stat(input.abs).catch(() => undefined))
    if (!stat?.isFile() || stat.size > maxBytes || stat.size !== before.byteLength) throw conflict()
    const latest = yield* Effect.promise(() => fs.readFile(input.abs))
    if (!latest.equals(Buffer.from(before))) throw conflict()
    if (ctx.abort.aborted) throw new Error("JSON write cancelled before commit; nothing was written.")
    yield* atomicWrite(afs, input.abs, after)
  }))
})

export const JsonTool = Tool.define<typeof Parameters, JsonEngine.Metadata, FSUtil.Service>(
  "json",
  Effect.gen(function* () {
    const afs = yield* FSUtil.Service
    return {
      exposure: "lazy" as const,
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params, ctx) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const currentLimits = JsonEngine.limits(params)
          const input = yield* readJsonInput(
            ctx,
            instance,
            params.filePath,
            params.jsonText,
            currentLimits.maxBytes,
          )
          const source = input.rel || input.source
          const document: JsonEngine.Document = {
            raw: input.raw,
            source,
            fileHint: params.filePath,
            writable: Boolean(input.abs),
          }

          const compare =
            (params.mode ?? "scaffold") === "diff"
              ? yield* readJsonInput(
                  ctx,
                  instance,
                  params.compareFilePath,
                  params.compareJsonText,
                  currentLimits.maxBytes,
                )
              : undefined
          const compareDocument: JsonEngine.Document | undefined = compare
            ? {
                raw: compare.raw,
                source: compare.rel || compare.source,
                fileHint: params.compareFilePath,
                writable: false,
              }
            : undefined

          const result = JsonEngine.execute(params, document, compareDocument)
          if (result.write && input.abs) {
            yield* writeJson(afs, ctx, input, input.raw, result.write.content, currentLimits.maxBytes)
          }
          const { write: _write, ...toolResult } = result
          return toolResult
        }).pipe(Effect.orDie),
    }
  }),
)

export * as JsonToolModule from "./json"
