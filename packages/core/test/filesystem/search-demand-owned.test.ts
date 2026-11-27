import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { Config } from "@opencode-ai/core/config"
import { EventV2 } from "@opencode-ai/core/event"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath, RelativePath } from "@opencode-ai/core/schema"

async function fixture(onSeed: () => void, gate?: Promise<void>) {
  await import("@opencode-ai/core/filesystem")
  const { FileSystemSearch } = await import("@opencode-ai/core/filesystem/search")
  const { Ripgrep } = await import("@opencode-ai/core/ripgrep")
  const directory = AbsolutePath.make("C:/projects/shared-root")
  const layer = FileSystemSearch.ripgrepLayer.pipe(
    Layer.provide(Layer.succeed(
      Location.Service,
      Location.Service.of({
        directory,
        project: { id: "test", directory } as any,
      }),
    )),
    Layer.provide(Layer.succeed(
      Config.Service,
      Config.Service.of({ entries: () => Effect.succeed([]) } as unknown as Config.Interface),
    )),
    Layer.provide(Layer.succeed(
      Ripgrep.Service,
      Ripgrep.Service.of({
        find: (input) =>
          Effect.gen(function* () {
            onSeed()
            if (gate) yield* Effect.promise(() => gate)
            if (input.onEntry) yield* input.onEntry({ path: RelativePath.make("src/alpha.ts"), type: "file" })
            return []
          }),
        glob: () => Effect.succeed([]),
        grep: () => Effect.succeed([]),
      }),
    )),
    Layer.provide(Layer.succeed(
      EventV2.Service,
      { listenLocation: () => Effect.succeed(Effect.void), listen: () => Effect.succeed(Effect.void) } as unknown as EventV2.Interface,
    )),
    Layer.provide(Layer.succeed(FSUtil.Service, {} as FSUtil.Interface)),
  )
  return { layer, FileSystemSearch }
}

describe("ripgrep fallback project-discovery admission", () => {
  test("acquiring an unused fallback search service does not start root traversal", async () => {
    let seeds = 0
    const { layer, FileSystemSearch } = await fixture(() => seeds++)
    await Effect.runPromise(
      Effect.gen(function* () {
        const search = yield* FileSystemSearch.Service
        yield* Effect.sleep(50)
        expect(seeds).toBe(0)
        const results = yield* search.find({ query: "alpha", limit: 20 })
        expect(results.map((r) => r.path)).toContain(RelativePath.make("src/alpha.ts"))
        expect(seeds).toBe(1)
      }).pipe(Effect.provide(layer), Effect.scoped),
    )
  })

  test("one cancelled first waiter cannot interrupt the shared fallback seed", async () => {
    let seeds = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const safety = setTimeout(() => release(), 3_000)
    try {
      const { layer, FileSystemSearch } = await fixture(() => seeds++, gate)
      await Effect.runPromise(
        Effect.gen(function* () {
          const search = yield* FileSystemSearch.Service
          const first = yield* Effect.forkChild(search.find({ query: "alpha" }), { startImmediately: true })
          let started = false
          for (let i = 0; i < 20; i++) {
            if (seeds > 0) { started = true; break }
            yield* Effect.sleep(20)
          }
          expect(started).toBe(true)
          const surviving = yield* Effect.forkChild(search.find({ query: "alpha" }), { startImmediately: true })
          yield* Fiber.interrupt(first)
          release()
          const paths = yield* Fiber.join(surviving)
          expect(paths.map((r) => r.path)).toContain(RelativePath.make("src/alpha.ts"))
          expect(seeds).toBe(1)
        }).pipe(Effect.provide(layer), Effect.scoped),
      )
    } finally {
      release()
      clearTimeout(safety)
    }
  }, 10_000)
})
