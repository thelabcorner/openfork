import { beforeEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { GlobTool } from "@opencode-ai/core/tool/glob"
import { GrepTool } from "@opencode-ai/core/tool/grep"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { ToolOutputStore } from "@opencode-ai/core/tool-output-store"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { toolIdentity, executeTool, toolDefinitions } from "./lib/tool"

const sessionID = SessionV2.ID.make("ses_search_permission_test")
const assertions: PermissionV2.AssertInput[] = []
const dispatch: string[] = []
let decision: "allow" | "blocked" | "corrected" = "allow"

const permission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    assert: (input) =>
      Effect.gen(function* () {
        assertions.push(input)
        if (decision === "blocked") return yield* new PermissionV2.BlockedError({ rules: [] })
        if (decision === "corrected")
          return yield* new PermissionV2.CorrectedError({ feedback: "Narrow this search before proceeding." })
      }),
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)

const ripgrep = Layer.succeed(
  Ripgrep.Service,
  Ripgrep.Service.of({
    find: () => Effect.succeed([]),
    glob: () =>
      Effect.sync(() => {
        dispatch.push("glob")
        return []
      }),
    grep: () =>
      Effect.sync(() => {
        dispatch.push("grep")
        return []
      }),
  }),
)

const loc = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make(process.cwd()) })),
)

const testLayer = AppNodeBuilder.build(
  LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, GlobTool.node, GrepTool.node]),
  [
    [Ripgrep.node, ripgrep],
    [Location.node, loc],
    [PermissionV2.node, permission],
    [FSUtil.node, LayerNode.compile(FSUtil.node)],
    [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
  ],
)
const it = testEffect(testLayer)
const invoke = (name: "glob" | "grep") => ({
  sessionID,
  ...toolIdentity,
  call: {
    type: "tool-call" as const,
    id: `call-${name}`,
    name,
    input: name === "glob" ? { pattern: "*.ts" } : { pattern: "secret" },
  },
})

describe("Core search leaf permission corrections", () => {
  beforeEach(() => {
    decision = "allow"
    assertions.length = 0
    dispatch.length = 0
  })

  it.effect("both glob and grep remain executable under approved permissions", () =>
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      expect((yield* toolDefinitions(registry)).map((item) => item.name).sort()).toEqual(["glob", "grep"])
      for (const name of ["glob", "grep"] as const) {
        expect(yield* executeTool(registry, invoke(name))).toEqual({ type: "text", value: "No files found" })
      }
      expect(assertions.map((item) => item.action)).toEqual(["glob", "grep"])
      expect(dispatch).toEqual(["glob", "grep"])
    }),
  )

  it.effect("policy blocks both searches before dispatch without exposing the requested pattern", () =>
    Effect.gen(function* () {
      decision = "blocked"
      const registry = yield* ToolRegistry.Service
      for (const name of ["glob", "grep"] as const) {
        expect(yield* executeTool(registry, invoke(name))).toEqual({
          type: "error",
          value: "Tool request denied by permission policy.",
        })
      }
      expect(assertions.map((item) => item.action)).toEqual(["glob", "grep"])
      expect(dispatch).toEqual([])
    }),
  )

  it.effect("user-corrected searches return actionable bounded feedback without dispatch", () =>
    Effect.gen(function* () {
      decision = "corrected"
      const registry = yield* ToolRegistry.Service
      for (const name of ["glob", "grep"] as const) {
        expect(yield* executeTool(registry, invoke(name))).toEqual({
          type: "error",
          value: "Narrow this search before proceeding.",
        })
      }
      expect(dispatch).toEqual([])
    }),
  )
})
