import { describe, expect } from "bun:test"
import { Effect } from "effect"
import path from "path"
import fs from "node:fs/promises"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { resolveMutationPaths } from "../../src/tool/mutation-path"

const it = testEffect(LayerNode.compile(LayerNode.group([FSUtil.node])))

describe("selective verified project path repair", () => {
  it.instance("repairs two missing sources as one selection under the active project", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = test.directory
      yield* Effect.promise(() => fs.mkdir(path.join(root, "verified")))
      const a = path.join(root, "verified", "a.txt")
      const b = path.join(root, "verified", "b.txt")
      yield* Effect.promise(() => Promise.all([fs.writeFile(a, "a"), fs.writeFile(b, "b")]))
      const result = yield* resolveMutationPaths(yield* FSUtil.Service, {
        directory: root,
        worktree: root,
        requests: [
          { path: path.join(path.basename(root), "verified", "a.txt"), intent: "source" },
          { path: path.join(path.basename(root), "verified", "b.txt"), intent: "source" },
        ],
      })
      expect(result.paths).toEqual([a, b])
      expect(result.repairs).toHaveLength(2)
      expect(result.hints.size).toBe(0)
    }),
  )

  it.instance("never combines a direct source with a repaired source in one patch", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = test.directory
      yield* Effect.promise(() => fs.mkdir(path.join(root, "verified")))
      const a = path.join(root, "a.txt")
      const b = path.join(root, "verified", "b.txt")
      yield* Effect.promise(() => Promise.all([fs.writeFile(a, "a"), fs.writeFile(b, "b")]))
      const requested = path.join(path.basename(root), "verified", "b.txt")
      const result = yield* resolveMutationPaths(yield* FSUtil.Service, {
        directory: root,
        worktree: root,
        requests: [
          { path: "a.txt", intent: "source" },
          { path: requested, intent: "source" },
        ],
      })
      expect(result.paths).toEqual([a, path.resolve(root, requested)])
      expect(result.repairs).toHaveLength(0)
      expect(result.hints.get(1)).toContain("refusing to mix")
      expect(yield* Effect.promise(() => fs.readFile(b, "utf8"))).toBe("b")
    }),
  )

  it.instance("never retargets an explicit absolute path or scans a sibling checkout", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = path.join(test.directory, "selected-project")
      const sibling = path.join(test.directory, "other-project")
      yield* Effect.promise(() => Promise.all([fs.mkdir(root), fs.mkdir(sibling)]))
      yield* Effect.promise(() => fs.writeFile(path.join(root, "target.txt"), "inside"))
      yield* Effect.promise(() => fs.writeFile(path.join(sibling, "target.txt"), "sibling"))
      const afs = yield* FSUtil.Service
      const absolute = yield* resolveMutationPaths(afs, {
        directory: root,
        worktree: root,
        requests: [{ path: path.join(test.directory, "target.txt"), intent: "source" }],
      })
      expect(absolute.repairs).toHaveLength(0)
      expect(absolute.paths[0]).toBe(path.join(test.directory, "target.txt"))
      const relative = yield* resolveMutationPaths(afs, {
        directory: root,
        worktree: root,
        requests: [{ path: path.join("other-project", "target.txt"), intent: "source" }],
      })
      expect(relative.repairs).toHaveLength(0)
      expect(relative.paths[0]).toBe(path.join(root, "other-project", "target.txt"))
    }),
  )

  it.instance("refuses an unproven duplicate prefix rather than creating a guessed destination tree", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = test.directory
      const requested = path.join(path.basename(root), "unverified", "missing.txt")
      const result = yield* resolveMutationPaths(yield* FSUtil.Service, {
        directory: root,
        worktree: root,
        requests: [{ path: requested, intent: "destination", repairAlone: true, mustBeNew: true }],
      })
      expect(result.repairs).toHaveLength(0)
      expect(result.hints.get(0)).toContain("verified")
      expect(result.paths[0]).toBe(path.join(root, requested))
    }),
  )

  it.instance("keeps an existing direct parent authoritative even if a different prefix route exists", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = test.directory
      const prefix = path.basename(root)
      yield* Effect.promise(() =>
        Promise.all([
          fs.mkdir(path.join(root, prefix, "verified"), { recursive: true }),
          fs.mkdir(path.join(root, "verified")),
        ]),
      )
      yield* Effect.promise(() => fs.writeFile(path.join(root, "verified", "target.txt"), "real"))
      const requested = path.join(prefix, "verified", "target.txt")
      const result = yield* resolveMutationPaths(yield* FSUtil.Service, {
        directory: root,
        worktree: root,
        requests: [{ path: requested, intent: "source" }],
      })
      expect(result.repairs).toHaveLength(0)
      expect(result.paths[0]).toBe(path.join(root, requested))
    }),
  )

  it.instance("rejects ambiguous roots when both known active-prefix routes have valid targets", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = path.join(test.directory, "repeat")
      const cwd = path.join(root, "repeat")
      yield* Effect.promise(() => fs.mkdir(cwd, { recursive: true }))
      yield* Effect.promise(() =>
        Promise.all([
          fs.writeFile(path.join(root, "target.txt"), "outer"),
          fs.writeFile(path.join(cwd, "target.txt"), "inner"),
        ]),
      )
      const requested = path.join("repeat", "target.txt")
      const result = yield* resolveMutationPaths(yield* FSUtil.Service, {
        directory: cwd,
        worktree: root,
        requests: [{ path: requested, intent: "source" }],
      })
      expect(result.repairs).toHaveLength(0)
      expect(result.hints.get(0)).toContain("Several valid paths")
      expect(result.paths[0]).toBe(path.join(cwd, requested))
    }),
  )

  it.instance("refuses a repaired source whose parent link escapes the selected project", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = path.join(test.directory, "selected-project")
      const outside = path.join(test.directory, "outside")
      yield* Effect.promise(() => Promise.all([fs.mkdir(root), fs.mkdir(outside)]))
      yield* Effect.promise(() => fs.writeFile(path.join(outside, "secret.txt"), "not project data"))
      // Windows directory junctions do not require a native POSIX-style
      // symlink target. The real file is still outside the selected root.
      yield* Effect.promise(() =>
        fs.symlink(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir"),
      )
      const requested = path.join("selected-project", "linked", "secret.txt")
      const result = yield* resolveMutationPaths(yield* FSUtil.Service, {
        directory: root,
        worktree: root,
        requests: [{ path: requested, intent: "source" }],
      })
      expect(result.repairs).toHaveLength(0)
      expect(result.hints.get(0)).toContain("verified")
      expect(result.paths[0]).toBe(path.join(root, requested))
      expect(yield* Effect.promise(() => fs.readFile(path.join(outside, "secret.txt"), "utf8"))).toBe(
        "not project data",
      )
    }),
  )

  it.instance("never reinterprets dot-dot traversal as a recoverable project prefix", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = test.directory
      const requested = [path.basename(root), "..", "outside", "target.txt"].join(path.sep)
      const result = yield* resolveMutationPaths(yield* FSUtil.Service, {
        directory: root,
        worktree: root,
        requests: [{ path: requested, intent: "source" }],
      })
      expect(result.repairs).toHaveLength(0)
      expect(result.paths[0]).toBe(path.resolve(root, requested))
    }),
  )
})
