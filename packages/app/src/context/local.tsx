import { createSimpleContext } from "@opencode-ai/ui/context"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { useParams } from "@solidjs/router"
import { batch, createEffect, createMemo, onCleanup, startTransition } from "solid-js"
import { createStore } from "solid-js/store"
import { useModels } from "@/context/models"
import { useSettings } from "@/context/settings"
import { useProviders } from "@/hooks/use-providers"
import { resolveDefaultModel } from "@/hooks/provider-catalog"
import { Persist, persisted } from "@/utils/persist"
import { isPrimarySelectableAgent, resolveAgent, shouldShowAgentSelector } from "./local-agent"
import { cycleModelVariant, getConfiguredAgentVariant, resolveModelVariant } from "./model-variant"
import { useSDK } from "./sdk"
import { useSync } from "./sync"
import { useServerSDK } from "./server-sdk"
import { ScopedKey, type ServerScope } from "@/utils/server-scope"
import { splitModelIDForProvider } from "@/utils/model-account-identity"
import { Model as ModelContract } from "@opencode-ai/schema/model"
import type { Info as ProviderRouteIntentInfo } from "@opencode-ai/schema/model-select/provider-route-intent"

export type ModelKey = { providerID: string; modelID: string; variant?: string; routeIntent?: ProviderRouteIntentInfo }

type State = {
  agent?: string
  model?: ModelKey
  variant?: string | null
}

type Saved = {
  session: Record<string, State | undefined>
}

const WORKSPACE_KEY = "__workspace__"
const handoff = new Map<string, State>()

const handoffKey = (scope: ServerScope, dir: string, id: string) => ScopedKey.from(scope, dir, id)

type ComposerModelWriteOptions = {
  recent?: boolean
  clearRouteIntent?: boolean
  variant?: string | null
}
type ComposerModelWriter = (
  sessionID: string,
  model: ModelKey | undefined,
  options?: ComposerModelWriteOptions,
) => void

const composerModelWriters = new Map<string, ComposerModelWriter>()
const composerWriterKey = (scope: ServerScope, dir: string) => ScopedKey.from(scope, dir)

/**
 * Commit a model selection to another session's composer without owning a
 * `useLocal` context for that session. Bulk group model actions use this so
 * every member gets the same recent / route-intent / variant handling as the
 * composer picker in `dialog-select-model.tsx`, not just a prompt-draft write.
 */
export function commitSessionComposerModel(input: {
  scope: ServerScope
  directory: string
  sessionID: string
  model: ModelKey | undefined
  variant?: string | null
  recent?: boolean
}) {
  const writer = composerModelWriters.get(composerWriterKey(input.scope, input.directory))
  if (writer) {
    writer(input.sessionID, input.model, { recent: input.recent, variant: input.variant })
    return
  }
  // No mounted composer for this workspace: the target session adopts the
  // selection through the cross-session handoff when it next opens there.
  handoff.set(handoffKey(input.scope, input.directory, input.sessionID), {
    model: input.model ? { ...input.model } : undefined,
    variant: input.variant ?? null,
  })
}

const migrate = (value: unknown) => {
  if (!value || typeof value !== "object") return { session: {} }

  const item = value as {
    session?: Record<string, State | undefined>
    pick?: Record<string, State | undefined>
  }

  if (item.session && typeof item.session === "object") return { session: item.session }
  if (!item.pick || typeof item.pick !== "object") return { session: {} }

  return {
    session: Object.fromEntries(Object.entries(item.pick).filter(([key]) => key !== WORKSPACE_KEY)),
  }
}

const clone = (value: State | undefined) => {
  if (!value) return
  return {
    ...value,
    model: value.model ? { ...value.model } : undefined,
  } satisfies State
}

function inheritRouteIntent(item: ModelKey | undefined, previous: ModelKey | undefined) {
  if (!item || item.routeIntent || previous?.providerID !== item.providerID || previous.routeIntent?.kind !== "strategy")
    return item
  if (splitModelIDForProvider(item.modelID, item.providerID).accountID) return item
  return { ...item, routeIntent: previous.routeIntent }
}

export const { use: useLocal, provider: LocalProvider } = createSimpleContext({
  name: "Local",
  init: () => {
    const params = useParams()
    const sdk = useSDK()
    const sync = useSync()
    const serverSDK = useServerSDK()
    const providers = useProviders(() => sdk().directory)
    const models = useModels()
    const settings = useSettings()

    const id = createMemo(() => params.id || undefined)
    const list = createMemo(() => sync().data.agent.filter(isPrimarySelectableAgent))
    const agentsVisible = createMemo(() => shouldShowAgentSelector(list(), settings.visibility.customAgents()))
    const connected = createMemo(() => new Set(providers.connected().map((item) => item.id)))

    const [saved, setSaved, , savedReady] = persisted(
      {
        ...Persist.serverWorkspace(serverSDK().scope, sdk().directory, "model-selection", ["model-selection.v1"]),
        migrate,
      },
      createStore<Saved>({
        session: {},
      }),
    )

    const [store, setStore] = createStore<{
      current?: string
      draft?: State
      promoting?: State
      last?: {
        type: "agent" | "model" | "variant"
        agent?: string
        model?: ModelKey | null
        variant?: string | null
      }
    }>({
      current: list()[0]?.name,
      draft: undefined,
      last: undefined,
    })

    const validModel = (model: ModelKey) => {
      const provider = providers.all().get(model.providerID)
      if (!provider || !connected().has(model.providerID)) return false
      const exact = provider.models[model.modelID]
      if (exact) return ModelContract.isLanguageModel(provider.id, exact)
      // Account-qualified ids (for example `model@zen-…`) are routing
      // metadata decoded server-side by provider-specific routing;
      // validate the base model id so a pinned account isn't silently
      // snapped back to the previous model. Unknown providers return the id
      // unchanged, preserving the strict check for everyone else.
      const base = splitModelIDForProvider(model.modelID, model.providerID).baseModelID
      const resolved = provider.models[base]
      return (
        base !== model.modelID &&
        resolved !== undefined &&
        ModelContract.isLanguageModel(provider.id, resolved)
      )
    }

    const firstModel = (...items: Array<() => ModelKey | undefined>) => {
      for (const item of items) {
        const model = item()
        if (!model) continue
        if (validModel(model)) return model
      }
    }

    const pickAgent = (name: string | undefined) => {
      return resolveAgent(list(), name)
    }

    createEffect(() => {
      const items = list()
      if (items.length === 0) {
        if (store.current !== undefined) setStore("current", undefined)
        return
      }
      if (items.some((item) => item.name === store.current)) return
      setStore("current", items[0]?.name)
    })

    const scope = createMemo<State | undefined>(() => {
      const session = id()
      if (!session) return store.draft ?? store.promoting
      return saved.session[session] ?? handoff.get(handoffKey(serverSDK().scope, sdk().directory, session))
    })

    createEffect(() => {
      const session = id()
      if (!session) return

      const key = handoffKey(serverSDK().scope, sdk().directory, session)
      const next = handoff.get(key)
      if (!next) return
      if (saved.session[session] !== undefined) {
        handoff.delete(key)
        setStore("promoting", undefined)
        return
      }

      setSaved("session", session, clone(next))
      handoff.delete(key)
      setStore("promoting", undefined)
    })

    const configuredModel = () => {
      const model = resolveDefaultModel(providers.defaultModel(), sync().data.config.model)
      if (!model) return
      if (validModel(model)) return model
    }

    const recentModel = () => {
      for (const item of models.recent.list()) {
        if (validModel(item)) return item
      }
    }

    const defaultModel = () => {
      const defaults = providers.default()
      for (const provider of providers.connected()) {
        const configured = defaults[provider.id]
        if (configured) {
          const model = { providerID: provider.id, modelID: configured }
          if (validModel(model)) return model
        }

        const first = Object.values(provider.models).find(
          (model) => ModelContract.isLanguageModel(provider.id, model),
        )
        if (!first) continue
        const model = { providerID: provider.id, modelID: first.id }
        if (validModel(model)) return model
      }
    }

    const fallback = createMemo<ModelKey | undefined>(() => configuredModel() ?? recentModel() ?? defaultModel())

    const agent = {
      list,
      visible: agentsVisible,
      // Only an explicitly saved per-Session choice overrides the assigned
      // worker agent. A global last-used agent cannot silently take over a
      // delegated worker when its composer first opens.
      explicitSession() {
        const session = id()
        return session ? saved.session[session]?.agent : undefined
      },
      current() {
        return pickAgent(agentsVisible() ? (scope()?.agent ?? store.current) : "build")
      },
      set(name: string | undefined) {
        const item = pickAgent(name)
        if (!item) {
          setStore("current", undefined)
          return
        }

        batch(() => {
          setStore("current", item.name)
          setStore("last", {
            type: "agent",
            agent: item.name,
            model: item.model,
            variant: item.variant ?? null,
          })
          const prev = scope()
          const next = {
            agent: item.name,
            model: item.model ?? prev?.model,
            variant: item.variant ?? prev?.variant,
          } satisfies State
          const session = id()
          if (session) {
            setSaved("session", session, next)
            return
          }
          setStore("draft", next)
        })
      },
      move(direction: 1 | -1) {
        const items = list()
        if (items.length === 0) {
          setStore("current", undefined)
          return
        }

        let next = items.findIndex((item) => item.name === agent.current()?.name) + direction
        if (next < 0) next = items.length - 1
        if (next >= items.length) next = 0
        const item = items[next]
        if (!item) return
        agent.set(item.name)
      },
    }

    const currentKey = () =>
      firstModel(
        () => scope()?.model,
        () => agent.current()?.model,
        fallback,
      )
    const current = () => {
      const item = currentKey()
      if (!item) return
      return models.find(item)
    }

    const configured = () => {
      const item = agent.current()
      const model = current()
      if (!item || !model) return
      return getConfiguredAgentVariant({
        agent: { model: item.model, variant: item.variant },
        model: { providerID: model.provider.id, modelID: model.id, variants: model.variants },
      })
    }

    const selected = () => scope()?.variant

    const snapshot = () => {
      const model = current()
      const key = currentKey()
      return {
        agent: agent.current()?.name,
        model: model
          ? {
              providerID: model.provider.id,
              modelID: model.id,
              ...(key?.routeIntent ? { routeIntent: key.routeIntent } : {}),
            }
          : undefined,
        variant: selected(),
      } satisfies State
    }

    const write = (next: Partial<State>) => {
      const state = {
        ...(scope() ?? { agent: agent.current()?.name }),
        ...next,
      } satisfies State

      const session = id()
      if (session) {
        setSaved("session", session, state)
        return
      }
      setStore("draft", state)
    }

    // Writes the same composer state as `write`, but to an explicit session
    // id in this workspace rather than the route's current session. This is
    // backing storage for `commitSessionComposerModel`.
    const writeFor = (target: string, next: Partial<State>) => {
      setSaved("session", target, {
        ...(saved.session[target] ?? { agent: agent.current()?.name }),
        ...next,
      } satisfies State)
    }

    const commitModel = (
      item: ModelKey | undefined,
      options: { recent?: boolean; clearRouteIntent?: boolean } | undefined,
      target: string | undefined,
    ) => {
      batch(() => {
        const previous = target ? saved.session[target]?.model : currentKey()
        const next = options?.clearRouteIntent ? item : inheritRouteIntent(item, previous)
        // `last` feeds this composer's undo/telemetry; only the route's own
        // selection should update it, never a bulk write to a sibling session.
        if (!target || target === id()) {
          setStore("last", {
            type: "model",
            agent: agent.current()?.name,
            model: item ?? null,
            variant: selected(),
          })
        }
        if (target) writeFor(target, { model: next })
        else write({ model: next })
        if (!next) return
        models.setVisibility(next, true)
        if (!options?.recent) return
        models.recent.push(next)
      })
    }

    const commitVariantFor = (value: string | undefined, target: string | undefined) => {
      startTransition(() =>
        batch(() => {
          const modelForVariant = target ? saved.session[target]?.model : currentKey()
          if (!target || target === id()) {
            setStore("last", {
              type: "variant",
              agent: agent.current()?.name,
              model: modelForVariant
                ? { providerID: modelForVariant.providerID, modelID: modelForVariant.modelID }
                : null,
              variant: value ?? null,
            })
          }
          if (target) writeFor(target, { variant: value ?? null })
          else write({ variant: value ?? null })
          if (modelForVariant) {
            models.variant.set(
              { providerID: modelForVariant.providerID, modelID: modelForVariant.modelID },
              value ?? undefined,
            )
          }
        }),
      )
    }

    const recent = createMemo(() => models.recent.list().map(models.find).filter(Boolean))

    const model = {
      ready: models.ready,
      current,
      routeIntent: {
        current: () => currentKey()?.routeIntent,
      },
      recent,
      list: models.list,
      cycle(direction: 1 | -1) {
        const items = recent()
        const item = current()
        if (!item) return

        const index = items.findIndex((entry) => entry?.provider.id === item.provider.id && entry?.id === item.id)
        if (index === -1) return

        let next = index + direction
        if (next < 0) next = items.length - 1
        if (next >= items.length) next = 0

        const entry = items[next]
        if (!entry) return
        model.set({ providerID: entry.provider.id, modelID: entry.id })
      },
      set(item: ModelKey | undefined, options?: { recent?: boolean; clearRouteIntent?: boolean }) {
        // Model selection is execution input, not merely presentation state.
        // Commit it synchronously so an immediate composer submit snapshots the
        // model the picker just selected instead of the previous session model.
        commitModel(item, options, undefined)
      },
      visible(item: ModelKey) {
        return models.visible(item)
      },
      setVisibility(item: ModelKey, visible: boolean) {
        models.setVisibility(item, visible)
      },
      favorite: {
        isFavorite(item: ModelKey) {
          return models.favorite.isFavorite(item)
        },
        toggle(item: ModelKey) {
          models.favorite.toggle(item)
        },
      },
      subProvider: {
        current() {
          const model = current()
          if (!model) return
          return models.subProvider.get({ providerID: model.provider.id, modelID: model.id })
        },
        get(item: ModelKey) {
          return models.subProvider.get({ providerID: item.providerID, modelID: item.modelID })
        },
        set(item: ModelKey, value: string | undefined) {
          models.subProvider.set({ providerID: item.providerID, modelID: item.modelID }, value)
        },
      },
      order: {
        get(section: string) {
          return models.order.get(section)
        },
        set(section: string, keys: string[]) {
          models.order.set(section, keys)
        },
        clear(section: string) {
          models.order.clear(section)
        },
      },
      variant: {
        configured,
        selected,
        current() {
          const resolved = resolveModelVariant({
            variants: this.list(),
            selected: this.selected(),
            configured: this.configured(),
          })
          if (resolved) return resolved
          const model = current()
          if (!model) return
          const saved = models.variant.get({ providerID: model.provider.id, modelID: model.id })
          if (saved && this.list().includes(saved)) return saved
        },
        list() {
          const item = current()
          if (!item?.variants) return []
          return Object.keys(item.variants)
        },
        set(value: string | undefined) {
          commitVariantFor(value, undefined)
        },
        cycle() {
          const items = this.list()
          if (items.length === 0) return
          this.set(
            cycleModelVariant({
              variants: items,
              selected: this.selected(),
              configured: this.configured(),
            }),
          )
        },
      },
    }

    const result = {
      slug: createMemo(() => base64Encode(sdk().directory)),
      model,
      agent,
      session: {
        ready: savedReady,
        reset() {
          setStore({ draft: undefined, promoting: undefined })
        },
        promote(dir: string, session: string, state?: State) {
          const next = clone(state ?? snapshot())
          if (!next) return
          const key = handoffKey(serverSDK().scope, dir, session)
          handoff.set(key, next)

          if (dir === sdk().directory) {
            setSaved("session", session, next)
          }

          setStore("promoting", next)
          setStore("draft", undefined)
        },
        restore(msg: { sessionID: string; agent: string; model: ModelKey }) {
          const session = id()
          if (!session) return
          if (msg.sessionID !== session) return
          if (saved.session[session] !== undefined) return
          if (handoff.has(handoffKey(serverSDK().scope, sdk().directory, session))) return

          setSaved("session", session, {
            agent: msg.agent,
            model: msg.model,
            variant: msg.model?.variant ?? null,
          })
        },
      },
    }

    const writerKey = composerWriterKey(serverSDK().scope, sdk().directory)
    const writer: ComposerModelWriter = (sessionID, model, options) => {
      commitModel(model, { recent: options?.recent, clearRouteIntent: options?.clearRouteIntent }, sessionID)
      if (options && "variant" in options) commitVariantFor(options.variant ?? undefined, sessionID)
    }
    composerModelWriters.set(writerKey, writer)
    onCleanup(() => {
      if (composerModelWriters.get(writerKey) === writer) composerModelWriters.delete(writerKey)
    })

    return result
  },
})

export type ModelSelection = ReturnType<typeof useLocal>["model"]
