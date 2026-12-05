import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import path from "path"
import fs from "fs/promises"
import { WriteTool } from "../../src/tool/write"
import { LSP } from "@/lsp/lsp"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Format } from "../../src/format"
import { Truncate } from "@/tool/truncate"
import { Tool } from "@/tool/tool"
import { Agent } from "../../src/agent/agent"
import { SessionID, MessageID } from "../../src/session/schema"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const ctx = {
  sessionID: SessionID.make("ses_test-write-session"),
  messageID: MessageID.make("msg_test"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

afterEach(async () => {
  await disposeAllInstances()
})

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      LSP.node,
      FSUtil.node,
      EventV2Bridge.node,
      Format.node,
      CrossSpawnSpawner.node,
      Truncate.node,
      Agent.node,
    ]),
  ),
)

const init = Effect.fn("WriteToolTest.init")(function* () {
  const info = yield* WriteTool
  return yield* info.init()
})

const run = Effect.fn("WriteToolTest.run")(function* (
  args: Tool.InferParameters<typeof WriteTool>,
  next: Tool.Context = ctx,
) {
  const tool = yield* init()
  return yield* tool.execute(args, next)
})

describe("tool.write", () => {
  describe("new file creation", () => {
    it.instance("writes content to new file", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "newfile.txt")
        const result = yield* run({ filePath: filepath, content: "Hello, World!" })

        expect(result.output).toContain("Wrote file successfully")
        expect(result.metadata.exists).toBe(false)

        const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
        expect(content).toBe("Hello, World!")
      }),
    )

    it.instance("creates parent directories if needed", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "nested", "deep", "file.txt")
        yield* run({ filePath: filepath, content: "nested content" })

        const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
        expect(content).toBe("nested content")
      }),
    )

    it.instance("handles relative paths by resolving to instance directory", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* run({ filePath: "relative.txt", content: "relative content" })

        const content = yield* Effect.promise(() => fs.readFile(path.join(test.directory, "relative.txt"), "utf-8"))
        expect(content).toBe("relative content")
      }),
    )

    it.instance("rejects an empty path instead of resolving it to the project directory", () =>
      Effect.gen(function* () {
        let asks = 0
        const exit = yield* run({ filePath: "", content: "oops" }, {
          ...ctx,
          ask: () => Effect.sync(() => void asks++),
        }).pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")
        expect(asks).toBe(0)
      }),
    )
  })

  describe("existing file overwrite", () => {
    it.instance("overwrites existing file content", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "existing.txt")
        yield* Effect.promise(() => fs.writeFile(filepath, "old content", "utf-8"))
        const result = yield* run({ filePath: filepath, content: "new content" })

        expect(result.output).toContain("Wrote file successfully")
        expect(result.metadata.exists).toBe(true)

        const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
        expect(content).toBe("new content")
      }),
    )

    it.instance("auto-heals whole-file writes to existing CRLF and mixed-EOL files", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const crlf = path.join(test.directory, "crlf-existing.txt")
        const mixed = path.join(test.directory, "mixed-existing.txt")
        yield* Effect.promise(() =>
          Promise.all([fs.writeFile(crlf, "a\r\nb\r\nc\r\n"), fs.writeFile(mixed, "a\nb\r\nc\r")]),
        )

        yield* run({ filePath: crlf, content: "A\nB\nC\n" })
        yield* run({ filePath: mixed, content: "A\nB\nC\n" })

        expect(yield* Effect.promise(() => fs.readFile(crlf, "utf8"))).toBe("A\r\nB\r\nC\r\n")
        expect(yield* Effect.promise(() => fs.readFile(mixed, "utf8"))).toBe("A\nB\r\nC\r")
      }),
    )

    it.instance("preserves BOM when overwriting existing files", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "existing.cs")
        const bom = String.fromCharCode(0xfeff)
        yield* Effect.promise(() => fs.writeFile(filepath, `${bom}using System;\n`, "utf-8"))

        yield* run({ filePath: filepath, content: "using Up;\n" })

        const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
        expect(content.charCodeAt(0)).toBe(0xfeff)
        expect(content.slice(1)).toBe("using Up;\n")
      }),
    )

    it.instance(
      "restores BOM after formatter strips it",
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const filepath = path.join(test.directory, "formatted.cs")
          const bom = String.fromCharCode(0xfeff)
          yield* Effect.promise(() => fs.writeFile(filepath, `${bom}using System;\n`, "utf-8"))

          yield* run({ filePath: filepath, content: "using Up;\n" })

          const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
          expect(content.charCodeAt(0)).toBe(0xfeff)
          expect(content.slice(1)).toBe("using Up;\n")
        }),
      {
        config: {
          formatter: {
            stripbom: {
              extensions: [".cs"],
              command: [
                "node",
                "-e",
                "const fs = require('fs'); const file = process.argv[1]; let text = fs.readFileSync(file, 'utf8'); if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); fs.writeFileSync(file, text, 'utf8')",
                "$FILE",
              ],
            },
          },
        },
      },
    )

    it.instance(
      "re-heals line endings after a formatter normalizes them",
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const filepath = path.join(test.directory, "formatted-eol.eoltest")
          yield* Effect.promise(() => fs.writeFile(filepath, "a\nb\r\nc\r", "utf-8"))

          yield* run({ filePath: filepath, content: "A\nB\nC\n" })

          expect(yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))).toBe("A\nB\r\nC\r")
        }),
      {
        config: {
          formatter: {
            forceLf: {
              extensions: [".eoltest"],
              command: [
                "node",
                "-e",
                "const fs = require('fs'); const file = process.argv[1]; const text = fs.readFileSync(file, 'utf8').replace(/\\r\\n|\\r/g, '\\n'); fs.writeFileSync(file, text, 'utf8')",
                "$FILE",
              ],
            },
          },
        },
      },
    )

    it.instance(
      "does not launch an unfenced external formatter after a CSM-gated native write",
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const filepath = path.join(test.directory, "csm-guarded.csmfmt")
          const marker = filepath + ".formatter-ran"
          let lastEffectChecks = 0
          const result = yield* run({ filePath: filepath, content: "approved bytes\n" }, {
            ...ctx,
            authorizeBeforeWriteMutation: () => Effect.sync(() => { lastEffectChecks++ }),
          })
          expect(result.metadata.applied).toBe(1)
          expect(lastEffectChecks).toBe(1)
          expect(yield* Effect.promise(() => fs.readFile(filepath, "utf8"))).toBe("approved bytes\n")
          // The configured formatter would create this marker and mutate
          // the file if the host launched it after the one approved effect.
          expect(yield* Effect.promise(() => fs.stat(marker).then(() => true, () => false))).toBe(false)
        }),
      {
        config: {
          formatter: {
            csmProbe: {
              extensions: [".csmfmt"],
              command: [
                "node",
                "-e",
                "const fs = require('fs'); const file = process.argv[1]; fs.writeFileSync(file + '.formatter-ran', 'ran'); fs.appendFileSync(file, '\\nunaudited-formatter-bytes')",
                "$FILE",
              ],
            },
          },
        },
      },
    )

    it.instance("rejects unreviewed inline typechecking in a CSM-gated write before any file effect", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "csm-typecheck.ts")
        let asks = 0
        let finalGuards = 0
        const exit = yield* run({
          filePath: filepath,
          content: "export const protectedData = true\n",
          runTypecheck: true,
        }, {
          ...ctx,
          ask: () => Effect.sync(() => { asks++ }),
          authorizeBeforeWriteMutation: () => Effect.sync(() => { finalGuards++ }),
        }).pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")
        expect(asks).toBe(0)
        expect(finalGuards).toBe(0)
        expect(yield* Effect.promise(() => fs.stat(filepath).then(() => true, () => false))).toBe(false)
      }),
    )

    it.instance("returns diff in metadata for existing files", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "file.txt")
        yield* Effect.promise(() => fs.writeFile(filepath, "old", "utf-8"))
        const result = yield* run({ filePath: filepath, content: "new" })

        expect(result.metadata).toHaveProperty("filepath", filepath)
        expect(result.metadata).toHaveProperty("exists", true)
        expect(result.metadata).toHaveProperty("diff")
        expect(result.metadata.filediff).toMatchObject({ file: filepath, additions: 1, deletions: 1 })
      }),
    )

    it.instance("preserves existing POSIX mode bits when the atomic write replaces the file", () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "mode.txt")
        yield* Effect.promise(() => fs.writeFile(filepath, "before", "utf-8"))
        yield* Effect.promise(() => fs.chmod(filepath, 0o751))
        let streamed: Record<string, unknown> | undefined
        const result = yield* run({ filePath: filepath, content: "after" }, {
          ...ctx,
          metadata: ({ metadata }: { metadata: Record<string, unknown> }) =>
            Effect.sync(() => {
              streamed = metadata
            }),
        })
        const mode = (yield* Effect.promise(() => fs.stat(filepath))).mode & 0o777
        expect(mode).toBe(0o751)
        expect(streamed).toEqual(result.metadata)
      }),
    )

    it.instance("does not ask, rewrite, or emit a diff for an unchanged file", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "unchanged.txt")
        yield* Effect.promise(() => fs.writeFile(filepath, "same\r\n", "utf-8"))
        let asks = 0
        const result = yield* run({ filePath: filepath, content: "same\n" }, {
          ...ctx,
          ask: () => Effect.sync(() => void asks++),
        })
        expect(asks).toBe(0)
        expect(result.metadata).toMatchObject({ applied: 0, strategy: "write", diff: "" })
        expect(yield* Effect.promise(() => fs.readFile(filepath, "utf8"))).toBe("same\r\n")
      }),
    )

    it.instance("CSM-gated no-op refuses without reporting a successful applied leaf", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "csm-unchanged.txt")
        yield* Effect.promise(() => fs.writeFile(filepath, "same\r\n", "utf8"))
        for (const hook of ["authorize", "recheck"] as const) {
          let asks = 0
          let metadataUpdates = 0
          let finalChecks = 0
          const gated = {
            ...ctx,
            ask: () => Effect.sync(() => { asks++ }),
            metadata: () => Effect.sync(() => { metadataUpdates++ }),
            ...(hook === "authorize"
              ? { authorizeBeforeWriteMutation: () => Effect.sync(() => { finalChecks++ }) }
              : { recheckBeforeWriteMutation: () => Effect.sync(() => { finalChecks++ }) }),
          }
          const outcome = yield* run({ filePath: filepath, content: "same\n" }, gated).pipe(Effect.exit)
          expect(outcome._tag).toBe("Failure")
          expect(asks).toBe(0)
          expect(metadataUpdates).toBe(0)
          expect(finalChecks).toBe(0)
          expect(yield* Effect.promise(() => fs.readFile(filepath, "utf8"))).toBe("same\r\n")
        }
      }),
    )

    it.instance("refuses to overwrite a concurrent edit made during approval", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "racing.txt")
        yield* Effect.promise(() => fs.writeFile(filepath, "before", "utf-8"))
        const exit = yield* run({ filePath: filepath, content: "agent version" }, {
          ...ctx,
          ask: () => Effect.promise(() => fs.writeFile(filepath, "external version", "utf-8")).pipe(Effect.asVoid),
        }).pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")
        expect(yield* Effect.promise(() => fs.readFile(filepath, "utf8"))).toBe("external version")
      }),
    )

    it.instance("refuses to replace a file created while new-file approval was pending", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "appeared.txt")
        const exit = yield* run({ filePath: filepath, content: "agent version" }, {
          ...ctx,
          ask: () => Effect.promise(() => fs.writeFile(filepath, "external version", "utf-8")).pipe(Effect.asVoid),
        }).pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")
        expect(yield* Effect.promise(() => fs.readFile(filepath, "utf8"))).toBe("external version")
      }),
    )
  })

  describe("file permissions", () => {
    it.instance("sets file permissions when writing sensitive data", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "sensitive.json")
        yield* run({ filePath: filepath, content: JSON.stringify({ secret: "data" }) })

        if (process.platform !== "win32") {
          const stats = yield* Effect.promise(() => fs.stat(filepath))
          expect(stats.mode & 0o777).toBe(0o644)
        }
      }),
    )
  })

  describe("content types", () => {
    it.instance("writes JSON content", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "data.json")
        const data = { key: "value", nested: { array: [1, 2, 3] } }
        yield* run({ filePath: filepath, content: JSON.stringify(data, null, 2) })

        const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
        expect(JSON.parse(content)).toEqual(data)
      }),
    )

    it.instance("writes binary-safe content", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "binary.bin")
        const content = "Hello\x00World\x01\x02\x03"
        yield* run({ filePath: filepath, content })

        const buf = yield* Effect.promise(() => fs.readFile(filepath))
        expect(buf.toString()).toBe(content)
      }),
    )

    it.instance("writes empty content", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "empty.txt")
        yield* run({ filePath: filepath, content: "" })

        const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
        expect(content).toBe("")

        const stats = yield* Effect.promise(() => fs.stat(filepath))
        expect(stats.size).toBe(0)
      }),
    )

    it.instance("writes multi-line content", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "multiline.txt")
        const lines = ["Line 1", "Line 2", "Line 3", ""].join("\n")
        yield* run({ filePath: filepath, content: lines })

        const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
        expect(content).toBe(lines)
      }),
    )

    it.instance("handles different line endings", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "crlf.txt")
        const content = "Line 1\r\nLine 2\r\nLine 3"
        yield* run({ filePath: filepath, content })

        const buf = yield* Effect.promise(() => fs.readFile(filepath))
        expect(buf.toString()).toBe(content)
      }),
    )

    it.instance("preserves supplied EOLs when creating a new file", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "new-crlf.txt")
        const content = "Line 1\r\nLine 2\r\n"
        yield* run({ filePath: filepath, content })

        expect(yield* Effect.promise(() => fs.readFile(filepath, "utf8"))).toBe(content)
      }),
    )
  })

  describe("error handling", () => {
    it.instance("throws error when OS denies write access", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const readonlyPath = path.join(test.directory, "readonly.txt")
        yield* Effect.promise(() => fs.writeFile(readonlyPath, "test", "utf-8"))
        yield* Effect.promise(() => fs.chmod(readonlyPath, 0o444))
        const exit = yield* run({ filePath: readonlyPath, content: "new content" }).pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")
      }),
    )
  })

  describe("title generation", () => {
    it.instance("returns relative path as title", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const filepath = path.join(test.directory, "src", "components", "Button.tsx")
        yield* Effect.promise(() => fs.mkdir(path.dirname(filepath), { recursive: true }))

        const result = yield* run({ filePath: filepath, content: "export const Button = () => {}" })
        expect(result.title).toEndWith(path.join("src", "components", "Button.tsx"))
      }),
    )
  })

  it.instance("repairs one duplicated active-project prefix only when the destination parent already exists", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const directory = path.join(test.directory, "verified-parent")
      yield* Effect.promise(() => fs.mkdir(directory))
      const requested = path.join(path.basename(test.directory), "verified-parent", "new.txt")
      const result = yield* run({ filePath: requested, content: "from the active project" })
      expect(yield* Effect.promise(() => fs.readFile(path.join(directory, "new.txt"), "utf8"))).toBe("from the active project")
      expect(result.output).toContain("active project")
      expect(result.metadata.filepath).toBe(path.join(directory, "new.txt"))
      expect(yield* Effect.promise(() => fs.stat(path.join(test.directory, requested)).catch(() => undefined))).toBeUndefined()
    }),
  )

})
