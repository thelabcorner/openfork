import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { fileURLToPath } from "url"
import type {
  Hooks,
  PluginInput,
  Plugin as PluginInstance,
  PluginModule,
  WorkspaceAdapter as PluginWorkspaceAdapter,
} from "@opencode-ai/plugin"
import { Config } from "@/config/config"
import { ConfigPlugin } from "@/config/plugin"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { ServerAuth } from "@/server/auth"
import { loadToolModule } from "@/tool/import"
import { CodexAuthPlugin } from "./openai/codex"
import { CopilotAuthPlugin } from "./github-copilot/copilot"
import { ModalPlugin } from "./modal/modal"
import { gitlabAuthPlugin as GitlabAuthPlugin } from "opencode-gitlab-auth"
import { PoeAuthPlugin } from "opencode-poe-auth"
import { CloudflareAIGatewayAuthPlugin, CloudflareWorkersAuthPlugin } from "./cloudflare"
import { AzureAuthPlugin } from "./azure"
import { DigitalOceanAuthPlugin } from "./digitalocean"
import { XaiAuthPlugin } from "./xai"
import { CerebrasPlugin } from "./cerebras"
import { WorkBuddyPlugin } from "./workbuddy"
import { ZenPlugin, ZenGoPlugin } from "./zen"
import { SnowflakeCortexAuthPlugin } from "./snowflake-cortex"
import { ClaudeAuthPlugin } from "./claude"
import { GensparkAuthPlugin } from "./genspark"
import { Effect, Layer, Context, Fiber, Cause } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { errorMessage } from "@/util/error"
import { PluginLoader } from "./loader"
import { parsePluginSpecifier, readPluginId, readV1Plugin, resolvePluginId } from "./shared"
import { registerAdapter } from "@/control-plane/adapters"
import type { WorkspaceAdapter } from "@/control-plane/types"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstallationChannel } from "@opencode-ai/core/installation/version"
import { javascriptRuntime } from "@/util/javascript-runtime"
import { ToolActivity } from "@/wakatime/tool-activity"

type State = {
  hooks: Hooks[]
}

// Hook names that follow the (input, output) => Promise<void> trigger pattern
type TriggerName = {
  [K in keyof Hooks]-?: NonNullable<Hooks[K]> extends (input: any, output: any) => Promise<void> ? K : never
}[keyof Hooks]

type ChatMessageTransformOutput = Parameters<
  NonNullable<Hooks["experimental.chat.messages.transform"]>
>[1]

export interface Interface {
  readonly trigger: <
    Name extends TriggerName,
    Input = Parameters<Required<Hooks>[Name]>[0],
    Output = Parameters<Required<Hooks>[Name]>[1],
  >(
    name: Name,
    input: Input,
    output: Output,
  ) => Effect.Effect<Output>
  readonly list: () => Effect.Effect<Hooks[]>
  /**
   * Apply the provider-context message transform on an isolated copy.
   *
   * The hook is intentionally mutable for plugin ergonomics, but Session
   * history also carries provenance/authority fields. Never hand plugins the
   * authoritative in-memory history objects: a provider-context customization
   * must not mutate later rollback, Goal, checkpoint, or worker-root decisions.
   * No copy is paid when no transform hook is installed.
   */
  /**
   * The public plugin hook owns its SDK wire shape, while the V1 runtime owns
   * its richer persisted message schema. The transform is shape-preserving, so
   * keep the nominal bridge here at the plugin boundary instead of spreading
   * SDK/Core casts through Session callers.
   */
  readonly transformChatMessages: <M>(messages: M[]) => Effect.Effect<M[]>
  readonly init: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Plugin") {}

export function experimentalWebSocketsEnabled(input: { enabled: boolean; channel?: string }) {
  return input.enabled || ["local", "dev", "beta"].includes(input.channel ?? InstallationChannel)
}

// Built-in plugins that are directly imported (not installed from npm)
function internalPlugins(flags: RuntimeFlags.Info): PluginInstance[] {
  return [
    // Temporary rollout: pre-release builds use WebSockets by default; releases require explicit opt-in.
    (input) =>
      CodexAuthPlugin(input, {
        experimentalWebSockets: experimentalWebSocketsEnabled({ enabled: flags.experimentalWebSockets }),
      }),
    CopilotAuthPlugin,
    ModalPlugin,
    GitlabAuthPlugin,
    PoeAuthPlugin,
    CloudflareWorkersAuthPlugin,
    CloudflareAIGatewayAuthPlugin,
    AzureAuthPlugin,
    DigitalOceanAuthPlugin,
    SnowflakeCortexAuthPlugin,
    WorkBuddyPlugin,
    ZenPlugin,
    ZenGoPlugin,
    XaiAuthPlugin,
    CerebrasPlugin,
    ClaudeAuthPlugin,
    GensparkAuthPlugin,
  ]
}

function isServerPlugin(value: unknown): value is PluginInstance {
  return typeof value === "function"
}

function getServerPlugin(value: unknown) {
  if (isServerPlugin(value)) return value
  if (!value || typeof value !== "object" || !("server" in value)) return
  if (!isServerPlugin(value.server)) return
  return value.server
}

function getLegacyPlugins(mod: Record<string, unknown>) {
  const seen = new Set<unknown>()
  const result: PluginInstance[] = []

  for (const entry of Object.values(mod)) {
    if (seen.has(entry)) continue
    seen.add(entry)
    const plugin = getServerPlugin(entry)
    if (!plugin) throw new TypeError("Plugin export is not a function")
    result.push(plugin)
  }

  return result
}

async function applyPlugin(load: PluginLoader.Loaded, input: PluginInput, hooks: Hooks[]) {
  const plugin = readV1Plugin(load.mod, load.spec, "server", "detect")
  if (plugin) {
    await resolvePluginId(load.source, load.spec, load.target, readPluginId(plugin.id, load.spec), load.pkg)
    hooks.push(await (plugin as PluginModule).server(input, load.options))
    return
  }

  for (const server of getLegacyPlugins(load.mod)) {
    hooks.push(await server(input, load.options))
  }
}

function backgroundEventOnly(hook: Hooks) {
  return Object.entries(hook).every(
    ([name, value]) =>
      value == null ||
      name === "event" ||
      name === "dispose" ||
      name === "speculative" ||
      name === "speculativeUnsafeProviders",
  )
}

function disposeHooks(hooks: Hooks[]) {
  return Effect.forEach(
    hooks,
    (hook) =>
      Effect.tryPromise({
        try: () => Promise.resolve(hook.dispose?.()),
        catch: errorMessage,
      }).pipe(
        Effect.tapError((error) => Effect.logError("plugin dispose hook failed", { error })),
        Effect.ignore,
      ),
    { discard: true },
  )
}

// Tool hot-reload P1 (plugin files): re-import a plugin entry from disk, bypassing Bun's
// pathname-keyed module cache, and return the fresh module WITHOUT re-applying hooks. Callers
// extract tool defs from the fresh `default` descriptor (readV1Plugin) and apply its server()
// hook themselves; this helper never re-applies hooks.
//
// Mechanism: delegates to the registry's verified `loadToolModule` (src/tool/import.ts) — an
// in-memory Bun.build bundle (inlines relative imports and bundled deps) imported via a
// content-unique data:/blob: URL, so the result reflects the current disk state. A synchronous
// transpile pre-check surfaces syntax errors BEFORE any import, because the file:// last-resort
// fallback inside loadToolModule is module-cached by pathname and would otherwise serve a stale
// module on a failed re-bundle (tool-hot-reload §3.3/Q9: never silently miss dependency changes).
export async function reloadPluginEntry(
  entry: PluginLoader.Resolved,
): Promise<{ ok: true; mod: Record<string, unknown> } | { ok: false; error: string }> {
  if (typeof Bun === "undefined") return { ok: false, error: "Plugin hot-reload requires Bun's transpiler" }
  const file = entry.entry.startsWith("file://") ? fileURLToPath(entry.entry) : entry.entry
  try {
    // Loader must be on the CONSTRUCTOR: Bun 1.3.14 ignores the per-call `{ loader: "ts" }`
    // option (always parses JSX, rejecting TS type annotations).
    new Bun.Transpiler({ loader: "ts" }).transformSync(await Bun.file(file).text())
  } catch (error) {
    return { ok: false, error: `Failed to parse plugin entry ${entry.spec}: ${errorMessage(error)}` }
  }
  try {
    const mod = await loadToolModule(file)
    return { ok: true, mod }
  } catch (error) {
    return { ok: false, error: `Failed to reload plugin entry ${entry.spec}: ${errorMessage(error)}` }
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const config = yield* Config.Service
    const flags = yield* RuntimeFlags.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("Plugin.state")(function* (ctx) {
        const hooks: Hooks[] = []
        const backgroundHooks: Hooks[] = []
        const bridge = yield* EffectBridge.make()

        function publishPluginError(message: string) {
          bridge.fork(Effect.logError("failed to load plugin", { message }))
        }

        const { Server } = yield* Effect.promise(() => import("../server/server"))

        const serverUrl = Server.url
        const client = createOpencodeClient({
          baseUrl: serverUrl?.toString() ?? "http://localhost:4096",
          directory: ctx.directory,
          headers: ServerAuth.headers(),
          ...(serverUrl ? {} : { fetch: async (...args) => Server.Default().app.fetch(...args) }),
        })
        const cfg = yield* config.get()
        const input: PluginInput = {
          client,
          project: ctx.project,
          worktree: ctx.worktree,
          directory: ctx.directory,
          experimental_workspace: {
            register(type: string, adapter: PluginWorkspaceAdapter) {
              registerAdapter(ctx.project.id, type, adapter as WorkspaceAdapter)
            },
          },
          get serverUrl(): URL {
            return Server.url ?? new URL("http://localhost:4096")
          },
          // @ts-expect-error
          $: typeof Bun === "undefined" ? undefined : Bun.$,
          runtime: javascriptRuntime(),
        }

        // Host-owned producer: `Plugin.trigger("tool.execute.after", ...)` in
        // session/tools.ts dispatches to this hook, projecting mutation-tool
        // result metadata onto CodingActivity. It is a host seam, not a
        // user-configurable plugin, so it is registered here rather than in
        // internalPlugins() and is not suppressed by disableDefaultPlugins.
        hooks.push(ToolActivity.hooks(input, bridge))

        for (const plugin of flags.disableDefaultPlugins ? [] : internalPlugins(flags)) {
          const init = yield* Effect.tryPromise({
            try: () => plugin(input),
            catch: errorMessage,
          }).pipe(
            Effect.tapError((error) => Effect.logError("failed to load internal plugin", { name: plugin.name, error })),
            Effect.option,
          )
          if (init._tag === "Some") hooks.push(init.value)
        }

        const plugins = flags.pure ? [] : (cfg.plugin_origins ?? [])
        const sessionPlugins = plugins.filter((item) => ConfigPlugin.pluginStartupLane(item.spec) === "session")
        const backgroundPlugins = plugins.filter((item) => ConfigPlugin.pluginStartupLane(item.spec) === "background-events")
        const needsDependencyInstall = sessionPlugins.some(
          (item) => !ConfigPlugin.pluginSpecifier(item.spec).startsWith("file://"),
        )
        if (needsDependencyInstall) yield* config.waitForDependencies()

        const loadExternal = (items: typeof plugins) =>
          Effect.promise(() =>
            PluginLoader.loadExternal({
              items,
              kind: "server",
              report: {
                start(candidate) {},
                missing(candidate, _retry, message) {},
                error(candidate, _retry, stage, error, resolved) {
                  const spec = candidate.plan.spec
                  const cause = error instanceof Error ? (error.cause ?? error) : error
                  const message = stage === "load" ? errorMessage(error) : errorMessage(cause)

                  if (stage === "install") {
                    const parsed = parsePluginSpecifier(spec)
                    publishPluginError(`Failed to install plugin ${parsed.pkg}@${parsed.version}: ${message}`)
                    return
                  }

                  if (stage === "compatibility") {
                    publishPluginError(`Plugin ${spec} skipped: ${message}`)
                    return
                  }

                  if (stage === "entry") {
                    publishPluginError(`Failed to load plugin ${spec}: ${message}`)
                    return
                  }

                  publishPluginError(`Failed to load plugin ${spec}: ${message}`)
                },
              },
            }),
          )

        const loadPluginHooks = (loaded: PluginLoader.Loaded[], target: Hooks[]) =>
          Effect.forEach(
            loaded,
            (load) =>
              Effect.tryPromise({
                try: () => applyPlugin(load, input, target),
                catch: errorMessage,
              }).pipe(
                Effect.tapError((error) => Effect.logError("failed to load plugin", { path: load.spec, error })),
                Effect.ignore,
              ),
            { discard: true },
          )

        const loaded = yield* loadExternal(sessionPlugins)
        yield* loadPluginHooks(loaded, hooks)

        // Notify plugins of current config
        for (const hook of hooks) {
          yield* Effect.tryPromise({
            try: () => Promise.resolve((hook as any).config?.(cfg)),
            catch: errorMessage,
          }).pipe(
            Effect.tapError((error) => Effect.logError("plugin config hook failed", { error })),
            Effect.ignore,
          )
        }

        let backgroundFiber: Fiber.Fiber<void> | undefined
        if (backgroundPlugins.length) {
          // Background plugins are explicit opt-ins and are restricted to
          // event observation/disposal. Their dependency resolution, package
          // installation, module loading, and server() callbacks must not hold
          // the InstanceState barrier used by selected-model resolution.
          backgroundFiber = yield* Effect.gen(function* () {
            yield* config.waitForDependencies()
            const loaded = yield* loadExternal(backgroundPlugins)
            for (const plugin of loaded) {
              const pluginHooks: Hooks[] = []
              yield* loadPluginHooks([plugin], pluginHooks)
              for (const hook of pluginHooks) {
                if (backgroundEventOnly(hook)) {
                  backgroundHooks.push(hook)
                  continue
                }
                publishPluginError(`Background plugin ${plugin.spec} registered a session-critical hook; its hooks were rejected`)
                yield* disposeHooks([hook])
              }
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("background plugin lane failed", { cause: Cause.pretty(cause) }).pipe(Effect.andThen(Effect.void)),
            ),
            Effect.asVoid,
            Effect.forkScoped,
          )
        }

        const unsubscribe = yield* events.listenDirectoryAll(ctx.directory, (event) => {
          return Effect.sync(() => {
            for (const hook of hooks) {
              void hook["event"]?.({ event: { id: event.id, type: event.type, properties: event.data } as any })
            }
            for (const hook of backgroundHooks) {
              void hook["event"]?.({ event: { id: event.id, type: event.type, properties: event.data } as any })
            }
          })
        })
        yield* Effect.addFinalizer(() => unsubscribe)

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            if (backgroundFiber) yield* Fiber.interrupt(backgroundFiber).pipe(Effect.asVoid)
            yield* disposeHooks([...hooks, ...backgroundHooks])
          }),
        )

        return { hooks }
      }),
    )

    const trigger = Effect.fn("Plugin.trigger")(function* <
      Name extends TriggerName,
      Input = Parameters<Required<Hooks>[Name]>[0],
      Output = Parameters<Required<Hooks>[Name]>[1],
    >(name: Name, input: Input, output: Output) {
      if (!name) return output
      const s = yield* InstanceState.get(state)
      for (const hook of s.hooks) {
        const fn = hook[name] as any
        if (!fn) continue
        yield* Effect.promise(async () => fn(input, output))
      }
      return output
    })

    const list = Effect.fn("Plugin.list")(function* () {
      const s = yield* InstanceState.get(state)
      return s.hooks
    })

    const transformChatMessages = Effect.fn("Plugin.transformChatMessages")(function* <M>(messages: M[]) {
      const s = yield* InstanceState.get(state)
      const transforms = s.hooks.flatMap((hook) => {
        const fn = hook["experimental.chat.messages.transform"]
        return fn ? [fn] : []
      })
      if (transforms.length === 0) return messages

      const output = {
        messages: structuredClone(messages),
      } as unknown as ChatMessageTransformOutput
      for (const transform of transforms) {
        yield* Effect.promise(async () => transform({}, output))
      }
      return output.messages as unknown as M[]
    })

    const init = Effect.fn("Plugin.init")(function* () {
      yield* InstanceState.get(state)
    })

    return Service.of({ trigger, list, transformChatMessages, init })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [EventV2Bridge.node, Config.node, RuntimeFlags.node],
})

export * as Plugin from "."
