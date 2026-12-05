import { describe, expect } from "bun:test"
import path from "path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { FindTool } from "../../src/tool/find"
import { Truncate } from "@/tool/truncate"
import { Agent } from "../../src/agent/agent"
import { Git } from "@/git"
import { Plugin } from "@/plugin"
import { SessionID, MessageID } from "../../src/session/schema"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import type * as Tool from "../../src/tool/tool"

const pluginLayer = Layer.succeed(
  Plugin.Service,
  Plugin.Service.of({
    init: () => Effect.void,
    list: () => Effect.succeed([]),
    trigger: ((_name: unknown, _input: unknown, output: unknown) => Effect.succeed(output)) as Plugin.Interface["trigger"],
    transformChatMessages: (messages) => Effect.succeed(messages),
  }),
)

const toolLayer = Layer.mergeAll(
  LayerNode.compile(LayerNode.group([CrossSpawnSpawner.node, FSUtil.node, Ripgrep.node, Truncate.node, Agent.node, Git.node])),
  pluginLayer,
)
const it = testEffect(toolLayer)

const ctx = {
  sessionID: SessionID.make("ses_find_test"),
  messageID: MessageID.make("msg_find_test"),
  callID: "call_find_test",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
} satisfies Tool.Context

describe("tool.find", () => {
  it.instance("routes glob searches through the file-discovery path", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "a.ts"), "export const a = 1\n"))
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "b.txt"), "hello\n"))
      const info = yield* FindTool
      const find = yield* info.init()
      const result = yield* find.execute({ glob: "*.ts", path: test.directory }, ctx)

      expect(result.metadata.action).toBe("glob")
      expect(result.metadata.delegatedTool).toBe("glob")
      expect(result.metadata.count).toBe(1)
      expect(result.output).toContain(path.join(test.directory, "a.ts"))
      expect(result.output).not.toContain(path.join(test.directory, "b.txt"))
    }),
  )

  it.instance("ignores empty default fields on glob searches", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "a.ts"), "export const a = 1\n"))
      const info = yield* FindTool
      const find = yield* info.init()
      const result = yield* find.execute({ glob: "*.ts", grep: "", path: test.directory, include: "" }, ctx)

      expect(result.metadata.action).toBe("glob")
      expect(result.output).toContain(path.join(test.directory, "a.ts"))
    }),
  )

  it.instance("routes grep searches and supports exact file paths", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const file = path.join(test.directory, "target.ts")
      const sibling = path.join(test.directory, "sibling.ts")
      yield* Effect.promise(() => Bun.write(file, "alpha\nneedle\nomega\n"))
      yield* Effect.promise(() => Bun.write(sibling, "needle sibling\n"))
      const info = yield* FindTool
      const find = yield* info.init()
      const result = yield* find.execute({ grep: "needle", path: file }, ctx)

      expect(result.metadata.action).toBe("grep")
      expect(result.metadata.delegatedTool).toBe("grep")
      expect(result.metadata.matches).toBe(1)
      expect(result.output).toContain(file)
      expect(result.output).not.toContain(sibling)
    }),
  )

  it.instance("accepts equal glob and include filters without silently widening a search", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "target.md"), "needle\n"))
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "other.ts"), "needle\n"))
      const info = yield* FindTool
      const find = yield* info.init()
      const result = yield* find.execute(
        { glob: "*.md", grep: "needle", path: test.directory, include: "*.md" },
        ctx,
      )

      expect(result.metadata.action).toBe("grep")
      expect(result.metadata.delegatedTool).toBe("grep")
      expect(result.output).toContain(path.join(test.directory, "target.md"))
      expect(result.output).not.toContain(path.join(test.directory, "other.ts"))
    }),
  )

  it.instance("supports a glob-filtered literal search and rejects conflicting filter aliases", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "target.ts"), "a.b\naxb\n"))
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "other.md"), "a.b\n"))
      const info = yield* FindTool
      const find = yield* info.init()
      const literal = yield* find.execute({ grep: "a.b", glob: "*.ts", syntax: "literal", path: test.directory }, ctx)
      expect(literal.metadata.matches).toBe(1)
      expect(literal.output).toContain("a.b")
      expect(literal.output).not.toContain("axb")
      expect(literal.output).not.toContain("other.md")
      const regex = yield* find.execute({ grep: "a.b", glob: "*.ts", syntax: "regex", path: test.directory }, ctx)
      expect(regex.metadata.matches).toBe(2)
      const conflict = yield* find.execute({ grep: "a.b", glob: "*.ts", include: "*.md", path: test.directory }, ctx).pipe(Effect.exit)
      expect(conflict._tag).toBe("Failure")
    }),
  )

  it.instance("rejects ambiguous or invalid operation combinations", () =>
    Effect.gen(function* () {
      const info = yield* FindTool
      const find = yield* info.init()
      const neither = yield* find.execute({}, ctx).pipe(Effect.exit)
      const conflict = yield* find.execute({ glob: "*.ts", grep: "needle", include: "*.md" }, ctx).pipe(Effect.exit)
      const syntaxWithGlob = yield* find.execute({ glob: "*.ts", syntax: "regex" }, ctx).pipe(Effect.exit)
      const includeWithGlob = yield* find.execute({ glob: "*.ts", include: "*.ts" }, ctx).pipe(Effect.exit)
      expect(neither._tag).toBe("Failure")
      expect(conflict._tag).toBe("Failure")
      expect(syntaxWithGlob._tag).toBe("Failure")
      expect(includeWithGlob._tag).toBe("Failure")
    }),
  )

  it.instance("paginates native searches and preserves partial coverage with zero returned hits", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const file = path.join(test.directory, "large.txt")
      yield* Effect.promise(() => Bun.write(file, "x".repeat(4 * 1024 * 1024) + "needle\nneedle second\nneedle third\n"))
      const info = yield* FindTool
      const find = yield* info.init()
      const first = yield* find.execute({ grep: "needle", path: file, limit: 1, syntax: "literal" }, ctx)
      expect(first.output).toContain("needle second")
      expect(first.output).toContain("Incomplete search coverage")
      expect(first.metadata).toMatchObject({ nextOffset: 1, hasMore: true, coverageIncomplete: true, complete: false })
      const next = yield* find.execute({ grep: "needle", path: file, limit: 1, offset: 1, syntax: "literal" }, ctx)
      expect(next.output).toContain("needle third")
      expect(next.metadata).toMatchObject({ hasMore: false, coverageIncomplete: true, complete: false })
      const zero = yield* find.execute({ grep: "xneedle", path: file, syntax: "literal" }, ctx)
      expect(zero.output).toContain("Absence is not established")
      expect(zero.output).not.toContain("No files found")
      expect(zero.metadata).toMatchObject({ matches: 0, coverageIncomplete: true, complete: false })
    }),
  )

  it.instance("preserves legacy glob and grep permission keys", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "a.ts"), "needle\n"))
      const permissions: string[] = []
      const next: Tool.Context = {
        ...ctx,
        ask: (request) =>
          Effect.sync(() => {
            permissions.push(request.permission)
          }),
      }
      const info = yield* FindTool
      const find = yield* info.init()

      yield* find.execute({ glob: "*.ts", path: test.directory }, next)
      yield* find.execute({ grep: "needle", path: test.directory, include: "*.ts" }, next)

      expect(permissions).toEqual(["glob", "grep"])
    }),
  )

  it.instance("names both accepted search modes when neither is supplied", () =>
    Effect.gen(function* () {
      const info = yield* FindTool
      const find = yield* info.init()
      const exit = yield* find.execute({}, ctx).pipe(Effect.exit)

      expect(exit._tag).toBe("Failure")
      if (exit._tag !== "Failure") return
      const message = Cause.pretty(exit.cause)
      expect(message).toContain("Accepted fields")
      expect(message).toContain("glob")
      expect(message).toContain("grep")
      expect(message).toContain("`pattern` is not a find parameter")
    }),
  )
})
