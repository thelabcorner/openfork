import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import { mergeDeep } from "remeda"
import { Global } from "@opencode-ai/core/global"
import fsNode from "fs/promises"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, modify } from "jsonc-parser"
import { InstallationPluginVersion } from "@opencode-ai/core/installation/version"
import { existsSync } from "fs"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "@opencode-ai/core/v1/config/console-state"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { InstanceState } from "@/effect/instance-state"
import { InstanceRef } from "@/effect/instance-ref"
import { Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema, ScopedCache } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import type { InstanceContext } from "../project/instance-context"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { ConfigAgentV1 } from "@opencode-ai/core/v1/config/agent"
import { RemoteAuthError } from "@opencode-ai/core/v1/config/error"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { ConfigPluginV1 } from "@opencode-ai/core/v1/config/plugin"
import { ConfigAgent } from "./agent"
import { ConfigCommand } from "./command"
import { ConfigManaged } from "./managed"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import {
  CONFIG_BASENAME,
  CONFIG_BASENAMES,
  PROJECT_CONFIG_DIRNAMES,
} from "@opencode-ai/core/storage-identity"
import { ConfigPlugin } from "./plugin"
import { ConfigVariable } from "./variable"
import { ConfigV2Compat } from "./v2-compat"
import * as AgentCatalogRevision from "@opencode-ai/core/agent/catalog-revision"
import { Npm } from "@opencode-ai/core/npm"
import { ProjectV2 } from "@opencode-ai/core/project"
import { withTransientReadRetry } from "@/util/effect-http-client"

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
function mergeConfig(target: Info, source: Info): Info {
  return mergeDeep(target, source) as Info
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  return merged
}

function normalizeLoadedConfig(data: unknown) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  return copy
}

async function substituteWellKnownRemoteConfig(input: {
  value: unknown
  dir: string
  source: string
  env: Record<string, string>
}) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return undefined

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
    env: input.env,
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
                env: input.env,
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

async function resolveLoadedPlugins<T extends { plugin?: ConfigPluginV1.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(config.plugin[i], filepath)
  }
  return config
}

type Info = ConfigV1.Info & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
}

type State = {
  config: Info
  directories: string[]
  deps: Fiber.Fiber<void>[]
  consoleState: ConsoleState
}

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  /** Resolve the effective config for an explicit directory without materializing execution state. */
  readonly getForLocation: (input: { directory: string }) => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  /** Read only the effective share policy for an explicit location without creating an execution Instance. */
  readonly sharePolicyForLocation: (input: { directory: string; worktree?: string }) => Effect.Effect<"auto" | "disabled" | undefined>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly update: (config: Info) => Effect.Effect<void>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly updateGlobalAgent: (input: {
    readonly id: string
    readonly value: ConfigAgentV1.Info | null
  }) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly invalidate: () => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

export const use = serviceUse(Service)

function globalConfigFile() {
  const candidates = [`${CONFIG_BASENAME}.jsonc`, `${CONFIG_BASENAME}.json`, "config.json"].map((file) =>
    path.join(Global.Path.config, file),
  )
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0]
}

function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
  if (!isRecord(patch)) {
    const edits = modify(input, path, patch, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  return Object.entries(patch).reduce((result, [key, value]) => patchJsonc(result, value, [...path, key]), input)
}

function replaceJsoncValue(input: string, path: string[], value: unknown): string {
  return applyEdits(
    input,
    modify(input, path, value, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    }),
  )
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  return next
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    const http = yield* HttpClient.HttpClient
    const projectV2 = yield* ProjectV2.Service

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)

    const decodeConfig = Effect.fnUntraced(function* (input: unknown, source: string) {
      const result = ConfigV2Compat.lower(normalizeLoadedConfig(input), source)
      yield* Effect.forEach(result.diagnostics, (diagnostic) =>
        Effect.logWarning("configuration compatibility diagnostic", {
          source,
          path: diagnostic.path,
          kind: diagnostic.kind,
          action: diagnostic.message,
        }),
      )
      return ConfigParse.schema(ConfigV1.Info, result.value, source)
    })

    const fetchRemoteJson = Effect.fnUntraced(function* <S extends Schema.Top>(
      url: string,
      headers: Record<string, string> | undefined,
      schema: S,
      loginOrigin: string,
    ) {
      const response = yield* HttpClient.filterStatusOk(withTransientReadRetry(http))
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.setHeaders(headers ?? {})),
        )
        .pipe(
          Effect.catch((error) => Effect.die(new Error(`failed to fetch remote config from ${url}: ${String(error)}`))),
        )
      const body = yield* response.text.pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to read remote config from ${url}: ${String(error)}`))),
      )
      // An auth proxy can answer with an HTML login page at HTTP 200 (passes filterStatusOk); treat it as a re-auth error, not a decode failure.
      const contentType = (response.headers["content-type"] ?? "").toLowerCase()
      if (contentType.includes("html") || /^\s*<!doctype|^\s*<html/i.test(body)) {
        return yield* Effect.die(new RemoteAuthError({ url: loginOrigin, remote: url }))
      }
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to decode remote config from ${url}: ${String(error)}`))),
      )
    })

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: ({ path: string } | { dir: string; source: string }) & { readOnly?: boolean },
      env?: Record<string, string>,
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options
            ? { text, type: "path", path: options.path, env }
            : { text, type: "virtual", dir: options.dir, source: options.source, env },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const data = yield* decodeConfig(parsed, source)
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema && !options.readOnly) {
        data.$schema = "https://opencode.ai/config.json"
        const updated = text.replace(/^\s*\{/, '{\n  "$schema": "https://opencode.ai/config.json",')
        yield* fs.writeFileString(options.path, updated).pipe(Effect.catch(() => Effect.void))
      }
      return data
    })

    const loadFile = Effect.fnUntraced(function* (
      filepath: string,
      env?: Record<string, string>,
      options?: { readOnly?: boolean },
    ) {
      yield* Effect.logInfo("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (!text) return {} as Info
      return yield* loadConfig(text, { path: filepath, readOnly: options?.readOnly }, env)
    })

    const loadGlobal = Effect.fnUntraced(function* (env?: Record<string, string>, options?: { readOnly?: boolean }) {
      let result: Info = {}
      // Seed the default global config with the schema for editor completion, but avoid writing when the user
      // explicitly routes config through env-provided paths or content.
      if (!options?.readOnly && !Flag.OPENCODE_CONFIG && !Flag.OPENCODE_CONFIG_DIR && !Flag.OPENCODE_CONFIG_CONTENT) {
        const file = globalConfigFile()
        if (!existsSync(file)) {
          yield* fs
            .writeWithDirs(file, JSON.stringify({ $schema: "https://opencode.ai/config.json" }, null, 2))
            .pipe(Effect.catch(() => Effect.void))
        }
      }
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "config.json"), env, options))
      for (const file of ConfigPaths.serverFilesInDirectory(Global.Path.config)) {
        result = mergeConfig(result, yield* loadFile(file, env, options))
      }

      const legacy = path.join(Global.Path.config, "config")
      if (existsSync(legacy)) {
        yield* Effect.promise(() =>
          import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            .then(async (mod) => {
              const { provider, model, ...rest } = mod.default
              if (provider && model) result.model = `${provider}/${model}`
              result["$schema"] = "https://opencode.ai/config.json"
              result = mergeConfig(result, rest)
              if (!options?.readOnly) {
                await fsNode.writeFile(path.join(Global.Path.config, "config.json"), JSON.stringify(result, null, 2))
                await fsNode.unlink(legacy)
              }
            })
            .catch(() => {}),
        )
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        Effect.tapError((error) =>
          Effect.logError("failed to load global config, using defaults", { error: String(error) }),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )
    const [cachedGlobalReadOnly, invalidateGlobalReadOnly] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal(undefined, { readOnly: true }).pipe(
        Effect.tapError((error) =>
          Effect.logError("failed to load global config for location projection", { error: String(error) }),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      return yield* cachedGlobal
    })

    const sharePolicyForLocation = Effect.fn("Config.sharePolicyForLocation")(function* (input: {
      directory: string
      worktree?: string
    }) {
      let share: Info["share"]
      let autoshare = false
      const apply = (value: unknown) => {
        if (!isRecord(value)) return
        if (value.share === "auto" || value.share === "disabled") share = value.share
        if (typeof value.autoshare === "boolean") autoshare = value.autoshare
      }
      const read = (filepath: string) =>
        Effect.gen(function* () {
          const text = yield* readConfigFile(filepath)
          if (!text) return
          const parsed = ConfigParse.jsonc(text, filepath)
          apply(normalizeLoadedConfig(parsed))
        })

      // This is the Tier-2 projection needed by session admission. It follows
      // global then explicit workspace file precedence while deliberately
      // avoiding plugin resolution, dependency installation, remote config,
      // and the execution Instance graph.
      const targets = [
        `${CONFIG_BASENAME}.jsonc`,
        `${CONFIG_BASENAME}.json`,
        ...CONFIG_BASENAMES.filter((name) => name !== CONFIG_BASENAME).flatMap((name) => [
          `${name}.jsonc`,
          `${name}.json`,
        ]),
      ]
      const globalFiles = [path.join(Global.Path.config, "config.json"), ...ConfigPaths.serverFilesInDirectory(Global.Path.config)]
      for (const file of globalFiles) yield* read(file)
      if (Flag.OPENCODE_CONFIG) yield* read(Flag.OPENCODE_CONFIG)
      if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
        const files = (
          yield* fs
            .up({ targets, start: input.directory, stop: input.worktree })
            .pipe(Effect.orDie)
        ).toReversed()
        for (const file of files) yield* read(file)
      }
      const projectConfigDirs = yield* fs
        .up({ targets: [...PROJECT_CONFIG_DIRNAMES], start: input.directory, stop: input.worktree })
        .pipe(Effect.orDie)
      const homeConfigDirs = yield* fs
        .up({ targets: [...PROJECT_CONFIG_DIRNAMES], start: Global.Path.home, stop: Global.Path.home })
        .pipe(Effect.orDie)
      const configDirs = new Set([
        Global.Path.config,
        ...projectConfigDirs,
        ...homeConfigDirs,
        ...(Flag.OPENCODE_CONFIG_DIR ? [Flag.OPENCODE_CONFIG_DIR] : []),
      ])
      for (const directory of configDirs) {
        if (!ConfigPaths.isServerConfigDirectory(directory) && directory !== Flag.OPENCODE_CONFIG_DIR) continue
        for (const file of ConfigPaths.serverFilesInDirectory(directory)) yield* read(file)
      }
      if (process.env.OPENCODE_CONFIG_CONTENT) {
        apply(ConfigParse.jsonc(process.env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT"))
      }

      // Account configuration is already materialized in the local account
      // store. Project only its share fields here; do not fetch well-known
      // remote configuration as part of Tier-1 session admission.
      const activeAccount = Option.getOrUndefined(
        yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
      )
      if (activeAccount?.active_org_id) {
        const config = yield* accountSvc
          .config(activeAccount.id, activeAccount.active_org_id)
          .pipe(Effect.catch(() => Effect.succeed(Option.none())))
        if (Option.isSome(config)) apply(config.value)
      }
      for (const directory of ConfigManaged.managedConfigDirs()) {
        if (!existsSync(directory)) continue
        for (const file of ConfigPaths.serverFilesInDirectory(directory)) yield* read(file)
      }
      const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
      if (managed) apply(ConfigParse.jsonc(managed.text, managed.source))
      if (autoshare && !share) share = "auto"
      return share === "auto" || share === "disabled" ? share : undefined
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      yield* fs.ensureDir(dir)
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            ["node_modules", "package.json", "package-lock.json", "bun.lock", ".gitignore"].join("\n"),
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied",
              () => Effect.void,
            ),
          )
      }
    })

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: Pick<InstanceContext, "directory" | "worktree">, options?: { readOnly?: boolean }) {
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        let result: Info = {}
        const authEnv: Record<string, string> = {}
        const consoleManagedProviders = new Set<string>()
        let activeOrgName: string | undefined

        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "OPENCODE_CONFIG_CONTENT") return "local"
          if (
            FSUtil.contains(ctx.directory, source) ||
            (ctx.worktree !== "/" && FSUtil.contains(ctx.worktree, source))
          )
            return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPluginV1.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const merge = (source: string, next: Info, kind?: ConfigPlugin.Scope) => {
          result = mergeConfigConcatArrays(result, next)
          return mergePluginOrigins(source, next.plugin, kind)
        }

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            authEnv[value.key] = value.token
            const wellknownURL = `${url}/.well-known/opencode`
            yield* Effect.logDebug("fetching remote config", { url: wellknownURL })
            const wellknown = yield* fetchRemoteJson(wellknownURL, undefined, ConfigV1.WellKnown, url)
            const remote = yield* Effect.promise(() =>
              substituteWellKnownRemoteConfig({
                value: wellknown.remote_config,
                dir: url,
                source: wellknownURL,
                env: authEnv,
              }),
            )
            const fetchedConfig = remote
              ? yield* Effect.gen(function* () {
                  yield* Effect.logDebug("fetching remote config", { url: remote.url })
                  const data = yield* fetchRemoteJson(remote.url, remote.headers, Schema.Json, url)
                  if (isRecord(data) && isRecord(data.config)) return data.config
                  if (isRecord(data)) return data
                  return yield* Effect.die(
                    new Error(`failed to decode remote config from ${remote.url}: expected object`),
                  )
                })
              : {}
            const remoteConfig = mergeConfig(isRecord(wellknown.config) ? wellknown.config : {}, fetchedConfig)
            if (!remoteConfig.$schema) remoteConfig.$schema = "https://opencode.ai/config.json"
            const source = wellknownURL
            const next = yield* loadConfig(
              JSON.stringify(remoteConfig),
              {
                dir: path.dirname(source),
                source,
              },
              authEnv,
            )
            yield* merge(source, next, "global")
            yield* Effect.logDebug("loaded remote config from well-known", { url })
          }
        }

        const global = Object.keys(authEnv).length
          ? yield* loadGlobal(authEnv, options)
          : options?.readOnly
            ? yield* cachedGlobalReadOnly
            : yield* getGlobal()
        yield* merge(Global.Path.config, global, "global")

        if (Flag.OPENCODE_CONFIG) {
          yield* merge(Flag.OPENCODE_CONFIG, yield* loadFile(Flag.OPENCODE_CONFIG, authEnv, options))
          yield* Effect.logDebug("loaded custom config", { path: Flag.OPENCODE_CONFIG })
        }

        if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
          for (const file of yield* ConfigPaths.serverFiles(ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
            yield* merge(file, yield* loadFile(file, authEnv, options), "local")
          }
        }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        const directories = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)

        if (Flag.OPENCODE_CONFIG_DIR) {
          yield* Effect.logDebug("loading config from OPENCODE_CONFIG_DIR", { path: Flag.OPENCODE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void>[] = []

        for (const dir of directories) {
          if (ConfigPaths.isServerConfigDirectory(dir) || dir === Flag.OPENCODE_CONFIG_DIR) {
            for (const source of ConfigPaths.serverFilesInDirectory(dir)) {
              yield* Effect.logDebug(`loading config from ${source}`)
              yield* merge(source, yield* loadFile(source, authEnv, options))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }

          if (!options?.readOnly) yield* ensureGitignore(dir).pipe(Effect.orDie)

           // These four directory searches are independent. Running them
           // serially multiplied filesystem traversal latency on a cold
           // project switch, especially across Windows symlinked config roots.
           // Resolve in parallel, then merge in the original precedence order
           // so agent/mode overrides and plugin provenance remain deterministic.
           const discoveryStarted = performance.now()
           const [commands, agents, modes, list] = yield* Effect.promise(() =>
             Promise.all([
               ConfigCommand.load(dir),
               ConfigAgent.load(dir),
               ConfigAgent.loadMode(dir),
               ConfigPlugin.load(dir),
             ]),
           )
           const discoveryMs = Math.round(performance.now() - discoveryStarted)
           if (discoveryMs >= 250) {
             yield* Effect.logWarning("slow config directory discovery", { dir, ms: discoveryMs })
           }
           result.command = mergeDeep(result.command ?? {}, commands)
           result.agent = mergeDeep(result.agent ?? {}, agents)
           result.agent = mergeDeep(result.agent ?? {}, modes)
           // Auto-discovered plugins under .openfork/plugin(s) (or a legacy
           // .opencode/plugin(s) source) are already local file specifications.
           yield* mergePluginOrigins(dir, list)

          // The plugin API package is a runtime dependency for plugins owned by
          // this directory. Installing it in every discovered config directory
          // makes an ordinary project open invoke Arborist even when the
          // directory only contains skills, commands, or no user config at all.
          // Keep setup scoped to the directory that actually contributed a
          // configured or auto-discovered plugin.
          const hasPluginInDirectory =
            list.length > 0 ||
            (result.plugin_origins ?? []).some((origin) => {
              if (origin.source === dir) return true
              if (!path.isAbsolute(origin.source)) return false
              return path.resolve(path.dirname(origin.source)) === path.resolve(dir)
            })
          if (!options?.readOnly && hasPluginInDirectory) {
            const dep = yield* npmSvc
              .install(dir, {
                add: [
                  {
                    name: "@opencode-ai/plugin",
                    version: InstallationPluginVersion,
                  },
                ],
              })
              .pipe(
                Effect.exit,
                Effect.tap((exit) =>
                  Exit.isFailure(exit)
                    ? Effect.logWarning("background dependency install failed", { dir, error: String(exit.cause) })
                    : Effect.void,
                ),
                Effect.asVoid,
                Effect.forkDetach,
              )
            deps.push(dep)
          }
        }

        if (process.env.OPENCODE_CONFIG_CONTENT) {
          const source = "OPENCODE_CONFIG_CONTENT"
          const next = yield* loadConfig(process.env.OPENCODE_CONFIG_CONTENT, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "local")
          yield* Effect.logDebug("loaded custom config from OPENCODE_CONFIG_CONTENT")
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              if (!options?.readOnly) {
                process.env["OPENCODE_CONSOLE_TOKEN"] = tokenOpt.value
                yield* env.set("OPENCODE_CONSOLE_TOKEN", tokenOpt.value)
              }
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
                readOnly: options?.readOnly,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) =>
              Effect.logDebug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              }),
            ),
          )
        }

        for (const managedDir of ConfigManaged.managedConfigDirs()) {
          if (existsSync(managedDir)) {
            for (const source of ConfigPaths.serverFilesInDirectory(managedDir)) {
              yield* merge(source, yield* loadFile(source, undefined, options), "global")
            }
          }
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          result = mergeConfigConcatArrays(
            result,
            yield* loadConfig(managed.text, {
              dir: path.dirname(managed.source),
              source: managed.source,
              readOnly: options?.readOnly,
            }),
          )
        }

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.OPENCODE_PERMISSION) {
          try {
            const raw = JSON.parse(Flag.OPENCODE_PERMISSION) as unknown
            const migrated = ConfigParse.schema(ConfigPermissionV1.Info, raw, "OPENCODE_PERMISSION")
            result.permission = mergeDeep(result.permission ?? {}, migrated)
          } catch (err) {
            yield* Effect.logWarning("OPENCODE_PERMISSION contains invalid JSON, skipping", { err })
          }
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermissionV1.Action> = {}
          const migratedTools = ConfigPermissionV1.normalizeLegacyKeys(result.tools)
          for (const [tool, enabled] of Object.entries(migratedTools)) {
            const action: ConfigPermissionV1.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              perms.edit = action
              continue
            }
            perms[tool] = action
          }
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        if (!result.username) {
          try {
            result.username = os.userInfo().username || "user"
          } catch (err) {
            yield* Effect.logWarning("failed to read system username, using fallback", { err })
            result.username = "user"
          }
        }

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.OPENCODE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.OPENCODE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        return {
          config: result,
          directories,
          deps,
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(FSUtil.Service, fs),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        return yield* loadInstanceState(ctx).pipe(Effect.orDie)
      }),
    )

    // GET /config is a Tier-2 read. Cache its effective location projection
    // independently from InstanceState so the HTTP route can share work without
    // opening the execution graph. The bound keeps unopened-project config from
    // accumulating without limit.
    const locationConfigCache = yield* ScopedCache.make<string, Info>({
      capacity: 32,
      lookup: (directory) =>
        Effect.gen(function* () {
          const project = yield* projectV2.resolve(AbsolutePath.make(directory))
          const state = yield* loadInstanceState(
            { directory, worktree: project.directory },
            { readOnly: true },
          )
          return state.config
        }).pipe(Effect.orDie),
    })

    const get = Effect.fn("Config.get")(function* () {
      return yield* InstanceState.use(state, (s) => s.config)
    })

    const getForLocation = Effect.fn("Config.getForLocation")(function* (input: { directory: string }) {
      if (!path.isAbsolute(input.directory)) {
        return yield* Effect.die(new Error("Config.getForLocation requires an absolute directory"))
      }
      const directory = FSUtil.resolve(input.directory)
      return yield* ScopedCache.get(locationConfigCache, directory).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit) ? ScopedCache.invalidate(locationConfigCache, directory) : Effect.void,
        ),
      )
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.asVoid),
      )
    })

    const update = Effect.fn("Config.update")(function* (config: Info) {
      const dir = yield* InstanceState.directory
      const file = path.join(dir, "config.json")
      const existing = yield* loadFile(file)
      const text = yield* readConfigFile(file)
      const original = text ? ConfigParse.jsonc(text, file) : writable(existing)
      yield* fs
        .writeFileString(
          file,
          JSON.stringify(mergeDeep(isRecord(original) ? original : writable(existing), writable(config)), null, 2),
        )
        .pipe(Effect.orDie)
      yield* invalidate()
    })

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      // A changed config write retires every Tier-2 catalog built from the
      // previous configuration. Bump the catalog fence before invalidating the
      // caches so a response-ordered read cannot observe the old catalog.
      AgentCatalogRevision.bump()
      yield* invalidateGlobal
      yield* invalidateGlobalReadOnly
      yield* ScopedCache.invalidateAll(locationConfigCache)
      // Config is location-scoped. Invalidating only the process-global config
      // cache leaves this directory's already-materialized InstanceState stale
      // after a local config write.
      // Global config edits and test cleanup can invalidate config without an
      // active workspace Instance. Keep the process/location projections fresh
      // in that case; invalidate the instance projection only when its owner is
      // present in the request context.
      if (yield* InstanceRef) yield* InstanceState.invalidate(state)
    })

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"
      const patch = writableGlobal(config)

      let next: Info
      let changed: boolean
      if (!file.endsWith(".jsonc")) {
        const existing = ConfigParse.jsonc(before, file)
        ConfigParse.schema(ConfigV1.Info, ConfigV2Compat.lower(normalizeLoadedConfig(existing), file).value, file)
        const merged = mergeDeep(isRecord(existing) ? existing : {}, patch)
        const serialized = JSON.stringify(merged, null, 2)
        next = yield* decodeConfig(merged, file)
        changed = serialized !== before
        if (changed) yield* fs.writeFileString(file, serialized).pipe(Effect.orDie)
      } else {
        const updated = patchJsonc(before, patch)
        next = yield* decodeConfig(ConfigParse.jsonc(updated, file), file)
        changed = updated !== before
        if (changed) yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
      }

      if (changed) yield* invalidate()
      return { info: next, changed }
    })

    const updateGlobalAgent = Effect.fn("Config.updateGlobalAgent")(function* (input: {
      readonly id: string
      readonly value: ConfigAgentV1.Info | null
    }) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"

      let next: Info
      let changed: boolean
      if (!file.endsWith(".jsonc")) {
        const parsed = ConfigParse.jsonc(before, file)
        ConfigParse.schema(ConfigV1.Info, ConfigV2Compat.lower(normalizeLoadedConfig(parsed), file).value, file)
        const existing = isRecord(parsed) ? { ...parsed } : {}
        const currentAgents = isRecord(existing.agent) ? { ...existing.agent } : {}
        if (input.value === null) delete currentAgents[input.id]
        else currentAgents[input.id] = input.value
        if (Object.keys(currentAgents).length === 0) delete existing.agent
        else existing.agent = currentAgents
        const serialized = JSON.stringify(existing, null, 2)
        next = yield* decodeConfig(existing, file)
        changed = serialized !== before
        if (changed) yield* fs.writeFileString(file, serialized).pipe(Effect.orDie)
      } else {
        const updated = replaceJsoncValue(before, ["agent", input.id], input.value === null ? undefined : input.value)
        next = yield* decodeConfig(ConfigParse.jsonc(updated, file), file)
        changed = updated !== before
        if (changed) yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
      }

      if (changed) yield* invalidate()
      return { info: next, changed }
    })

    return Service.of({
      get,
      getForLocation,
      getGlobal,
      sharePolicyForLocation,
      getConsoleState,
      update,
      updateGlobal,
      updateGlobalAgent,
      invalidate,
      directories,
      waitForDependencies,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [FSUtil.node, Auth.node, Account.node, Env.node, Npm.node, ProjectV2.node, httpClient],
})

export * as Config from "./config"
