import { spawnSync } from "node:child_process"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppProcess } from "@opencode-ai/core/process"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Snapshot } from "../../src/snapshot"
import { TestInstance, withTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

/**
 * All Git work is scoped to a new disposable fixture. The process wrapper
 * delegates Git commands to the real executable, injecting failure ONLY for
 * the snapshot stage call; it never touches the caller's source repository.
 */
it.live("stage failure suppresses repeated Git captures but never substitutes a stale tree", () =>
  Effect.gen(function* () {
    let failStage = true
    let stageCalls = 0
    const mockProcess = Layer.mock(AppProcess.Service, {
      run: (command, options) =>
        Effect.sync(() => {
          if (command._tag !== "StandardCommand") throw new Error("unexpected pipeline in snapshot test")
          const argv = [...command.args]
          const stage = argv.includes("add") && argv.includes("--pathspec-from-file=-")
          if (stage) {
            stageCalls++
            if (failStage) return {
              command: "git add (injected error)",
              exitCode: 128,
              stdout: Buffer.alloc(0),
              stderr: Buffer.from("synthetic: Git staging impossible"),
              stdoutTruncated: false,
              stderrTruncated: false,
            }
          }
          const result = spawnSync(command.command, argv, {
            cwd: command.options?.cwd as string | undefined,
            env: { ...process.env, ...command.options?.env },
            input: typeof options?.stdin === "string" || options?.stdin instanceof Uint8Array ? options.stdin : undefined,
            timeout: 20_000,
          })
          if (result.error) throw result.error
          return {
            command: `${command.command} ${argv.join(" ")}`,
            exitCode: result.status ?? 1,
            stdout: result.stdout ?? Buffer.alloc(0),
            stderr: result.stderr ?? Buffer.alloc(0),
            stdoutTruncated: false,
            stderrTruncated: false,
          }
        }),
    })
    const snapshotLayer = LayerNode.compile(LayerNode.group([Snapshot.node, FSUtil.node]), [
      [AppProcess.node, mockProcess],
    ])

    yield* Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const snapshot = yield* Snapshot.Service
      const fs = yield* FSUtil.Service
      yield* fs.writeWithDirs(`${directory}/stage-me.txt`, "tracked content")
      expect(yield* snapshot.track()).toBeUndefined()
      const first = yield* snapshot.diagnostics()
      expect(first.captures).toBe(1)
      expect(first.stageConsecutiveFailures).toBe(1)
      expect(stageCalls).toBe(1)

      // An unrelated watcher invalidation cannot bypass a persistent stage
      // error while dozens of Session turns demand more snapshots.
      yield* snapshot.invalidate("test:watcher-after-stage-error")
      for (let index = 0; index < 12; index++) expect(yield* snapshot.track()).toBeUndefined()
      const duringCooldown = yield* snapshot.diagnostics()
      expect(duringCooldown.captures).toBe(1)
      expect(duringCooldown.stageSuppressedRetries).toBeGreaterThanOrEqual(12)
      expect(stageCalls).toBe(1)

      // No stale tree ever escaped. When Git is available again, a bounded
      // retry can produce an independently verified immutable snapshot.
      failStage = false
      yield* Effect.sleep("2200 millis")
      const tree = yield* snapshot.track()
      expect(tree).toMatch(/^[0-9a-f]{40}$/)
      expect(stageCalls).toBe(2)
      expect((yield* snapshot.diagnostics()).stageConsecutiveFailures).toBe(0)
    }).pipe(Effect.provide(snapshotLayer), withTmpdirInstance({ git: true }))
  }),
  { timeout: 30_000 },
)
