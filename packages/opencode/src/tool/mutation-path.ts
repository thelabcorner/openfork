import * as path from "path"
import { Effect } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { resolveWithin } from "./edit/commit"

/**
 * Narrow, evidence-based subset of October's project-path recovery.
 *
 * This may ONLY remove a demonstrably duplicated prefix of the currently
 * selected directory/worktree. It never scans for alternative projects,
 * guesses an external path, or selects a sibling worktree. The normal tool
 * permission, freshness and final-mutation checks still own every write.
 */
export type MutationPathRequest = {
  path: string
  intent: "source" | "destination"
  repairAlone?: boolean
  mustBeNew?: boolean
}

export type MutationPathRepair = {
  index: number
  requested: string
  resolved: string
}

export type MutationPathResolution = {
  paths: string[]
  repairs: MutationPathRepair[]
  hints: Map<number, string>
}

const inside = (root: string, target: string) => {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))
}

const stat = (afs: FSUtil.Interface, target: string) =>
  afs.stat(target).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)))

const equalSegment = (a: string, b: string) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b

const key = (value: string) => (process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value))

function candidates(directory: string, root: string, requested: string): string[] {
  // Explicit absolute paths have a clear authority boundary; never retarget.
  if (!requested || requested.includes("\0") || requested.length > 4096 || path.isAbsolute(requested)) return []
  const parts = requested.split(/[\\/]+/).filter(Boolean)
  if (parts.length < 2 || parts.some((part) => part === "." || part === ".." || part.includes(":"))) return []

  const choices: string[] = []
  const add = (target: string) => {
    if (
      inside(root, target) &&
      key(target) !== key(path.resolve(directory, requested)) &&
      !choices.some((item) => key(item) === key(target))
    )
      choices.push(target)
  }
  if (equalSegment(parts[0]!, path.basename(root))) add(path.resolve(root, ...parts.slice(1)))
  if (key(root) !== key(directory) && equalSegment(parts[0]!, path.basename(directory))) {
    add(path.resolve(directory, ...parts.slice(1)))
  }
  // A nested cwd can receive an already-worktree-relative path. Only accept
  // the exact known worktree-relative prefix, never a recursively discovered root.
  if (key(root) !== key(directory)) {
    const prefix = path.relative(root, directory).split(path.sep).filter(Boolean)
    if (
      prefix.length &&
      parts.length > prefix.length &&
      prefix.every((value, index) => equalSegment(value, parts[index]!))
    ) {
      add(path.resolve(root, ...parts))
    }
  }
  return choices
}

export const resolveMutationPaths = Effect.fn("MutationPath.resolveSelectedProject")(function* (
  afs: FSUtil.Interface,
  input: { directory: string; worktree: string; requests: readonly MutationPathRequest[] },
) {
  const directory = path.resolve(input.directory)
  const root = path.resolve(input.worktree && input.worktree !== "/" ? input.worktree : directory)
  const paths = input.requests.map((request) => path.resolve(directory, request.path))
  const none = (hints = new Map<number, string>()): MutationPathResolution => ({ paths, repairs: [], hints })

  // No broad, unbounded discovery. The current directory MUST belong to the
  // currently selected root; otherwise even this narrow correction is disabled.
  if (!inside(root, directory) || input.requests.length === 0 || input.requests.length > 64) return none()
  const rootState = yield* stat(afs, root)
  if (rootState?.type !== "Directory") return none()

  const decisions: Array<{ direct: boolean; selected?: string; ambiguous?: boolean; unverified?: boolean }> = []
  for (const [index, request] of input.requests.entries()) {
    const direct = paths[index]!
    const existing = yield* stat(afs, direct)
    const parent = yield* stat(afs, path.dirname(direct))
    if (existing !== undefined || parent?.type === "Directory") {
      decisions.push({ direct: true })
      continue
    }

    const proposed = candidates(directory, root, request.path)
    const found: string[] = []
    for (const target of proposed) {
      const item = yield* stat(afs, target)
      if (request.intent === "source") {
        if (item?.type !== "File") continue
      } else {
        if (request.mustBeNew && item !== undefined) continue
        if (item === undefined && (yield* stat(afs, path.dirname(target)))?.type !== "Directory") continue
        if (item !== undefined && item.type !== "File") continue
      }
      // Physical containment includes symlinked parents. A link leaving the
      // active project may not acquire a new authority through path repair.
      const physical = yield* resolveWithin(afs, root, target)
      if (!physical.inside) continue
      if (!found.some((value) => key(value) === key(target))) found.push(target)
    }
    decisions.push({
      direct: false,
      ...(found.length === 1 ? { selected: found[0]! } : {}),
      ...(found.length > 1 ? { ambiguous: true } : {}),
      ...(proposed.length > 0 && found.length === 0 ? { unverified: true } : {}),
    })
  }

  const sources = input.requests.flatMap((request, i) => (request.intent === "source" ? [i] : []))
  const hints = new Map<number, string>()
  const noMixed =
    "Some source paths already resolve at the requested location; refusing to mix project roots. Supply the exact intended paths."
  if (sources.some((index) => decisions[index]?.direct)) {
    if (sources.some((index) => !decisions[index]?.direct)) {
      for (const index of sources) if (!decisions[index]?.direct) hints.set(index, noMixed)
    }
    // A legitimate direct source does not license a newly guessed add/move.
    // If a destination suggests a duplicated prefix, do not let the patch
    // silently create a new tree when another hunk stayed at its original path.
    for (const [index, decision] of decisions.entries()) {
      if (
        input.requests[index]?.intent === "destination" &&
        (decision.selected || decision.ambiguous || decision.unverified)
      ) {
        hints.set(
          index,
          "A direct source and a destination requiring project-path repair cannot be mixed; supply exact patch paths.",
        )
      }
    }
    return none(hints)
  }
  if (
    sources.length === 0 &&
    !input.requests.every((request) => request.intent === "destination" && request.repairAlone)
  )
    return none()

  const required = sources.length > 0 ? sources : input.requests.map((_, index) => index)
  if (required.some((index) => !decisions[index]?.selected)) {
    for (const index of required) {
      if (decisions[index]?.ambiguous)
        hints.set(index, "Several valid paths exist inside the selected project; specify the exact target.")
      else if (decisions[index]?.unverified) {
        hints.set(
          index,
          "Duplicated active-project prefix lacks a verified existing target or parent. Supply the exact intended path.",
        )
      } else if (decisions.some((decision) => decision.selected)) {
        hints.set(
          index,
          "The complete operation does not resolve under one uniquely proven project path; nothing was rerouted.",
        )
      }
    }
    return none(hints)
  }
  // For a multi-file patch, every additional destination must be either
  // already precise inside the same root or have its own independent proof.
  if (
    sources.length &&
    decisions.some(
      (decision, index) => input.requests[index]?.intent === "destination" && !decision.direct && !decision.selected,
    )
  ) {
    for (const [index, decision] of decisions.entries()) {
      if (input.requests[index]?.intent === "destination" && !decision.direct && !decision.selected) {
        hints.set(index, "No single verified destination accompanies the repaired sources; nothing was rerouted.")
      }
    }
    return none(hints)
  }

  const repaired = paths.map((target, index) => decisions[index]?.selected ?? target)
  const repairs = repaired.flatMap((target, index) =>
    key(target) === key(paths[index]!) ? [] : [{ index, requested: input.requests[index]!.path, resolved: target }],
  )
  return { paths: repaired, repairs, hints } satisfies MutationPathResolution
})

export const describeMutationPathRepair = (repair: MutationPathRepair) =>
  "Verified active project path repair: " + repair.requested + " -> " + repair.resolved
