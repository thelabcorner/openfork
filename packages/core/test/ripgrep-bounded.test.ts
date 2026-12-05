import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { LayerNode } from "../src/effect/layer-node"
import { Ripgrep } from "../src/ripgrep"
import { RipgrepBinary } from "../src/ripgrep/binary"
import { RelativePath } from "../src/schema"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

let binaryPath = ""
const fakeBinary = Layer.succeed(
  RipgrepBinary.Service,
  RipgrepBinary.Service.of({ filepath: Effect.sync(() => binaryPath) }),
)
const it = testEffect(LayerNode.compile(Ripgrep.node, [[RipgrepBinary.node, fakeBinary]]))

async function writeFake(dir: string, body: string) {
  const script = path.join(dir, "slow-rg.js")
  const argsFile = path.join(dir, "args.txt")
  await fs.writeFile(script, body)
  const runtime = process.execPath
  const command = path.join(dir, process.platform === "win32" ? "rg.cmd" : "rg")
  if (process.platform === "win32") {
    await fs.writeFile(command, `@echo off\r\necho %*>"${argsFile}"\r\n"${runtime}" "${script}"\r\n`)
  } else {
    await fs.writeFile(command, `#!/bin/sh\nprintf '%s\\n' "$*" > "${argsFile}"\nexec "${runtime}" "${script}"\n`)
    await fs.chmod(command, 0o755)
  }
  return { command, argsFile }
}

it.live(
  "returns a hit from an unfinished scan instead of reporting a missing dependency",
  () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          const fake = yield* Effect.promise(() =>
            writeFake(tmp.path, 'process.stdout.write("found.md\\n"); setInterval(() => {}, 1e9)\n'),
          )
          binaryPath = fake.command
          let coverage: Ripgrep.Coverage | undefined
          const files = yield* (yield* Ripgrep.Service).find({
            cwd: tmp.path,
            pattern: "found.md",
            limit: 20,
            timeoutMs: 8_000,
            onCoverage: (value) => {
              coverage = value
            },
          })
          expect(files.map((item) => item.path)).toEqual([RelativePath.make("found.md")])
          expect(coverage?.bounded).toBe(true)
          expect(coverage?.processPartial).toBe(false)
          const args = yield* Effect.promise(() => fs.readFile(fake.argsFile, "utf8").catch(() => ""))
          expect(args).not.toContain("--sort")
          expect(args).toContain("--files")
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  20_000,
)

it.live(
  "reports an unfinished empty scan as bounded coverage, not a dependency failure",
  () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          const fake = yield* Effect.promise(() => writeFake(tmp.path, "setInterval(() => {}, 1e9)\n"))
          binaryPath = fake.command
          let coverage: Ripgrep.Coverage | undefined
          const files = yield* (yield* Ripgrep.Service).find({
            cwd: tmp.path,
            pattern: "missing.md",
            limit: 20,
            timeoutMs: 400,
            onCoverage: (value) => {
              coverage = value
            },
          })
          expect(files).toEqual([])
          expect(coverage).toMatchObject({ bounded: true, processPartial: false, omittedRecords: 0 })
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  20_000,
)
