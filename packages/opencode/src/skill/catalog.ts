import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { ProjectV2 } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { FrontmatterError } from "@opencode-ai/core/v1/config/error"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Glob } from "@opencode-ai/core/util/glob"
import { Hash } from "@opencode-ai/core/util/hash"
import { Config } from "@/config/config"
import { ConfigPaths } from "@/config/paths"
import { ConfigMarkdown } from "@/config/markdown"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { isRecord } from "@/util/record"
import { Context, Effect, Layer, Schema, ScopedCache } from "effect"
import path from "path"

/**
 * Tier-2 skill catalog.
 *
 * Skill pickers need names/descriptions/locations, not the content of every
 * `SKILL.md`. The execution `Skill.Service` materializes an InstanceState,
 * scans remote URL indexes, and retains full content for prompt/tool use. This
 * producer deliberately duplicates only the local/config discovery order used
 * by `Skill.Service`, never materializes an Instance, and never performs remote
 * discovery. URL-backed skills remain a Tier-3 capability of `Skill.Service`;
 * `ListResult.remoteSkills` reports that boundary instead of silently pretending
 * the catalog is complete.
 */

const CLAUDE_EXTERNAL_DIR = ".claude"
const AGENTS_EXTERNAL_DIR = ".agents"
const EXTERNAL_SKILL_PATTERN = "skills/**/SKILL.md"
const OPENCODE_SKILL_PATTERN = "{skill,skills}/**/SKILL.md"
const SKILL_PATTERN = "**/SKILL.md"
const LOCAL_SKILL_DIR_NAMES = ["agent-skills", "skills", ".skills", "agent_skills", ".agent-skills", "custom-skills"]

// The execution Skill service seeds this built-in before disk discovery so a
// user skill with the same name can override it. Keep the metadata identical to
// Skill.Service; the parity test asserts name/description equality and fails on
// drift. Content stays execution-owned.
const CUSTOMIZE_OPENCODE_SKILL_NAME = "customize-opencode"
const CUSTOMIZE_OPENCODE_SKILL_DESCRIPTION =
  "Use ONLY when the user is editing or creating OpenFork's own configuration: openfork.json, openfork.jsonc, files under .openfork/, or files under ~/.config/openfork/. Legacy opencode.json/.opencode paths may be read only as migration inputs. Also use when creating or fixing OpenFork agents, subagents, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring OpenFork itself."

export type Summary = {
  readonly name: string
  readonly description?: string
  readonly location: string
}

export type ListResult = {
  readonly skills: readonly Summary[]
  /** URL-backed config skill sources stay owned by the Tier-3 Skill service. */
  readonly remoteSkills: "tier3"
}

export class CatalogError extends Schema.TaggedErrorClass<CatalogError>()("SkillCatalogError", {
  safeMessage: Schema.String,
  errorName: Schema.optional(Schema.String),
}) {}

export interface Interface {
  readonly list: (directory: string) => Effect.Effect<ListResult, CatalogError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SkillCatalog") {}

const isSkillFrontmatter = (data: unknown): data is { name: string; description?: string } =>
  isRecord(data) &&
  typeof data.name === "string" &&
  (data.description === undefined || typeof data.description === "string")

const add = Effect.fnUntraced(function* (
  state: Map<string, Summary>,
  fsys: FSUtil.Interface,
  match: string,
) {
  const md = yield* Effect.tryPromise({
    try: () => ConfigMarkdown.parse(match),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) =>
      Effect.logError("failed to load skill summary", {
        skill: match,
        error: FrontmatterError.isInstance(error) ? error.data.message : error,
      }).pipe(Effect.as(undefined)),
    ),
  )
  if (!md || !isSkillFrontmatter(md.data)) return
  state.set(md.data.name, {
    name: md.data.name,
    ...(md.data.description !== undefined ? { description: md.data.description } : {}),
    location: match,
  })
})

const scan = Effect.fnUntraced(function* (
  state: Map<string, string>,
  fsys: FSUtil.Interface,
  root: string,
  pattern: string,
  opts?: { dot?: boolean; scope?: string },
) {
  const matches = yield* Effect.tryPromise({
    try: () =>
      Glob.scan(pattern, {
        cwd: root,
        absolute: true,
        include: "file",
        symlink: true,
        dot: opts?.dot,
      }),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) => {
      if (!opts?.scope) return Effect.die(error)
      return Effect.logError(`failed to scan ${opts.scope} skills`, { dir: root, error }).pipe(Effect.as([] as string[]))
    }),
  )
  for (const match of matches) state.set(match, match)
})

const discover = Effect.fn("SkillCatalog.discover")(function* (input: {
  readonly directory: string
  readonly worktree: string
  readonly config: typeof ConfigV1.Info.Type
  readonly fsys: FSUtil.Interface
  readonly global: Global.Interface
  readonly disableExternalSkills: boolean
  readonly disableClaudeCodeSkills: boolean
}) {
  const matches = new Map<string, string>()

  if (!input.disableExternalSkills) {
    const externalDirs: string[] = []
    if (!input.disableClaudeCodeSkills) externalDirs.push(CLAUDE_EXTERNAL_DIR)
    externalDirs.push(AGENTS_EXTERNAL_DIR)

    for (const dir of externalDirs) {
      const root = path.join(input.global.home, dir)
      if (!(yield* input.fsys.isDir(root))) continue
      yield* scan(matches, input.fsys, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "global" })
    }

    const upDirs = yield* input.fsys
      .up({ targets: externalDirs, start: input.directory, stop: input.worktree })
      .pipe(Effect.catch(() => Effect.succeed([] as string[])))

    for (const root of upDirs) {
      yield* scan(matches, input.fsys, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "project" })
    }
  }

  const configDirs = yield* ConfigPaths.directories(input.directory, input.worktree).pipe(
    Effect.provideService(FSUtil.Service, input.fsys),
  )
  for (const dir of configDirs) {
    yield* scan(matches, input.fsys, dir, OPENCODE_SKILL_PATTERN)
  }

  for (const item of input.config.skills?.paths ?? []) {
    const expanded = item.startsWith("~/") ? path.join(input.global.home, item.slice(2)) : item
    const dir = path.isAbsolute(expanded) ? expanded : path.join(input.directory, expanded)
    if (!(yield* input.fsys.isDir(dir))) {
      yield* Effect.logWarning("skill path not found", { path: dir })
      continue
    }
    yield* scan(matches, input.fsys, dir, SKILL_PATTERN)
  }

  for (const dirName of LOCAL_SKILL_DIR_NAMES) {
    const localDir = path.join(input.worktree, dirName)
    if (yield* input.fsys.isDir(localDir)) {
      yield* scan(matches, input.fsys, localDir, SKILL_PATTERN, { scope: `local ${dirName}` })
    }
    const ups = yield* input.fsys
      .up({ targets: [dirName], start: input.directory, stop: input.worktree })
      .pipe(Effect.catch(() => Effect.succeed([] as string[])))
    for (const root of ups) {
      yield* scan(matches, input.fsys, root, SKILL_PATTERN, { scope: `local ${dirName}` })
    }
  }

  const skills = new Map<string, Summary>()
  skills.set(CUSTOMIZE_OPENCODE_SKILL_NAME, {
    name: CUSTOMIZE_OPENCODE_SKILL_NAME,
    description: CUSTOMIZE_OPENCODE_SKILL_DESCRIPTION,
    location: "<built-in>",
  })
  // Sequential in discovery order: a later match owns a duplicate name
  // deterministically. The execution Skill owner loads matches concurrently,
  // so duplicate-name winner selection there is not a stable contract.
  for (const match of matches.values()) {
    yield* add(skills, input.fsys, match)
  }
  return Array.from(skills.values())
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const fsys = yield* FSUtil.Service
    const global = yield* Global.Service
    const projects = yield* ProjectV2.Service
    const flags = yield* RuntimeFlags.Service

    // Skill discovery is the expensive part of the picker. Cache summaries by
    // directory + skill-config revision, bounded to 32 locations. A config
    // change selects a new key; unchanged requests hit the warm cache.
    const SEP = "\u0000"
    const cache = yield* ScopedCache.make<string, ListResult>({
      capacity: 32,
      lookup: (key) =>
        Effect.gen(function* () {
          const separator = key.lastIndexOf(SEP)
          const directory = key.slice(0, separator)
          const cfg = yield* config.getForLocation({ directory })
          // Project resolution is the same Tier-1 durable location lookup used by
          // Config.getForLocation; it never materializes the execution instance.
          const project = yield* projects.resolve(AbsolutePath.make(directory))
          const worktree = project.directory
          const skills = yield* discover({
            directory,
            worktree,
            config: cfg,
            fsys,
            global,
            disableExternalSkills: flags.disableExternalSkills,
            disableClaudeCodeSkills: flags.disableClaudeCodeSkills,
          })
          return { skills, remoteSkills: "tier3" } satisfies ListResult
        }).pipe(Effect.orDie),
    })

    const list = Effect.fn("SkillCatalog.list")(function* (directory: string) {
      if (!path.isAbsolute(directory)) {
        yield* Effect.logWarning("skill catalog requires an absolute directory", { directory })
        return { skills: [], remoteSkills: "tier3" } satisfies ListResult
      }
      const result = Effect.gen(function* () {
        const cfg = yield* config.getForLocation({ directory })
        const revision = Hash.fast(JSON.stringify(cfg.skills ?? {}))
        return yield* ScopedCache.get(cache, `${directory}${SEP}${revision}`)
      })
      return yield* result.pipe(
        Effect.catchCause(
          (cause) =>
            Effect.fail(
              new CatalogError({
                safeMessage: "skill catalog resolution failed",
                errorName: String((cause as { _tag?: unknown })._tag ?? "unknown"),
              }),
            ),
        ),
      )
    })

    return Service.of({ list })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [Config.node, FSUtil.node, Global.node, ProjectV2.node, RuntimeFlags.node],
})

export * as SkillCatalog from "./catalog"
