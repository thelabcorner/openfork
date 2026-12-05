import { Popover as Kobalte } from "@kobalte/core/popover"
import {
  batch,
  Component,
  ComponentProps,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  JSX,
  on,
  onCleanup,
  Show,
} from "solid-js"
import { createStore } from "solid-js/store"
import { createVirtualizer, defaultRangeExtractor } from "@tanstack/solid-virtual"
import { useLocal } from "@/context/local"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { popularProviders } from "@/hooks/use-providers"
import { Button } from "@opencode-ai/ui/button"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { ScrollView } from "@opencode-ai/ui/scroll-view"
import { Spinner } from "@opencode-ai/ui/spinner"
import { Tag } from "@opencode-ai/ui/tag"
import { Dialog } from "@opencode-ai/ui/dialog"
import { List } from "@opencode-ai/ui/list"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { Icon } from "@opencode-ai/ui/v2/icon"
import { Tag as TagV2 } from "@opencode-ai/ui/v2/badge-v2"
import { MenuV2 } from "@opencode-ai/ui/v2/menu-v2"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { ModelTooltip, formatCostPerMillion } from "./model-tooltip"
import {
  getOpenRouterEndpoints,
  normalizeOpenRouterEndpoints,
  peekOpenRouterEndpoints,
  type OpenRouterEndpoint,
} from "@/utils/openrouter-endpoints"
import {
  endpointCacheHit,
  endpointHeadlinePrice,
  endpointThroughput,
  rankOpenRouterEndpoints,
} from "@/utils/openrouter-endpoint-ranking"
import { showToast } from "@/utils/toast"
import { useLanguage } from "@/context/language"
import { decode64 } from "@/utils/base64"
import { handleDocumentSearchKeydown } from "@/utils/search-keydown"
import { createMenuDismissController } from "@/utils/menu-dismiss-controller"
import { createEventListener } from "@solid-primitives/event-listener"
import { DragDropProvider, PointerSensor } from "@dnd-kit/solid"
import { isSortable, useSortable } from "@dnd-kit/solid/sortable"
import { AutoScroller, Feedback, PointerActivationConstraints } from "@dnd-kit/dom"
import { RestrictToVerticalAxis } from "@dnd-kit/abstract/modifiers"
import { RestrictToElement } from "@dnd-kit/dom/modifiers"
import { arrayMove } from "@dnd-kit/helpers"
import {
  filterPreparedModelGroupsForSearch,
  prepareModelGroupSearchFields,
  selectModelSections,
  type ModelSectionSelection,
} from "./dialog-select-model-search"
import { applySectionOrder } from "./dialog-select-model-order"
import {
  excludeModelSectionRows,
  indexSelectorRows,
  reconcileVirtualModelRows,
  type SelectorVirtualRow,
} from "./dialog-select-model-navigation"
import {
  createModelSearchOrderIndexCache,
  createDisplayModelProjector,
  fingerprintModelCatalog,
  orderModelSearchMatches,
  orderModelSearchMatchesIndexed,
  pricingFallbackForCatalog,
  sortModelsForFirstPaint,
  sortWorkBuddyCreditModels,
  type WorkBuddySortRate,
} from "./dialog-select-model-sorting"
import { useForkUsage, type CapacityWindow, type GeneralUsageView } from "@/context/fork-usage"
import type { ForkCapacityPredictiveRange, ForkCapacityWindowCapacity } from "@/utils/fork-client"
import { useWorkBuddyUsage, type WorkBuddyModelUsage } from "@/hooks/use-workbuddy-usage"
import { useGensparkUsage, formatCreditsPerMillion, type GensparkModelUsage } from "@/hooks/use-genspark-usage"
import { WorkBuddyFreeBadge, workBuddyFreeLabel } from "./workbuddy-free-badge"
import { useLayout } from "@/context/layout"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { pickerHasWorkBuddy, refreshWorkBuddyCatalog, shouldSyncWorkBuddyProviderCatalog, useWorkBuddyPromotionClock, workBuddyPublishedRateFor } from "@/utils/workbuddy-catalog-refresh"
import { usePersonalUsage } from "@/context/personal-usage"
import { useLimits } from "@/hooks/use-limits"
import { useNow } from "@/hooks/use-now"
import { useOpenRouterFreeUsage } from "@/hooks/use-openrouter-free-usage"
import type { FreeUsageReport } from "@/utils/openrouter-free-usage"
import { colorFor } from "./usage-gauge-v2"
import { toneForRemaining } from "@/utils/limits-format"
import {
  collapseAccountVariants,
  groupForModelID,
  indexModelGroups,
  type ModelGroup,
  variantForAccount,
} from "./dialog-select-model-accounts"
import { MULTI_ACCOUNT_PROVIDERS } from "@/utils/multi-account-providers"
import { splitModelIDForProvider } from "@/utils/model-account-identity"
import { AccountOptionList, accountLabelForVariant, type AccountOptionUsage } from "./model-account-submenu"
import {
  hostedAccountDisplayGroup,
  hostedAccountRosterRevision,
  hostedAccountStillVisible,
  hostedAccountRoutingStrategies,
  isAccountRoutingProvider,
  isHostedAccountProvider,
  pinnedHostedAccount,
  showAccountSubmenu,
  showsProviderDefaultRow,
} from "./model-hosted-account-selection"
import { ModelStretchBar, stretchTone } from "./model-stretch-bar"
import {
  getUsageTables,
  collectThresholdPricingFromIndex,
  prepareThresholdIndex,
  type PricingEntry,
} from "@/utils/model-usage-profile"
import {
  deepSeekRatePeriod,
  isDeepSeekPeakPricedModel,
  officialPricingFor,
  type OfficialModelPricing,
  type TimeRegimePricing,
} from "@/utils/model-peak-pricing"
import { isUnlimitedModel, stripUnlimitedSuffix, hasPublishedPricing } from "@/utils/model-badges"
import {
  compareByCheapness,
  resolveEffectiveCost,
  sortByCheapness,
  isFreeModel,
} from "@/utils/model-cost"
import { rankingWorkloadKey, rankingWorkloadsFor } from "@/utils/model-ranking"
import { fetchIntelligenceSnapshot, indexIntelligence, intelligenceForModel, resolveIntelligenceForModel, sortByIntelligence, type IntelligenceReferenceModel, type IntelligenceSnapshot, type ModelSortMode } from "@/utils/artificial-analysis-intelligence"
import { buildStandardWorkloadCorpus, type CorpusBands } from "@/utils/model-usage-yield"
import { evaluateGeneralUsageYield } from "@/utils/model-general-yield"
import type { Strategy as ProviderRouteStrategy } from "@opencode-ai/schema/model-select/provider-route-intent"
import { effectiveStrategy } from "@opencode-ai/schema/model-select/provider-route-intent"

type LocalModelState = ReturnType<typeof useLocal>["model"]
export type ModelSelectorModelState = Pick<
  LocalModelState,
  "current" | "recent" | "list" | "set" | "visible" | "favorite"
> & {
  /** Session/composer selections persist route policy; config-only pickers may omit it. */
  routeIntent?: LocalModelState["routeIntent"]
  subProvider: Pick<LocalModelState["subProvider"], "get" | "set">
  order: Pick<LocalModelState["order"], "get" | "set" | "clear">
}
type ModelState = ModelSelectorModelState
type ModelItem = ReturnType<ModelState["list"]>[number]
type UsageTone = "danger" | "warning" | "success"
type ThresholdPricing = Array<{
  thresholdTokens: number
  operator: "<=" | ">"
  cost: { input: number; output: number; cache: { read: number; write: number } }
}>
type ModelUsage = {
  /** Present only when an actual quota/resource denominator supplied usage %. */
  percent?: number
  general?: GeneralUsageView
  /**
   * Requests per $1 this model would buy for the user's own recent workload,
   * priced through this model's current tiers. Supplementary economics, NOT a
   * remaining-request count — only rendered when Capacity has no direct
   * estimate for the row.
   */
  generalYieldPerDollar?: number
  /** Typical generalized request context as a fraction of this model's limit. */
  generalContextLoad?: number
  estimatedRequests?: number
  personalized?: boolean
  predictiveRange?: ForkCapacityPredictiveRange
  /**
   * Additive full-window capacity per published window, carried straight off the
   * server projection. The inspector draws its headline 5h/Week range from these
   * point totals repriced through the user's own workload; when they are absent
   * it falls back to the single 5-hour remaining estimate. Never derived here: a
   * window total is a server-owned fact.
   */
  capacityWindows?: CapacityWindow[]
  remainingPercent?: number
  capacityStatus?: "ready" | "learning" | "unavailable" | "unlimited"
  capacityReason?: string
  economicsBasis?: "official-catalog"
  tone?: UsageTone
  /**
   * WorkBuddy-only: credits-per-request and the funding account behind the
   * estimate. Present only when the model is served by WorkBuddy, so the
   * tooltip can explain an estimate that is measured in *requests bought by
   * remaining credits* rather than dollars remaining in a time window.
   */
  workbuddy?: WorkBuddyModelUsage
  genspark?: GensparkModelUsage
}

const modelKey = (model: ModelItem) => `${model.provider.id}:${model.id}`

/**
 * Authoritative Go catalog prices keyed like `modelKey`. Only the Go provider is
 * projected: these rows describe Go's meter, and the same catalog model on
 * OpenCode Zen has its own flat rates that must not inherit Go's peak schedule.
 * A model missing from the catalog keeps its existing value, never $0.
 */
function officialPricingByKey<T extends { id: string; name?: string; family?: string; provider: { id: string } }>(
  entries: readonly PricingEntry[],
  models: readonly T[],
): Map<string, OfficialModelPricing> | undefined {
  if (entries.length === 0) return undefined
  const map = new Map<string, OfficialModelPricing>()
  for (const model of models) {
    if (model.provider.id !== "opencode-go") continue
    const official = officialPricingFor(entries, model)
    if (official) map.set(`opencode-go:${model.id}`, official)
  }
  return map.size > 0 ? map : undefined
}

const manageKey = "action:manage"
let persistedModelSearch = ""
const modelSortStorageKey = "openfork.modelPicker.sort"
let persistedModelSort: ModelSortMode = (() => {
  try {
    return localStorage.getItem(modelSortStorageKey) === "intelligence" ? "intelligence" : "price"
  } catch {
    return "price"
  }
})()

// OpenRouter's *quota-tracked* free models — the ones the FUT daily allowance
// counts. Deliberately narrower than the shared free taxonomy
// (`isFreeModel`/`freeTierOf`): a stealth/preview model is free but is NOT
// drawn from the free-model allowance, so it must not render a quota bar. Do
// not "unify" these two predicates.
const isOpenRouterFreeModel = (item: ModelItem) =>
  item.provider.id === "openrouter" && (item.id === "openrouter/free" || item.id.endsWith(":free"))

const openRouterFreeUsageTone = (status: FreeUsageReport["free"]["status"]): UsageTone => {
  if (status === "depleted" || status === "terminal" || status === "critical") return "danger"
  if (status === "low" || status === "draining") return "warning"
  return "success"
}

// Sentinel for "let OpenRouter pick the upstream provider" — the first,
// default-selected entry of the sub-provider picker. Storing it is never
// persisted; choosing it clears the pinned preference so nothing reaches the
// request (`request.ts` additionally guards against it defensively).
const favoritesRailKey = "favorites"
const recentRailKey = "recent"

// ---------------------------------------------------------------------------
//  Ordering: cheapest first, on one request mix (see schema model-select/cost.ts)
//  - Every model is priced on the user's own typical request, the same mix the
//    row's "requests / $1" figure uses. Until the user has enough history, the
//    standardized coding prior is used. One number per model, so the order always
//    matches the figure on the row.
//  - Free models come first, ordered by the value of their free deal. Then paid
//    models, then unpriced ones. A model whose context window is smaller than the
//    typical request sits after the models that can take it.
//  - Price ties: recorded use > a complete published price list > listed (a price
//    borrowed from another provider, or an assumed discounted re-read price).
//  - Recorded per-model dollars never set a price. They reflect the request sizes
//    sent to each model, so they are not comparable across models.
//  - The order is pinned while the picker is open, and refreshes on the next open
//    when the request mix or recorded use changes.
// ---------------------------------------------------------------------------
const providerDisplayName = (id: string, fallback: string) => {
  if (id === "claude") return "Claude Subscription"
  if (id === "claude-api") return "Claude API Key"
  return fallback
}

const sortModelGroups = (a: { category: string; items: ModelItem[] }, b: { category: string; items: ModelItem[] }) => {
  const aIndex = popularProviders.indexOf(a.category)
  const bIndex = popularProviders.indexOf(b.category)
  const aPopular = aIndex >= 0
  const bPopular = bIndex >= 0

  if (aPopular && !bPopular) return -1
  if (!aPopular && bPopular) return 1
  if (aPopular && bPopular) return aIndex - bIndex
  return a.items[0].provider.name.localeCompare(b.items[0].provider.name)
}

const ModelList: Component<{
  provider?: string
  class?: string
  onSelect: () => void
  action?: JSX.Element
  model?: ModelState
  active?: () => boolean
}> = (props) => {
  const model = props.model ?? useLocal().model
  const serverSDK = useServerSDK()
  let modelDirectory: (() => string | undefined) = () => undefined
  try {
    const local = useLocal()
    modelDirectory = () => decode64(local.slug())
  } catch { /* models-only embedding */ }
  // Reuse the one global clock, active only while this picker is open.
  // Promotions expire at the wall-clock boundary even with no network.
  const workBuddyNow = useWorkBuddyPromotionClock(
    () => serverSDK().server.http,
    modelDirectory,
    () => props.active?.() ?? true,
  )
  // One server-owned Capacity projection for every provider. Row renderers
  // stay presentational; provider-specific quota math must never be created per row.
  const workbuddy = useWorkBuddyUsage({
    catalogRateFor: (id) => workBuddyPublishedRateFor(serverSDK().server.http, modelDirectory(), id, workBuddyNow()),
  })
  const forkUsage = useForkUsage()
  const language = useLanguage()
  createEffect(() => {
    void forkUsage.ensureCapacity()
  })

  let personal: ReturnType<typeof usePersonalUsage> | undefined
  try {
    personal = usePersonalUsage()
  } catch {
    personal = undefined
  }
  createEffect(() => {
    void personal?.ensure()
  })
  // The same order as the picker: the user's own request mix, recorded use for ties.
  const rankingBasis = createMemo(() => ({
    workloads: rankingWorkloadsFor(forkUsage.commonGeneralUsage()?.workload),
    pricingFallback: pricingFallbackForCatalog(model.list() as never),
    recorded: personal?.personalCosts(),
  }))
  const models = createMemo(() =>
    model
      .list()
      .filter((m) => model.visible({ modelID: m.id, providerID: m.provider.id }))
      .filter((m) => (props.provider ? m.provider.id === props.provider : true))
      .map((m) => ({
        ...m,
        provider: { ...m.provider, name: providerDisplayName(m.provider.id, m.provider.name) },
      })),
  )

  return (
    <List
      class={`flex-1 px-3 min-h-0 [&_[data-slot=list-scroll]]:flex-1 [&_[data-slot=list-scroll]]:min-h-0 ${props.class ?? ""}`}
      search={{ placeholder: language.t("dialog.model.search.placeholder"), autofocus: true, action: props.action }}
      filter={persistedModelSearch}
      onFilter={(value) => {
        persistedModelSearch = value
      }}
      emptyMessage={language.t("dialog.model.empty")}
      key={(x) => `${x.provider.id}:${x.id}`}
      items={models}
      current={model.current()}
      filterKeys={["provider.name", "name", "id"]}
      sortBy={(a, b) => compareByCheapness(a, b, rankingBasis())}
      groupBy={(x) => x.provider.name}
      sortGroupsBy={(a, b) => {
        const aProvider = a.items[0].provider.id
        const bProvider = b.items[0].provider.id
        return sortModelGroups(
          { category: aProvider, items: a.items },
          { category: bProvider, items: b.items },
        )
      }}
      itemWrapper={(item, node) => (
        <Tooltip
          class="w-full"
          placement="right-start"
          gutter={12}
          openDelay={0}
          value={
            <ModelTooltip
              model={item}
              latest={item.latest}
              free={isFreeModel(item as never)}
              unlimited={isUnlimitedModel(item)}
            />
          }
        >
          {node}
        </Tooltip>
      )}
      onSelect={(x) => {
        model.set(x ? { modelID: x.id, providerID: x.provider.id } : undefined, {
          recent: true,
        })
        props.onSelect()
      }}
    >
      {(i) => (
        <div class="w-full flex items-center gap-x-2 text-13-regular">
          <span class="truncate">{stripUnlimitedSuffix(i.name)}</span>
          <Show when={i.provider.id === "workbuddy"}>
            <WorkBuddyFreeBadge label={workBuddyFreeLabel(workbuddy.rateFor(i.id))} />
          </Show>
          {(() => {
            const split = splitModelIDForProvider(i.id, i.provider.id)
            const usage = () => forkUsage.capacityFor(i.provider.id, i.id, split.accountID)
            return (
              <Show when={usage()}>
                {(value) => {
                  // Read each optional fact once: `value()` is an accessor, so
                  // a second call gives no narrowing and a `?? 0` here would
                  // fabricate a depleted quota out of an unknown estimate.
                  const remainingPercent = value().remainingPercent
                  const estimatedRequests = value().estimatedRequests
                  return (
                    <Show
                      when={estimatedRequests !== undefined || remainingPercent !== undefined || value().status === "learning"}
                    >
                      <ModelStretchBar
                        requests={estimatedRequests}
                        remainingPercent={remainingPercent}
                        tone={
                          remainingPercent !== undefined
                            ? (toneForRemaining(remainingPercent) as UsageTone)
                            : estimatedRequests !== undefined
                              ? (stretchTone(estimatedRequests) as UsageTone)
                              : undefined
                        }
                      />
                      <span
                        class="shrink-0 text-[10px] font-[520] tabular-nums text-v2-text-text-faint"
                        title={value().reason}
                      >
                        {estimatedRequests !== undefined
                          ? `~${Math.round(estimatedRequests).toLocaleString()}`
                          : value().status === "learning"
                            ? "Learning"
                            : "—"}
                      </span>
                    </Show>
                  )
                }}
              </Show>
            )
          })()}
          <DeepSeekRateBadge model={i} />
          <Show when={isUnlimitedModel(i)}>
            <Tag>{language.t("model.tag.unlimited")}</Tag>
          </Show>
          <Show when={i.provider.id !== "workbuddy" && i.provider.id !== "genspark" && isFreeModel(i as never)}>
            <Tag>{language.t("model.tag.free")}</Tag>
          </Show>
          <Show when={i.latest}>
            <Tag>{language.t("model.tag.latest")}</Tag>
          </Show>
        </div>
      )}
    </List>
  )
}

function ModelRowMeta(props: { item: ModelItem; usage?: ModelUsage; price: JSX.Element; intelligence?: IntelligenceReferenceModel; indexVersion?: number | null }) {
  const language = useLanguage()
  return (
    <div class="ml-auto flex shrink-0 items-center justify-end gap-1.5 tabular-nums">
    <Show
      when={props.usage?.estimatedRequests !== undefined || props.usage?.remainingPercent !== undefined}
      fallback={
        <div class="flex shrink-0 items-center gap-1.5 tabular-nums text-v2-text-text-faint">
          {/* Only reached when Capacity had no direct estimate for this model.
              Deliberately a $/request yield, never a fake "~N left": there is
              no quota denominator to divide by here. */}
          <Show when={props.usage?.generalYieldPerDollar}>
            {(perDollar) => (
              <span
                class="text-[9px] leading-5"
                title={language.t("model.tooltip.generalUsage.requestsPerDollar")}
              >
                {Math.round(perDollar()).toLocaleString()} / $1
              </span>
            )}
          </Show>
          <Show when={props.usage?.generalYieldPerDollar === undefined && props.usage?.generalContextLoad !== undefined}>
            <span class="text-[9px] leading-5" title={language.t("model.tooltip.generalUsage.contextLoad")}>
              {Math.round((props.usage?.generalContextLoad ?? 0) * 100)}% ctx
            </span>
          </Show>
        </div>
      }
    >
      <ModelStretchBar
        requests={props.usage?.estimatedRequests}
        remainingPercent={props.usage?.remainingPercent}
        tone={props.usage?.tone as UsageTone | undefined}
      />
      <Show when={props.usage?.workbuddy}>
        {(workbuddy) => (
          <span
            class="max-w-[92px] shrink-0 truncate text-[9px] font-[520] tabular-nums leading-5"
            classList={{
              "text-v2-state-fg-danger": workbuddy().creditsExhausted,
              "text-v2-text-text-faint": !workbuddy().creditsExhausted,
            }}
            title={
              workbuddy().creditsExhausted
                ? `${workbuddy().account} · ${language.t("model.tooltip.workbuddy.noCredits")}`
                : `${workbuddy().account} · ${
                    workbuddy().rate > 0
                      ? language.t("model.tooltip.workbuddy.rateValue", { rate: `x${workbuddy().rate}` })
                      : language.t("model.tooltip.workbuddy.free")
                  }`
            }
          >
            {workbuddy().creditsExhausted
              ? language.t("model.tag.noCredits")
              : workbuddy().free
                ? language.t("model.tag.free")
                : `~${Number.isFinite(workbuddy().estimatedRequests) ? Math.round(workbuddy().estimatedRequests).toLocaleString() : "∞"}`}
          </span>
        )}
      </Show>
    </Show>
    <span data-slot="model-intelligence" class="shrink-0 rounded-sm border border-v2-border-border-muted px-1 text-[10px] font-[580] leading-[18px] text-v2-text-text-muted tabular-nums" title={`Artificial Analysis Intelligence Index${props.indexVersion ? ` v${props.indexVersion}` : ""} · ${props.intelligence ? `${props.intelligence.creator} / ${props.intelligence.name} · benchmark profile, not provider-specific or selected session effort` : "No verified benchmark match in the available snapshot"}`}>
      <span class="mr-0.5 text-[9px] font-[450] text-v2-text-text-faint">AA</span>
      {props.intelligence !== undefined ? Number(props.intelligence.intelligenceIndex.toFixed(1)) : "—"}
    </span>
    <span data-slot="model-price" class="shrink-0 text-[10px] font-[520] leading-5 text-v2-text-text-faint">
      {props.price}
    </span>
    </div>
  )
}

// Same color language as the usage bar. Endpoint rows also carry throughput,
// latency, cache hit, and quantization; uptime remains a compact reliability cue.
const uptimeTone = (uptime: number) => {
  if (uptime >= 99) return "success"
  if (uptime >= 95) return "warning"
  return "danger"
}

const formatPricePerM = (cost: number) => `${formatCostPerMillion(cost)}/M`

const endpointCompactNumber = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
})

const formatEndpointTokens = (value: number) => endpointCompactNumber.format(value)
const formatEndpointThroughput = (value: number) =>
  value >= 100 ? Math.round(value).toLocaleString() : value.toLocaleString(undefined, { maximumFractionDigits: 1 })
const formatEndpointLatency = (value: number) =>
  `${value.toLocaleString(undefined, { minimumFractionDigits: value < 1 ? 2 : 1, maximumFractionDigits: 2 })}s`

const endpointQuantization = (entry: OpenRouterEndpoint) => {
  if (entry.quantization?.trim()) return entry.quantization.trim().toUpperCase()
  // Older cached/server payloads may predate the explicit field. OpenRouter's
  // endpoint tag commonly carries the same precision suffix (`novita/fp8`).
  const suffix = entry.tag.split("/").at(-1)?.trim()
  return suffix && /^(?:b?f|fp|int|q)\d+(?:[_-].+)?$/i.test(suffix) ? suffix.toUpperCase() : undefined
}

const endpointUptimeTitle = (entry: OpenRouterEndpoint, language: ReturnType<typeof useLanguage>) => {
  const thirty = entry.uptime
  if (thirty === undefined) return language.t("dialog.model.subprovider.uptime")
  if (entry.uptime5m === undefined && entry.uptime1d === undefined)
    return language.t("dialog.model.subprovider.uptime30m", { value: `${thirty.toFixed(1)}%` })
  return language.t("dialog.model.subprovider.uptime.windows", {
    five: entry.uptime5m === undefined ? "—" : `${entry.uptime5m.toFixed(1)}%`,
    thirty: `${thirty.toFixed(1)}%`,
    day: entry.uptime1d === undefined ? "—" : `${entry.uptime1d.toFixed(1)}%`,
  })
}

const providerIconId = (provider: string, providerName: string) => {
  const value = `${provider} ${providerName}`.toLowerCase()
  if (provider === "claude" || provider === "claude-api") return "anthropic"
  if (value.includes("amazon-bedrock")) return "amazon-bedrock"
  if (value.includes("google-vertex-anthropic")) return "google-vertex-anthropic"
  if (value.includes("anthropic")) return "anthropic"
  if (value.includes("azure")) return "azure"
  if (value.includes("openai")) return "openai"
  if (value.includes("google") || value.includes("vertex")) return "google-vertex"
  if (value.includes("deepseek")) return "deepseek"
  if (value.includes("meta") || value.includes("llama")) return "llama"
  if (value.includes("mistral")) return "mistral"
  if (value.includes("qwen") || value.includes("alibaba")) return "alibaba"
  if (value.includes("moonshot")) return "moonshotai"
  if (value.includes("nvidia")) return "nvidia"
  if (value.includes("perplexity")) return "perplexity"
  if (value.includes("huggingface")) return "huggingface"
  if (value.includes("siliconflow")) return "siliconflow"
  if (value.includes("scaleway")) return "scaleway"
  if (value.includes("nebius")) return "nebius"
  if (value.includes("vultr")) return "vultr"
  if (value.includes("novita")) return "novita-ai"
  if (value.includes("together")) return "togetherai"
  if (value.includes("fireworks")) return "fireworks-ai"
  if (value.includes("digitalocean")) return "digitalocean"
  if (value.includes("groq")) return "groq"
  if (value.includes("cerebras")) return "cerebras"
  if (value.includes("cohere")) return "cohere"
  if (value.includes("deepinfra")) return "deepinfra"
  if (value.includes("xai")) return "xai"
  return "synthetic"
}

function OpenRouterEndpointList(props: {
  endpoints: OpenRouterEndpoint[]
  pinned: string | undefined
  onPickProvider: (tag: string | undefined) => void
}) {
  const language = useLanguage()
  const [scrollRoot, setScrollRoot] = createSignal<HTMLDivElement>()
  const [focusedIndex, setFocusedIndex] = createSignal(-1)
  const ranked = createMemo(() => rankOpenRouterEndpoints(props.endpoints))
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return ranked().length
    },
    getScrollElement: () => scrollRoot() ?? null,
    initialRect: { width: 332, height: 336 },
    // Rows are a fixed 46px (model-inspector.css `[data-endpoint]`) + 2px rhythm.
    estimateSize: () => 48,
    overscan: 4,
    get getItemKey() {
      const snapshot = ranked()
      return (index: number) => snapshot[index]?.endpoint.tag ?? index
    },
    get rangeExtractor() {
      const focused = focusedIndex()
      return (range: Parameters<typeof defaultRangeExtractor>[0]) => {
        const indexes = defaultRangeExtractor(range)
        if (focused < 0 || focused >= range.count || indexes.includes(focused)) return indexes
        return [...indexes, focused].sort((a, b) => a - b)
      }
    },
  })
  const focusIndex = (index: number) => {
    if (index < 0 || index >= ranked().length) return
    setFocusedIndex(index)
    virtualizer.scrollToIndex(index, { align: "auto" })
    requestAnimationFrame(() => {
      scrollRoot()?.querySelector<HTMLElement>(`[data-endpoint-index="${index}"]`)?.focus()
    })
  }

  return (
    <ScrollView
      data-slot="pick-scroll"
      class="max-h-[336px] w-full [&_.scroll-view__viewport]:overscroll-contain"
      viewportRef={setScrollRoot}
    >
      <div class="relative mx-1 mb-1" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        <For each={virtualizer.getVirtualItems()}>
          {(virtualRow) => {
            const rankedEntry = ranked()[virtualRow.index]
            if (!rankedEntry) return null
            const entry = rankedEntry.endpoint
            const price = formatPricePerM(endpointHeadlinePrice(entry))
            const isSelected = props.pinned === entry.provider
            const isBest = virtualRow.index === 0
            const uptime = entry.uptime
            const cacheHit = endpointCacheHit(entry)
            const throughput = endpointThroughput(entry)
            const quantization = endpointQuantization(entry)
            const supportedParameters = entry.supportedParameters ?? []
            const maxPrompt =
              entry.maxPromptTokens !== undefined && entry.maxPromptTokens !== entry.contextLength
                ? entry.maxPromptTokens
                : undefined
            const hasLimits =
              entry.contextLength !== undefined ||
              maxPrompt !== undefined ||
              entry.maxCompletionTokens !== undefined ||
              entry.supportsImplicitCaching ||
              supportedParameters.length > 0
            return (
              <div class="absolute inset-x-0 top-0" style={{ transform: `translateY(${virtualRow.start}px)` }}>
                <MenuV2.Item
                  data-slot="pick-row"
                  data-endpoint
                  data-endpoint-index={virtualRow.index}
                  class="w-full"
                  data-selected={isSelected ? true : undefined}
                  tabIndex={
                    focusedIndex() === virtualRow.index || (focusedIndex() < 0 && virtualRow.index === 0) ? 0 : -1
                  }
                  onFocus={() => setFocusedIndex(virtualRow.index)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
                    event.preventDefault()
                    event.stopPropagation()
                    focusIndex(virtualRow.index + (event.key === "ArrowDown" ? 1 : -1))
                  }}
                  onSelect={() => props.onPickProvider(entry.provider)}
                >
                  {/* Identity, rank badges, headline price. */}
                  <div data-slot="ep-line">
                    <ProviderIcon
                      id={providerIconId(entry.provider, entry.providerName)}
                      class="size-3.5 shrink-0 opacity-75"
                    />
                    <span data-slot="ep-name">{entry.providerName}</span>
                    <Show when={quantization}>
                      {(value) => (
                        <span
                          data-slot="chip"
                          data-tone="accent"
                          title={language.t("dialog.model.subprovider.quantization", { value: value() })}
                        >
                          {value()}
                        </span>
                      )}
                    </Show>
                    <Show when={isBest}>
                      <span
                        data-slot="chip"
                        data-tone="success"
                        title={language.t("dialog.model.subprovider.score", { score: Math.round(rankedEntry.score) })}
                      >
                        {language.t("dialog.model.subprovider.best")}
                      </span>
                    </Show>
                    <span
                      data-slot="ep-price"
                      data-tone={rankedEntry.cheapest ? "success" : undefined}
                      title={language.t("dialog.model.subprovider.priceBreakdown", {
                        input: formatPricePerM(entry.pricing.prompt),
                        output: formatPricePerM(entry.pricing.completion),
                        cache: formatPricePerM(entry.pricing.cacheRead),
                      })}
                    >
                      {price}
                    </span>
                    <Show when={isSelected}>
                      <Icon name="check" size="small" data-slot="pick-check" />
                    </Show>
                  </div>
                  {/* Live quality: reliability, speed, cache, latency. */}
                  <div data-slot="ep-line" data-level="2">
                    <span data-slot="ep-metric" data-shrink>
                      {entry.tag}
                    </span>
                    <Show when={uptime !== undefined}>
                      <span
                        data-slot="ep-metric"
                        title={endpointUptimeTitle(entry, language)}
                        style={{ color: colorFor(uptimeTone(uptime!)) }}
                      >
                        <span data-slot="uptime-dot" />
                        {uptime!.toFixed(1)}%
                      </span>
                    </Show>
                    <Show when={throughput !== undefined}>
                      <span
                        data-slot="ep-metric"
                        data-tone={rankedEntry.fastest ? "success" : undefined}
                        title={
                          rankedEntry.fastest
                            ? language.t("dialog.model.subprovider.fastest")
                            : language.t("dialog.model.subprovider.throughput", {
                                value: formatEndpointThroughput(throughput!),
                              })
                        }
                      >
                        {language.t("dialog.model.subprovider.throughput", {
                          value: formatEndpointThroughput(throughput!),
                        })}
                      </span>
                    </Show>
                    <Show when={cacheHit !== undefined}>
                      <span
                        data-slot="ep-metric"
                        data-tone={rankedEntry.bestCache ? "success" : undefined}
                        title={
                          rankedEntry.bestCache
                            ? language.t("dialog.model.subprovider.bestCache")
                            : language.t("dialog.model.subprovider.cacheHit", { value: `${cacheHit!.toFixed(1)}%` })
                        }
                      >
                        {language.t("dialog.model.subprovider.cacheHit", { value: `${cacheHit!.toFixed(1)}%` })}
                      </span>
                    </Show>
                    <Show when={entry.latencyP50 !== undefined}>
                      <span
                        data-slot="ep-metric"
                        title={language.t("dialog.model.subprovider.latency", {
                          value: formatEndpointLatency(entry.latencyP50!),
                        })}
                      >
                        {formatEndpointLatency(entry.latencyP50!)}
                      </span>
                    </Show>
                  </div>
                  {/* Static limits and capabilities. */}
                  <Show when={hasLimits}>
                    <div data-slot="ep-line" data-level="3">
                      <Show when={entry.contextLength !== undefined}>
                        <span data-slot="ep-metric">
                          {language.t("dialog.model.subprovider.context", {
                            value: formatEndpointTokens(entry.contextLength!),
                          })}
                        </span>
                      </Show>
                      <Show when={maxPrompt !== undefined}>
                        <span data-slot="ep-metric">
                          {language.t("dialog.model.subprovider.maxPrompt", {
                            value: formatEndpointTokens(maxPrompt!),
                          })}
                        </span>
                      </Show>
                      <Show when={entry.maxCompletionTokens !== undefined}>
                        <span data-slot="ep-metric">
                          {language.t("dialog.model.subprovider.maxOutput", {
                            value: formatEndpointTokens(entry.maxCompletionTokens!),
                          })}
                        </span>
                      </Show>
                      <Show when={entry.supportsImplicitCaching}>
                        <span data-slot="ep-metric" title={language.t("dialog.model.subprovider.implicitCache")}>
                          {language.t("dialog.model.subprovider.implicitCache")}
                        </span>
                      </Show>
                      <Show when={supportedParameters.length > 0}>
                        <span
                          data-slot="ep-metric"
                          data-shrink
                          title={language.t("dialog.model.subprovider.parameters.title", {
                            list: supportedParameters.join(", "),
                          })}
                        >
                          {language.t("dialog.model.subprovider.parameters", { count: supportedParameters.length })}
                        </span>
                      </Show>
                    </div>
                  </Show>
                </MenuV2.Item>
              </div>
            )
          }}
        </For>
      </div>
    </ScrollView>
  )
}

// An OpenRouter model row is a `Menu.Sub` trigger: hovering opens a submenu
// whose header shows the model's full `ModelTooltip` (so the tooltip is part
// of the submenu, not a separate floating element competing with its hover-
// open) followed by the upstream-provider picker. The Sub is rendered outside
// the RadioGroup — see `rowList`. Best-effort endpoints fetch; failure
// degrades to Auto-only with no entry list.
function OpenRouterRow(props: {
  item: ModelItem
  navKey: string
  current: boolean
  favorited: boolean
  pinned: string | undefined
  usage?: ModelUsage
  priceLabel: string
  intelligence?: IntelligenceReferenceModel
  indexVersion?: number | null
  /** WorkBuddy promotion badge label, resolved by the parent to keep rows pure. */
  freeLabel?: string
  rowRef: (element: HTMLElement | undefined) => void
  endpoints: OpenRouterEndpoint[] | undefined
  loading: boolean
  period?: ReturnType<typeof deepSeekRatePeriod>
  timePricing?: TimeRegimePricing
  hitRate?: number
  thresholdPricing?: ThresholdPricing
  onActivate: () => void
  onDeactivate: () => void
  onToggleFavorite: () => void
  onPickProvider: (tag: string | undefined) => void
  submenuOpen: boolean
  onSubmenuChange: (open: boolean) => void
}) {
  const language = useLanguage()
  const pinnedName = () => {
    const tag = props.pinned
    if (!tag) return undefined
    return props.endpoints?.find((entry) => entry.provider === tag)?.providerName
  }

  return (
    <MenuV2.Sub
      gutter={6}
      overlap
      overflowPadding={8}
      open={props.submenuOpen}
      onOpenChange={(open) => {
        props.onSubmenuChange(open)
      }}
    >
      <MenuV2.SubTrigger
        ref={props.rowRef}
        data-option-key={props.navKey}
        data-selected-model={props.current ? true : undefined}
        title={pinnedName()}
        class="scroll-my-6 w-full"
        classList={{ "!bg-v2-overlay-simple-overlay-hover": props.current }}
        onMouseEnter={() => {
          props.onActivate()
        }}
        onMouseLeave={props.onDeactivate}
      >
        <ProviderIcon id={props.item.provider.id} class="size-3.5 shrink-0 opacity-60" />
        <span class="min-w-0 flex-1 truncate leading-5">{stripUnlimitedSuffix(props.item.name)}</span>
        <Show when={props.item.provider.id === "workbuddy"}>
          <WorkBuddyFreeBadge label={props.freeLabel} />
        </Show>
        <Show
          when={
            props.item.provider.id !== "workbuddy" &&
            props.item.provider.id !== "genspark" &&
            isFreeModel(props.item as never)
          }
        >
          <TagV2 class="shrink-0">{language.t("model.tag.free")}</TagV2>
        </Show>
        <Show when={props.item.latest}>
          <TagV2 class="shrink-0">{language.t("model.tag.latest")}</TagV2>
        </Show>
        <Show when={isUnlimitedModel(props.item)}>
          <TagV2 class="shrink-0">{language.t("model.tag.unlimited")}</TagV2>
        </Show>
        <ModelRowMeta
          item={props.item}
          usage={props.usage}
          intelligence={props.intelligence}
          indexVersion={props.indexVersion}
          price={props.priceLabel}
        />
        <ModelFavoriteToggle favorited={props.favorited} onToggle={props.onToggleFavorite} />
      </MenuV2.SubTrigger>
      <Show when={props.submenuOpen}>
        <MenuV2.Portal>
          <MenuV2.SubContent
            data-model-selector-submenu
            data-model-picker-sub
            style={{ width: "340px", "min-width": "340px", "max-width": "calc(100vw - 24px)" }}
          >
            <ModelTooltip
              model={props.item}
              latest={props.item.latest}
              free={isFreeModel(props.item as never)}
              unlimited={isUnlimitedModel(props.item)}
              usage={props.usage}
              period={props.period}
              timePricing={props.timePricing}
              hitRate={props.hitRate}
              thresholdPricing={props.thresholdPricing}
              v2
              embedded
            />
            <div data-slot="pick-section" data-grow>
              <div data-slot="section-head">
                <Icon name="globe" size="small" class="size-3 shrink-0" />
                <span data-slot="section-label">{language.t("dialog.model.subprovider.providers")}</span>
                <Show when={props.endpoints && props.endpoints.length > 0}>
                  <span data-slot="count">{props.endpoints!.length}</span>
                </Show>
                <Show when={pinnedName()}>
                  {(name) => (
                    <span data-slot="section-aside" data-tone="accent" title={language.t("dialog.model.subprovider.pinned")}>
                      <i aria-hidden="true" />
                      <span>{name()}</span>
                    </span>
                  )}
                </Show>
              </div>
              <div data-slot="pick-list">
                <MenuV2.Item
                  data-slot="pick-row"
                  data-tall
                  data-selected={!props.pinned ? true : undefined}
                  onSelect={() => props.onPickProvider(undefined)}
                >
                  <span data-slot="pick-state" aria-hidden="true">
                    <i data-slot="dot" />
                  </span>
                  <span data-slot="pick-stack">
                    <span data-slot="pick-title">{language.t("dialog.model.subprovider.auto")}</span>
                    <span data-slot="pick-hint">{language.t("dialog.model.subprovider.auto.hint")}</span>
                  </span>
                  <Show when={!props.pinned}>
                    <Icon name="check" size="small" data-slot="pick-check" />
                  </Show>
                </MenuV2.Item>
              </div>
              <Show when={!props.loading && props.endpoints && props.endpoints.length > 0}>
                <div data-slot="pick-divider" title={language.t("dialog.model.subprovider.balanced.hint")}>
                  <span data-slot="section-label">{language.t("dialog.model.subprovider.balanced")}</span>
                  <span data-slot="section-aside">
                    <span>{language.t("dialog.model.subprovider.balanced.metrics")}</span>
                  </span>
                </div>
              </Show>
              <Show
                when={props.loading}
                fallback={
                  <Show
                    when={props.endpoints && props.endpoints.length > 0}
                    fallback={
                      <div data-slot="pick-empty">
                        <Icon name={props.endpoints === undefined ? "warning" : "status"} size="small" class="size-3" />
                        {props.endpoints === undefined
                          ? language.t("dialog.model.subprovider.error")
                          : language.t("dialog.model.subprovider.empty")}
                      </div>
                    }
                  >
                    <OpenRouterEndpointList
                      endpoints={props.endpoints!}
                      pinned={props.pinned}
                      onPickProvider={props.onPickProvider}
                    />
                  </Show>
                }
              >
                <div data-slot="pick-empty">
                  <Spinner class="size-3" />
                  {language.t("common.loading")}
                </div>
              </Show>
            </div>
          </MenuV2.SubContent>
        </MenuV2.Portal>
      </Show>
    </MenuV2.Sub>
  )
}

function MultiAccountRow(props: {
  item: ModelItem
  displayName: string
  variants: { accountID: string; item: ModelItem }[]
  navKey: string
  current: boolean
  selectedAccountID?: string
  auto?: ModelItem
  selectedAuto?: boolean
  routingOptions?: readonly ProviderRouteStrategy[]
  providerDefaultRow?: boolean
  selectedRoutingStrategy?: ProviderRouteStrategy
  favorited: boolean
  usage?: ModelUsage
  priceLabel: string
  intelligence?: IntelligenceReferenceModel
  indexVersion?: number | null
  freeLabel?: string
  /**
   * Cache hit rate for this row's model, resolved once by the view from the
   * already-materialized hit-rate maps. Passed down because a multi-account row
   * is excluded from the shared floating card, so its embedded tooltip has no
   * other source for this number.
   */
  hitRate?: number
  timePricing?: TimeRegimePricing
  thresholdPricing?: ThresholdPricing
  accountLabels?: Readonly<Record<string, string>> | ReadonlyMap<string, string>
  rowRef: (element: HTMLElement | undefined) => void
  onActivate: () => void
  onDeactivate: () => void
  onToggleFavorite: () => void
  usageForAccount?: (accountID: string) => AccountOptionUsage | undefined
  submenuOpen: boolean
  onSubmenuChange: (open: boolean) => void
  onSelectAuto: () => void
  onSelectRoutingStrategy: (strategy: ProviderRouteStrategy) => void
  onSelectAccount: (accountID: string) => void
}) {
  const language = useLanguage()
  return (
    <MenuV2.Sub gutter={6} overlap overflowPadding={8} open={props.submenuOpen} onOpenChange={props.onSubmenuChange}>
      <MenuV2.SubTrigger
        ref={props.rowRef}
        data-option-key={props.navKey}
        data-selected-model={props.current ? true : undefined}
        aria-label={language.t("dialog.model.account.aria", { name: props.displayName, count: props.variants.length })}
        title={props.variants.map((variant) => accountLabelForVariant(variant, props.accountLabels)).join(", ")}
        class="scroll-my-6 w-full"
        classList={{ "!bg-v2-overlay-simple-overlay-hover": props.current }}
        onMouseEnter={props.onActivate}
        onMouseLeave={props.onDeactivate}
      >
        <ProviderIcon id={props.item.provider.id} class="size-3.5 shrink-0 opacity-60" />
        <span class="min-w-0 flex-1 truncate leading-5">{stripUnlimitedSuffix(props.displayName)}</span>
        <Show when={props.item.provider.id === "workbuddy"}>
          <WorkBuddyFreeBadge label={props.freeLabel} />
        </Show>
        <Show
          when={
            props.item.provider.id !== "workbuddy" &&
            props.item.provider.id !== "genspark" &&
            isFreeModel(props.item as never)
          }
        >
          <TagV2 class="shrink-0">{language.t("model.tag.free")}</TagV2>
        </Show>
        <Show when={props.item.latest}>
          <TagV2 class="shrink-0">{language.t("model.tag.latest")}</TagV2>
        </Show>
        <Show when={isUnlimitedModel(props.item)}>
          <TagV2 class="shrink-0">{language.t("model.tag.unlimited")}</TagV2>
        </Show>
        <Show when={props.selectedAccountID}>
          {(selected) => {
            const variant = props.variants.find((entry) => entry.accountID === selected())
            return (
              <span
                class="max-w-[72px] shrink-0 truncate rounded-[3px] bg-v2-overlay-simple-overlay-hover px-1 text-[9px] font-[600] text-v2-text-text-faint"
                title={selected()}
              >
                {variant ? accountLabelForVariant(variant, props.accountLabels) : selected()}
              </span>
            )
          }}
        </Show>
        <ModelRowMeta
          item={props.item}
          usage={props.usage}
          intelligence={props.intelligence}
          indexVersion={props.indexVersion}
          price={props.priceLabel}
        />
        <Show when={props.current}>
          <Icon name="check" size="small" class="shrink-0 text-v2-text-text-accent" />
        </Show>
        <ModelFavoriteToggle favorited={props.favorited} onToggle={props.onToggleFavorite} />
      </MenuV2.SubTrigger>
      <Show when={props.submenuOpen}>
        <MenuV2.Portal>
          <MenuV2.SubContent
            data-model-selector-submenu
            data-model-picker-sub
            style={{ width: "320px", "min-width": "320px", "max-width": "calc(100vw - 24px)" }}
          >
            <ModelTooltip
              model={props.item}
              latest={props.item.latest}
              free={isFreeModel(props.item as never)}
              unlimited={isUnlimitedModel(props.item)}
              usage={props.usage}
              thresholdPricing={props.thresholdPricing}
              timePricing={props.timePricing}
              hitRate={props.hitRate}
              v2
              embedded
            />
            <AccountOptionList
              variants={props.variants}
              auto={props.auto}
              selectedAuto={props.selectedAuto}
              routingOptions={props.routingOptions}
              providerDefaultRow={props.providerDefaultRow}
              selectedRoutingStrategy={props.selectedRoutingStrategy}
              selectedAccountID={props.selectedAccountID}
              usageForAccount={props.usageForAccount}
              accountLabels={props.accountLabels}
              onSelectAuto={props.onSelectAuto}
              onSelectRoutingStrategy={props.onSelectRoutingStrategy}
              onSelect={props.onSelectAccount}
            />
          </MenuV2.SubContent>
        </MenuV2.Portal>
      </Show>
    </MenuV2.Sub>
  )
}

function ModelFavoriteToggle(props: { favorited: boolean; onToggle: () => void }) {
  const language = useLanguage()
  return (
    <button
      type="button"
      class="flex size-5 shrink-0 items-center justify-center rounded-sm text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover"
      classList={{ "!text-v2-state-fg-warning": props.favorited }}
      aria-label={props.favorited ? language.t("model.favorite.remove") : language.t("model.favorite.add")}
      aria-pressed={props.favorited}
      onPointerDown={(event) => {
        // Kobalte's selectable items select on pointerdown (mousedown), not
        // click — preventDefault alone doesn't stop it from bubbling to the
        // RadioItem's own pointerdown handler and selecting the model.
        event.preventDefault()
        event.stopPropagation()
      }}
      onPointerUp={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        props.onToggle()
      }}
    >
      <Icon name={props.favorited ? "star-filled" : "star"} size="small" />
    </button>
  )
}

// DeepSeek V4 Flash / Pro (OpenCode Zen) are priced by time-of-day rate
// period. Show whether it is peak or off-peak right now, refreshed on a
// minute boundary so the badge tracks the current UTC hour without a build.
// The timer is owned once by ModelSelectorPopoverV2View (not per-row) to avoid
// N intervals for N rows; this component receives the shared period via props
// and degrades to a live read when used outside that view (legacy dialog).
function DeepSeekRateBadge(props: { model: ModelItem; v2?: boolean; period?: ReturnType<typeof deepSeekRatePeriod> }) {
  const language = useLanguage()
  // Legacy dialogs used to allocate a separate 60s interval for each visible
  // DeepSeek row. V2 already supplies one shared period; standalone badges
  // subscribe to the same globally-owned clock instead of spawning timers.
  const standalone = props.period === undefined && isDeepSeekPeakPricedModel(props.model)
  const standaloneNow = standalone ? useNow() : undefined
  const standaloneMinute = createMemo(() => {
    const tick = standaloneNow?.() ?? 0
    return Math.floor(Math.max(tick, Date.now()) / 60_000)
  })
  const period = createMemo(() =>
    props.period ?? deepSeekRatePeriod(new Date(standaloneMinute() * 60_000)),
  )
  const label = () => (period() === "peak" ? language.t("model.tag.peak") : language.t("model.tag.offpeak"))
  const badge = () =>
    props.v2 ? (
      <TagV2 class="shrink-0" title={language.t("model.peak.hours")}>
        {label()}
      </TagV2>
    ) : (
      <Tag class="shrink-0" title={language.t("model.peak.hours")}>
        {label()}
      </Tag>
    )
  return <Show when={isDeepSeekPeakPricedModel(props.model)}>{badge()}</Show>
}

type ModelSelectorTriggerProps = Omit<ComponentProps<typeof Kobalte.Trigger>, "as" | "ref">
type ModelSelectorTrigger = (props: ModelSelectorTriggerProps) => JSX.Element
type Dismiss = "escape" | "outside" | "select" | "manage" | "provider"
export function ModelSelectorPopover(props: {
  provider?: string
  model?: ModelState
  trigger: ModelSelectorTrigger
  onClose?: (cause: "escape" | "select") => void
}) {
  const [store, setStore] = createStore<{
    open: boolean
    dismiss: Dismiss | null
  }>({
    open: false,
    dismiss: null,
  })
  const dialog = useDialog()
  const local = useLocal()
  const serverSDK = useServerSDK()
  const serverSync = useServerSync()
  const directory = () => decode64(local.slug())
  // Depend on the *boolean* WorkBuddy presence, not an individual model
  // object/list revision. If the picker opens before bootstrap finishes, the
  // first WorkBuddy arrival triggers discovery; later list invalidations do not
  // form a refresh -> provider refetch -> refresh loop.
  const hasWorkBuddy = createMemo(() =>
    store.open &&
    (props.provider === "workbuddy" || pickerHasWorkBuddy(props.provider, () => (props.model ?? local.model).list())),
  )
  createEffect(() => {
    if (!store.open || !hasWorkBuddy()) return
    const dir = directory()
    if (!dir) return
    let active = true
    void refreshWorkBuddyCatalog(serverSDK().server.http, dir).then((result) => {
      if (!active) return
      if (shouldSyncWorkBuddyProviderCatalog(result.status)) void serverSync().refreshProviders().catch(() => undefined)
    })
    onCleanup(() => { active = false })
  })

  const close = (dismiss: Dismiss) => {
    setStore("dismiss", dismiss)
    setStore("open", false)
  }

  const handleManage = () => {
    close("manage")
    void import("./dialog-manage-models").then((x) => {
      dialog.show(() => <x.DialogManageModels />)
    })
  }

  const handleConnectProvider = () => {
    close("provider")
    void import("./dialog-connect-provider").then((x) => {
      void dialog.show(() => <x.DialogConnectProvider directory={directory} />)
    })
  }
  const language = useLanguage()

  return (
    <Kobalte
      open={store.open}
      onOpenChange={(next) => {
        if (next) setStore("dismiss", null)
        setStore("open", next)
      }}
      modal={false}
      placement="top-start"
      gutter={4}
    >
      <Kobalte.Trigger as={props.trigger} />
      <Kobalte.Portal>
        <Kobalte.Content
          class="w-72 h-80 flex flex-col p-2 rounded-md border border-border-base bg-surface-raised-stronger-non-alpha shadow-md z-50 outline-none overflow-hidden"
          onEscapeKeyDown={(event) => {
            close("escape")
            event.preventDefault()
            event.stopPropagation()
          }}
          onPointerDownOutside={() => close("outside")}
          onFocusOutside={() => close("outside")}
          onCloseAutoFocus={(event) => {
            const dismiss = store.dismiss
            if (dismiss === "outside") event.preventDefault()
            if (dismiss === "escape" || dismiss === "select") {
              event.preventDefault()
              props.onClose?.(dismiss)
            }
            setStore("dismiss", null)
          }}
        >
          <Kobalte.Title class="sr-only">{language.t("dialog.model.select.title")}</Kobalte.Title>
          <ModelList
            provider={props.provider}
            model={props.model}
            active={() => store.open}
            onSelect={() => close("select")}
            class="p-1"
            action={
              <div class="flex items-center gap-1">
                <Tooltip placement="top" value={language.t("command.provider.connect")}>
                  <IconButton
                    icon="plus-small"
                    variant="ghost"
                    iconSize="normal"
                    class="size-6"
                    aria-label={language.t("command.provider.connect")}
                    onClick={handleConnectProvider}
                  />
                </Tooltip>
                <Tooltip placement="top" value={language.t("dialog.model.manage")}>
                  <IconButton
                    icon="sliders"
                    variant="ghost"
                    iconSize="normal"
                    class="size-6"
                    aria-label={language.t("dialog.model.manage")}
                    onClick={handleManage}
                  />
                </Tooltip>
              </div>
            }
          />
        </Kobalte.Content>
      </Kobalte.Portal>
    </Kobalte>
  )
}

export function ModelSelectorPopoverV2(props: {
  provider?: string
  model?: ModelState
  directory?: string
  trigger: ModelSelectorTrigger
  placement?: ComponentProps<typeof MenuV2>["placement"]
  onClose?: () => void
  onOpenChange?: (open: boolean) => void
  defaultOpen?: boolean
  /**
   * Nested/portalled embeddings (settings rows, Goal popovers) can be unmounted
   * by an ancestor outside-click before the selector's normal after-close
   * callback fires. Commit the selected model first in those surfaces so a
   * visual close can never discard the user's choice.
   */
  commitSelectionBeforeClose?: boolean
  /**
   * Lightweight embedded surfaces still use the full model-selector UI and
   * catalog, but skip session-history ranking, quota hydration, and usage
   * telemetry that are presentation-only. This keeps a nested picker from
   * blocking the frame that opens its parent popover/menu.
   */
  lightweight?: boolean
}) {
  const dialog = useDialog()
  const layout = useLayout()
  let local: ReturnType<typeof useLocal> | undefined
  try {
    local = useLocal()
  } catch {
    local = undefined
  }
  const directory = () => props.directory || (local ? decode64(local.slug()) : undefined)
  // Lift open state so the controller's heavy memos (message scans, yield sorts)
  // are gated while the popover is closed — otherwise every `message.updated`
  // token during streaming re-sorts the full catalog idle.
  const [isOpen, setIsOpen] = createSignal(props.defaultOpen ?? false)
  const workBuddyNow = useWorkBuddyPromotionClock(
    () => serverSDK().server.http,
    directory,
    isOpen,
  )
  const serverSDK = useServerSDK()
  const [sortMode, setSortMode] = createSignal<ModelSortMode>(persistedModelSort)
  const changeSort = (mode: ModelSortMode) => {
    persistedModelSort = mode
    setSortMode(mode)
    try { localStorage.setItem(modelSortStorageKey, mode) } catch { /* no storage in isolated embedding */ }
  }
  const [intelligence] = createResource(
    () => isOpen() ? serverSDK().server.http : undefined,
    fetchIntelligenceSnapshot,
  )
  let sync: ReturnType<typeof useServerSync> | undefined
  try { sync = useServerSync() } catch { /* embedded/model-only surface without sync context */ }
  const [workBuddyCatalogStatus, setWorkBuddyCatalogStatus] = createSignal<
    "idle" | "loading" | "fresh" | "cached" | "degraded" | "failed" | "retry-after" | "unavailable"
  >("idle")
  // Prefer actual presence in the currently visible list (covers late bootstrap),
  // but also demand a refresh when WorkBuddy is the selected provider context so a
  // static/partial shell can be upgraded without requiring a prior visible row race.
  const hasWorkBuddy = createMemo(() =>
    isOpen() &&
    (props.provider === "workbuddy" ||
      pickerHasWorkBuddy(props.provider, () => (props.model ?? local?.model)?.list())),
  )
  createEffect(() => {
    if (!isOpen() || !hasWorkBuddy()) return
    const dir = directory()
    if (!dir) return
    let active = true
    setWorkBuddyCatalogStatus("loading")
    void refreshWorkBuddyCatalog(serverSDK().server.http, dir).then((result) => {
      if (!active) return
      setWorkBuddyCatalogStatus(result.status)
      if (shouldSyncWorkBuddyProviderCatalog(result.status)) void sync?.().refreshProviders().catch(() => undefined)
    })
    onCleanup(() => { active = false })
  })
  const controller = createModelSelectorController({
    model: props.model,
    provider: () => props.provider,
    onSelect: () => props.onClose?.(),
    open: isOpen,
    lightweight: props.lightweight,
    sortMode,
    intelligence: () => intelligence.latest,
  })

  const handleCompare = () => {
    layout.models.toggle()
  }

  return (
    <ModelSelectorPopoverV2View
      trigger={props.trigger}
      placement={props.placement}
      models={controller.models}
      sortMode={sortMode}
      onSortModeChange={changeSort}
      intelligence={intelligence.latest}
      intelligenceFor={controller.intelligenceFor}
      groups={controller.groups}
      sections={controller.sections}
      isFavorite={controller.isFavorite}
      onToggleFavorite={controller.toggleFavorite}
      current={controller.current}
      currentVariant={controller.currentVariant}
      currentRouteIntent={controller.currentRouteIntent}
      supportsRouteIntent={controller.supportsRouteIntent}
      currentAccountID={controller.currentAccountID}
      groupOf={controller.groupOf}
      variants={controller.variants}
      selectVariant={controller.selectVariant}
      selectPinnedAccount={controller.selectPinnedAccount}
      select={controller.select}
      selectProviderDefault={controller.selectProviderDefault}
      selectRoutingStrategy={controller.selectRoutingStrategy}
      subProviderGet={controller.subProviderGet}
      subProviderSet={controller.subProviderSet}
      pricingFallback={controller.mergedPricingFallback}
      tables={controller.tables}
      onExternalOpenChange={(open) => {
        setIsOpen(open)
        props.onOpenChange?.(open)
      }}
      onCompare={handleCompare}
      workBuddyCatalogStatus={workBuddyCatalogStatus}
      workBuddyCatalogRateFor={(id) => workBuddyPublishedRateFor(serverSDK().server.http, directory(), id, workBuddyNow())}
      onManage={() => {
        void import("./dialog-manage-models").then((module) => {
          void dialog.show(() => <module.DialogManageModelsV2 />)
        })
      }}
      onManageCredentials={() => {
        const dir = directory()
        if (!dir) return
        void import("./dialog-credential-switcher").then((module) => {
          void dialog.show(() => <module.DialogCredentialSwitcherV2 directory={() => dir} />)
        })
      }}
      onClose={() => props.onClose?.()}
      model={props.model}
      defaultOpen={props.defaultOpen}
      commitSelectionBeforeClose={props.commitSelectionBeforeClose}
      lightweight={props.lightweight}
    />
  )
}

function createModelSelectorController(input: {
  provider: () => string | undefined
  model?: ModelState
  onSelect: () => void
  open?: () => boolean
  lightweight?: boolean
  sortMode?: () => ModelSortMode
  intelligence?: () => IntelligenceSnapshot | undefined
}) {
  const model = input.model ?? useLocal().model
  const lightweight = input.lightweight === true
  // Personal measured $/request is more relevant than the generic corpus.
  // Usage owns the compact historical aggregate; the selector never reads
  // session/message history to reconstruct it.
  let personal: ReturnType<typeof usePersonalUsage> | undefined
  try {
    personal = usePersonalUsage()
  } catch {
    personal = undefined
  }
  let forkUsage: ReturnType<typeof useForkUsage> | undefined
  try {
    forkUsage = useForkUsage()
  } catch {
    forkUsage = undefined
  }
  const isOpen = () => input.open?.() ?? true
  createEffect(() => {
    if (lightweight || !isOpen()) return
    void personal?.ensure()
    void forkUsage?.ensureGeneralUsage()
  })
  // Ordering waits for the user's own request mix, so an answer that is still
  // loading is never ranked on the wrong workload.
  const generalReady = () => forkUsage?.generalUsageReady() ?? true
  const rankingWorkloads = createMemo(() => rankingWorkloadsFor(forkUsage?.commonGeneralUsage()?.workload))
  const [idleReady, setIdleReady] = createSignal(false)
  const rankReady = () => idleReady() && generalReady()
  createEffect(() => {
    if (lightweight) {
      setIdleReady(false)
      return
    }
    if (!isOpen()) {
      setIdleReady(false)
      return
    }
    // Ranking/enrichment is deliberately NOT part of first useful paint.
    // requestIdleCallback may run before the next paint when the browser sees
    // idle time, so calling it immediately can still put a 50-70ms ranking
    // task directly on the click->paint critical path. Cross two frames first,
    // then admit the enrichment during idle. Warm reopens can replay the last
    // proven order synchronously without waiting for this gate (see allModels).
    let frame1 = 0
    let frame2 = 0
    let idleHandle: number | undefined
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    frame1 = requestAnimationFrame(() => {
      frame1 = 0
      frame2 = requestAnimationFrame(() => {
        frame2 = 0
        if (typeof requestIdleCallback !== "undefined") {
          idleHandle = requestIdleCallback(() => setIdleReady(true), { timeout: 160 })
          return
        }
        timeoutHandle = setTimeout(() => setIdleReady(true), 0)
      })
    })
    onCleanup(() => {
      if (frame1) cancelAnimationFrame(frame1)
      if (frame2) cancelAnimationFrame(frame2)
      if (idleHandle !== undefined && typeof cancelIdleCallback !== "undefined") cancelIdleCallback(idleHandle)
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
    })
  })
  const personalCosts = createMemo(() => {
    if (!isOpen() || !rankReady()) return undefined
    const durable = personal?.personalCosts()
    return durable && durable.size > 0 ? durable : undefined
  })
  // §21.4, §28: the ranking corpus upgrades from the pinned fallback to the
  // live Go workload when the tables fetch succeeds — deterministic either way.
  // Gated on open: avoid fetching+parsing while the picker is closed and idle.
  const [tables] = createResource(
    () => (!lightweight && isOpen() ? true : undefined),
    () => getUsageTables(),
  )
  // Cross-open in-memory cache (IndexedDB explicitly rejected: async +
  // structured-clone overhead, stale-rank risk). The fuzzy build
  // (O(unpriced × paid)) + threshold scan + corpus build are the ~50ms open
  // cost; keep them across closes keyed on catalog fingerprint so a reopen
  // with an unchanged catalog reuses them instead of rebuilding.
  let cachedMergedPricing: Map<string, import("@/utils/model-cost").ModelCost> | undefined
  let cachedMergedCatalogFp = ""
  let cachedThreshold:
    | Map<
        string,
        Array<{
          thresholdTokens: number
          operator: "<=" | ">"
          cost: { input: number; output: number; cache: { read: number; write: number } }
        }>
      >
    | undefined
  let cachedThresholdFp = ""
  let cachedBands: CorpusBands | undefined
  let cachedBandsTablesFp = ""
  let openOrderStructureFp: string | undefined
  let openOrderUsageRev: string | undefined
  // Set while closed; consumed once on the next open edge so usage-accrued
  // between opens invalidates the pin exactly once per open. Mid-open
  // recomputes never re-check (stability-within-open).
  let openEdgeUsageCheck = false
  // Lightweight revision over the inputs that feed the order: the request mix and
  // recorded use. The retained pin must not override freshly accrued usage:
  // recorded costs refresh per open but are not part of the catalog
  // fingerprint, so without this a new usage sample would be sorted and then
  // re-pinned back to the stale order. Fallback maps derive deterministically
  // from the primaries, so hashing the primaries suffices. Costs use
  // toPrecision(10) — stable for identical doubles, sensitive to real change.
  function usageRevOf(
    pCosts: Map<string, { cost: number; count: number }> | undefined,
    basisKey: string,
  ): string {
    let h = 0x811c9dc5
    const mix = (s: string) => {
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i)
        h = Math.imul(h, 0x01000193)
      }
      h ^= 0x9e3779b9
      h = Math.imul(h, 0x01000193)
    }
    if (pCosts) {
      mix(`p${pCosts.size}`)
      for (const k of [...pCosts.keys()].sort()) {
        const e = pCosts.get(k)!
        mix(`${k}=${e.cost.toPrecision(10)}:${e.count}`)
      }
    } else mix("p-")
    mix(`basis:${basisKey}`)
    return (h >>> 0).toString(16).padStart(8, "0")
  }
  const mixFingerprint = (hash: number, value: string) => {
    let h = hash
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    h ^= 0x9e3779b9
    return Math.imul(h, 0x01000193)
  }

  // Structural catalog revision. IDs alone are insufficient: ranking and
  // fuzzy/threshold fallbacks also depend on name/family/provider/prices. A
  // same-id repricing must invalidate caches just as surely as an insertion.
  // createMemo means the O(N) proof happens only when model.list itself changes,
  // not once for every downstream memo/open-order check.
  const catalogFp = createMemo(() => {
    try {
      return fingerprintModelCatalog(model.list())
    } catch {
      return ""
    }
  })
  // Usage-table revision, likewise memoized. Threshold and time-regime metadata
  // are rank inputs too; omitting them allowed a live pricing-table update to
  // retain a stale threshold/regime cache even when headline prices matched.
  const tablesFp = createMemo(() => {
    const t = tables.latest as import("@/utils/model-usage-profile").UsageTables | undefined
    const profile = t?.profile
    const pricing = t?.pricing
    if (!profile || !pricing || (profile.length === 0 && pricing.length === 0)) return ""
    let h = 0x811c9dc5
    for (const e of profile) {
      for (const n of e.names) h = mixFingerprint(h, n)
      h = mixFingerprint(h, `${e.profile.input}|${e.profile.cached}|${e.profile.output}`)
    }
    for (const e of pricing) {
      for (const n of e.names) h = mixFingerprint(h, n)
      h = mixFingerprint(
        h,
        `${e.pricing.input}|${e.pricing.output}|${e.pricing.cache?.read ?? 0}|${e.pricing.cache?.write ?? 0}|${e.threshold?.operator ?? ""}|${e.threshold?.tokens ?? ""}|${e.timeRegime ?? ""}`,
      )
    }
    return `p${profile.length}:r${pricing.length}:${(h >>> 0).toString(16).padStart(8, "0")}`
  })
  const bands = createMemo(() => {
    // Cache-first: identical tables fingerprint reuses bands without rebuild,
    // even across closes (memos below are idle-gated while closed).
    const tfp = tablesFp()
    if (tfp && cachedBands && cachedBandsTablesFp === tfp) return cachedBands
    if (!isOpen() || !rankReady()) return undefined
    const p = tables.latest?.profile
    if (!p || p.length === 0) return undefined
    const built = buildStandardWorkloadCorpus(p.map((e) => e.profile))
    if (tfp) {
      cachedBands = built
      cachedBandsTablesFp = tfp
    }
    return built
  })
  const thresholdMap = createMemo(() => {
    // Cache-first keyed on catalog + tables fingerprint; exact same output as
    // a fresh build (same builders), reused across closes.
    const cfp = catalogFp()
    const tfp = tablesFp()
    const fp = cfp && tfp ? `${cfp}|${tfp}` : ""
    if (fp && cachedThreshold && cachedThresholdFp === fp) return cachedThreshold
    if (!isOpen() || !rankReady()) return undefined
    const pricing = tables.latest?.pricing
    if (!pricing || pricing.length === 0) return undefined
    // Build threshold-tier map for Qwen/Grok/GPT-Luna style dual rows (§8).
    // Use the full model list (not just visible/filtered) so that a model
    // hidden via visibility still contributes its threshold tiers for fallback.
    const map = new Map<
      string,
      Array<{
        thresholdTokens: number
        operator: "<=" | ">"
        cost: { input: number; output: number; cache: { read: number; write: number } }
      }>
    >()
    const raw = model.list()
    // Y3 hoisted: the pricing table is invariant across this loop, so prepare
    // the threshold index (filter + name normalize) once instead of per model.
    const prepared = prepareThresholdIndex(pricing)
    for (const item of raw) {
      const tp = collectThresholdPricingFromIndex(prepared, {
        name: item.name,
        family: (item as unknown as { family?: string }).family,
        id: item.id,
      })
      if (tp) map.set(modelKey(item as ModelItem), tp as never)
    }
    const out = map.size > 0 ? map : undefined
    if (fp && out) {
      cachedThreshold = out
      cachedThresholdFp = fp
    }
    return out
  })

  // The official Go catalog replaces stale models.dev rates for Go rows before
  // they enter ranking or display. Catalog rows are already time-blended for
  // peak-priced models, so a single expected cost flows through the shared
  // cheapness comparator without teaching it a second pricing source.
  const officialPricing = createMemo(() => {
    if (!isOpen() || !rankReady()) return undefined
    const entries = tables.latest?.pricing
    if (!entries?.length) return undefined
    return officialPricingByKey(entries, model.list())
  })

  const projectDisplayModel = createDisplayModelProjector<ModelItem>()
  const unsorted = createMemo(() => {
    // The old filter/filter/map pipeline allocated two intermediate arrays
    // and checked the reactive provider constraint for every catalog item.
    // Keep the exact row projection with a single pass and no intermediate
    // catalog-sized allocations.
    const provider = input.provider()
    const official = officialPricing()
    const result: ModelItem[] = []
    for (const item of model.list()) {
      if (provider && item.provider.id !== provider) continue
      if (!model.visible({ modelID: item.id, providerID: item.provider.id })) continue
      const priced = official?.get(`opencode-go:${item.id}`)
      const projected = priced ? ({ ...item, cost: priced.expected } as ModelItem) : item
      result.push(projectDisplayModel(projected, providerDisplayName(item.provider.id, item.provider.name)))
    }
    return result
  })
  const collapsedGroups = createMemo(() => collapseAccountVariants(unsorted(), MULTI_ACCOUNT_PROVIDERS))
  const groupIndex = createMemo(() => indexModelGroups(collapsedGroups()))
  const canonicalModels = createMemo(() => collapsedGroups().map((group) => group.canonical))
  // Visibility/provider filters are not part of the raw catalog revision, but
  // they change the exact ranked set. Hash that set once per structural change
  // so a hidden/unhidden model cannot accidentally inherit a stale pinned list.
  const visibleOrderFp = createMemo(() => {
    const list = canonicalModels()
    let h = 0x811c9dc5
    for (const item of list) h = mixFingerprint(h, modelKey(item))
    return `${list.length}:${(h >>> 0).toString(16).padStart(8, "0")}`
  })
  const rankStructureFp = createMemo(() => {
    const catalog = catalogFp()
    if (!catalog) return ""
    return `${catalog}|${tablesFp()}|${visibleOrderFp()}`
  })
  // Even before deferred yield ranking, providers' genuine free tiers belong
  // ahead of paid models. Use the same monetary taxonomy as the full ranker.
  const preliminaryModels = createMemo(() => sortModelsForFirstPaint(canonicalModels()))
  // Pricing fallback: same model id across providers is ~same price (except
  // openrouter). If a model is unpriced on one provider, borrow a sibling's
  // published price instead of sorting it as unpriced/last. Build from the
  // full catalog (not just visible/filtered) so that a hidden sibling can
  // still donate its pricing.
  const mergedPricingFallback = createMemo(() => {
    // Cache-first: unchanged catalog fingerprint reuses the merged map
    // (exact-wins-over-fuzzy retained in pricingFallbackForCatalog) without
    // rebuilding the O(unpriced × paid) fuzzy scan. Never caches the
    // empty-catalog case so the view's props.models("") fallback stays intact.
    const cfp = catalogFp()
    if (cfp && cachedMergedPricing && cachedMergedCatalogFp === cfp) return cachedMergedPricing
    if (!isOpen() || !rankReady()) return undefined
    const merged = pricingFallbackForCatalog(model.list() as never, cfp || undefined)
    if (cfp && merged) {
      cachedMergedPricing = merged
      cachedMergedCatalogFp = cfp
    }
    return merged
  })
  let openOrder: string[] | undefined
  const clearOpenOrder = () => {
    openOrder = undefined
    openOrderStructureFp = undefined
    openOrderUsageRev = undefined
  }
  // Replay a proven order in O(N). The old warm path performed a fresh
  // O(N log N) yield sort and then another sort solely to put the rows back in
  // this already-known order. Missing/new keys are appended deterministically;
  // normal structural changes invalidate the pin before this path is used.
  const applyOpenOrder = (list: ModelItem[]) => {
    if (!openOrder) return list
    const byKey = new Map<string, ModelItem>()
    for (const item of list) byKey.set(modelKey(item), item)
    const ordered: ModelItem[] = []
    for (const key of openOrder) {
      const item = byKey.get(key)
      if (!item) continue
      ordered.push(item)
      byKey.delete(key)
    }
    for (const item of list) {
      const key = modelKey(item)
      if (!byKey.has(key)) continue
      ordered.push(item)
      byKey.delete(key)
    }
    return ordered
  }
  const allModels = createMemo(() => {
    const list = canonicalModels()
    const structureFp = rankStructureFp()
    const structureMatches = !!openOrder && !!structureFp && structureFp === openOrderStructureFp

    if (!isOpen()) {
      // Validate the retained order once while closed. In particular, a usage
      // table that arrived after first-open ranking now invalidates the pin;
      // the prior code merely copied the new table fingerprint onto the stale
      // order and could preserve fallback-corpus ranking indefinitely.
      if (openOrder && structureFp && !structureMatches) clearOpenOrder()
      openEdgeUsageCheck = true
      return preliminaryModels()
    }

    if (!rankReady()) {
      // Warm reopen: show the previously proven rank immediately, with zero
      // pricing/yield work on the click path. A structural revision observed
      // before first paint invalidates it; changes arriving later in this open
      // are intentionally adopted on the next open to avoid rows moving under
      // the pointer.
      if (openOrder && structureMatches) return applyOpenOrder(list)
      if (openOrder && structureFp && openEdgeUsageCheck) clearOpenOrder()
      return preliminaryModels()
    }

    const pCosts = personalCosts()
    const basisKey = rankingWorkloadKey(rankingWorkloads())
    let usageRev: string | undefined
    if (openOrder && structureMatches) {
      // Mid-open recomputes never rerank a proven list. On a reopen, prove only
      // the genuinely dynamic personal-usage inputs; if unchanged, return the
      // pin before touching corpus/fallback/ranking machinery.
      if (!openEdgeUsageCheck) return applyOpenOrder(list)
      openEdgeUsageCheck = false
      usageRev = usageRevOf(pCosts, basisKey)
      if (usageRev === openOrderUsageRev) return applyOpenOrder(list)
    } else if (openOrder) {
      // A structural change discovered after the menu was already interactive
      // stays pinned for this open; closing performs the invalidation. If this
      // is the opening edge, invalidate now so the first enrichment is fresh.
      if (!openEdgeUsageCheck) return applyOpenOrder(list)
      clearOpenOrder()
      openEdgeUsageCheck = false
    }

    const b = bands()
    const tmap = thresholdMap()
    const priceFallback = mergedPricingFallback()
    const sorted = sortByCheapness(list as never, {
      workloads: rankingWorkloads() ?? b?.corpus,
      thresholdPricing: tmap as never,
      pricingFallback: priceFallback as never,
      recorded: pCosts as never,
    }) as unknown as typeof list
    openOrder = sorted.map(modelKey)
    openOrderStructureFp = structureFp || undefined
    openOrderUsageRev = usageRev ?? usageRevOf(pCosts, basisKey)
    openEdgeUsageCheck = false
    return sorted
  })
  const intelligenceIndex = createMemo(() => {
    const snapshot = input.intelligence?.()
    return snapshot && snapshot.models.length ? indexIntelligence(snapshot.models) : undefined
  })
  const intelligenceScores = createMemo(() => {
    const index = intelligenceIndex()
    const result = new Map<string, number>()
    if (!index) return result
    for (const item of canonicalModels()) {
      const value = intelligenceForModel(item, index)
      if (value !== undefined) result.set(modelKey(item), value)
    }
    return result
  })
  const rankedModels = createMemo(() => {
    const priced = allModels()
    return input.sortMode?.() === "intelligence" ? sortByIntelligence(priced, intelligenceScores()) : priced
  })
  const searchableFields = createMemo(() => prepareModelGroupSearchFields(collapsedGroups()))
  const searchOrderIndex = createModelSearchOrderIndexCache<ModelItem, ReturnType<typeof groupIndex>>(
    (group, item) => group.get(modelKey(item))?.key ?? modelKey(item),
  )

  const key = (item: ModelItem) => ({ modelID: item.id, providerID: item.provider.id })
  // LocalModelState.current() returns a resolved ModelItem from
  // models.find(), with its provider identity on `value.provider.id`.
  // A previous flat `value.providerID` assumption silently constructed
  // "undefined:<model>", losing group/variant selection highlights after
  // choosing an account-qualified WorkBuddy model.
  const currentKey = (value: ModelItem) => modelKey(value)
  const currentGroup = (value: { providerID: string; modelID: string }) =>
    groupIndex().get(`${value.providerID}:${value.modelID}`) ??
    groupForModelID(collapsedGroups(), value.providerID, value.modelID)
  const toCurrentRef = (value: ModelItem) => ({
    providerID: value.provider.id,
    modelID: value.id,
  })
  const current = createMemo(() => {
    const value = model.current()
    if (!value) return undefined
    return currentGroup(toCurrentRef(value))?.key ?? currentKey(value)
  })
  const currentVariant = createMemo(() => {
    const value = model.current()
    return value
      ? groupIndex()
          .get(currentKey(value))
          ?.variants.find((variant) => variant.item.id === value.id)
      : undefined
  })
  // Account pinned on the current model, including ids the group index never
  // saw (synthesized submenu rows). Falls back to parsing the transport
  // suffix (for example `model@zen-…`) so the checkmark survives.
  const currentAccountID = createMemo(() => {
    const value = model.current()
    if (!value) return undefined
    const intent = model.routeIntent?.current()
    if (intent?.kind === "account" && isHostedAccountProvider(value.provider.id)) return intent.accountID
    const group = currentGroup(toCurrentRef(value))
    const byItem = group?.variants.find((variant) => variant.item.id === value.id)
    if (byItem) return byItem.accountID
    return splitModelIDForProvider(value.id, value.provider.id).accountID
  })

  // A favorited account variant marks its whole group favorited; the row that
  // represents the group is whichever one the search actually matched.
  const isFavoriteGroup = (group: ModelGroup<ModelItem> | undefined, item: ModelItem) =>
    group
      ? model.favorite.isFavorite(key(group.canonical)) ||
        group.variants.some((variant) => model.favorite.isFavorite(key(variant.item)))
      : model.favorite.isFavorite(key(item))
  const recentGroupKeys = () => {
    const groups = groupIndex()
    const seen = new Set<string>()
    const keys: string[] = []
    for (const entry of model.recent() ?? []) {
      if (!entry) continue
      const group = groups.get(modelKey(entry))
      if (!group || seen.has(group.key)) continue
      seen.add(group.key)
      keys.push(group.key)
    }
    return keys
  }

  return {
    intelligenceFor: (item: ModelItem) => resolveIntelligenceForModel(item, intelligenceIndex()),
    models: (search: string) => {
      const query = search.trim()
      if (!query) return rankedModels()
      const matched = filterPreparedModelGroupsForSearch(collapsedGroups(), query, searchableFields())
      if (matched.length <= 1) return matched
      // Preserve account-variant matches, but order by the same canonical
      // ranking as the unfiltered selector instead of raw catalog insertion.
      const index = groupIndex()
      const getGroup = (item: ModelItem) => index.get(modelKey(item))?.key ?? modelKey(item)
      const ranked = rankedModels()
      // Sparse query: reuse the per-catalog rank map (O(M log M)).
      // Broad provider searches: linear scan remains better than sorting M≈N.
      return matched.length * 2 < ranked.length
        ? orderModelSearchMatchesIndexed(searchOrderIndex(ranked, index), matched, getGroup)
        : orderModelSearchMatches(ranked, matched, getGroup)
    },
    groups: (models: ModelItem[]) => {
      const byProvider = new Map<string, ModelItem[]>()
      for (const item of models) {
        const group = byProvider.get(item.provider.id)
        if (group) group.push(item)
        else byProvider.set(item.provider.id, [item])
      }
      return Array.from(byProvider, ([category, items]) => ({ category, items })).sort(sortModelGroups)
    },
    // Favorites/Recent are a projection of the search-filtered list, not a
    // second catalog pass: a section may only hold rows the query matched.
    sections: (models: ModelItem[]): ModelSectionSelection<ModelItem> => {
      const groups = groupIndex()
      return selectModelSections(models, {
        keyOf: modelKey,
        groupKeyOf: (item) => groups.get(modelKey(item))?.key ?? modelKey(item),
        isFavorite: (item) => isFavoriteGroup(groups.get(modelKey(item)), item),
        recentGroupKeys: recentGroupKeys(),
      })
    },
    isFavorite: (item: ModelItem) => isFavoriteGroup(groupIndex().get(modelKey(item)), item),
    toggleFavorite: (item: ModelItem) => model.favorite.toggle(key(item)),
    current,
    currentVariant,
    currentRouteIntent: () => model.routeIntent?.current(),
    supportsRouteIntent: !!model.routeIntent,
    currentAccountID,
    groupOf: (item: ModelItem): ModelGroup<ModelItem> | undefined => groupIndex().get(modelKey(item)),
    variants: (item: ModelItem) => groupIndex().get(modelKey(item))?.variants ?? [],
    selectVariant: (item: ModelItem, selection: string) => {
      const group = groupIndex().get(modelKey(item))
      const selected = group ? variantForAccount(group, selection) : undefined
      if (selected) {
        model.set({ modelID: selected.id, providerID: selected.provider.id }, { recent: true })
        input.onSelect()
      }
    },
    selectPinnedAccount: (item: ModelItem, accountID: string) => {
      if (!model.routeIntent) return false
      const selected = pinnedHostedAccount(item, accountID)
      if (!selected) return false
      model.set(selected, { recent: true })
      input.onSelect()
      return true
    },
    select: (item: ModelItem) => {
      model.set({ modelID: item.id, providerID: item.provider.id }, { recent: true })
      input.onSelect()
    },
    selectProviderDefault: (item: ModelItem) => {
      // Provider default is the bare model with no persisted strategy. Do not
      // let route-intent inheritance silently turn it back into the previous
      // Adaptive/Round Robin choice.
      model.set(
        { modelID: splitModelIDForProvider(item.id, item.provider.id).baseModelID, providerID: item.provider.id },
        { recent: true, clearRouteIntent: true },
      )
      input.onSelect()
    },
    selectRoutingStrategy: (item: ModelItem, strategy: ProviderRouteStrategy) => {
      if (!model.routeIntent || !isAccountRoutingProvider(item.provider.id)) return
      model.set(
        {
          modelID: splitModelIDForProvider(item.id, item.provider.id).baseModelID,
          providerID: item.provider.id,
          routeIntent: { kind: "strategy", strategy },
        },
        { recent: true },
      )
      input.onSelect()
    },
    subProviderGet: (item: ModelItem) => model.subProvider.get({ providerID: item.provider.id, modelID: item.id }),
    subProviderSet: (item: ModelItem, value: string | undefined) =>
      model.subProvider.set({ providerID: item.provider.id, modelID: item.id }, value),
    mergedPricingFallback: () => mergedPricingFallback(),
    tables: () => tables.latest as import("@/utils/model-usage-profile").UsageTables | undefined,
  }
}

type SelectorRenderRow = SelectorVirtualRow<ModelItem>

function ModelSelectorPopoverV2View(props: {
  trigger: ModelSelectorTrigger
  placement?: ComponentProps<typeof MenuV2>["placement"]
  models: (search: string) => ModelItem[]
  sortMode?: () => ModelSortMode
  onSortModeChange?: (mode: ModelSortMode) => void
  intelligence?: IntelligenceSnapshot
  intelligenceFor?: (item: ModelItem) => IntelligenceReferenceModel | undefined
  groups: (models: ModelItem[]) => { category: string; items: ModelItem[] }[]
  sections: (models: ModelItem[]) => ModelSectionSelection<ModelItem>
  isFavorite: (item: ModelItem) => boolean
  onToggleFavorite: (item: ModelItem) => void
  current: () => string | undefined
  currentVariant: () => { accountID: string; item: ModelItem } | undefined
  currentRouteIntent: () => ReturnType<NonNullable<ModelState["routeIntent"]>["current"]>
  supportsRouteIntent: boolean
  /** Explicit route account first, legacy catalog suffix only for older selections. */
  currentAccountID?: () => string | undefined
  groupOf: (item: ModelItem) => ModelGroup<ModelItem> | undefined
  variants: (item: ModelItem) => { accountID: string; item: ModelItem }[]
  selectVariant: (item: ModelItem, selection: string) => void
  selectPinnedAccount: (item: ModelItem, accountID: string) => boolean
  select: (item: ModelItem) => void
  selectProviderDefault: (item: ModelItem) => void
  selectRoutingStrategy: (item: ModelItem, strategy: ProviderRouteStrategy) => void
  subProviderGet: (item: ModelItem) => string | undefined
  subProviderSet: (item: ModelItem, value: string | undefined) => void
  onCompare: () => void
  workBuddyCatalogStatus?: () => "idle" | "loading" | "fresh" | "cached" | "degraded" | "failed" | "retry-after" | "unavailable"
  workBuddyCatalogRateFor?: (modelID: string) => import("@/utils/workbuddy-catalog-refresh").WorkBuddyPublishedRate | undefined
  onManage: () => void
  onManageCredentials: () => void
  onClose: () => void
  model?: ModelState
  onExternalOpenChange?: (open: boolean) => void
  defaultOpen?: boolean
  commitSelectionBeforeClose?: boolean
  lightweight?: boolean
  pricingFallback?: () => Map<string, import("@/utils/model-cost").ModelCost> | undefined
  tables?: () => import("@/utils/model-usage-profile").UsageTables | undefined
}) {
  const language = useLanguage()
  const [store, setStore] = createStore({
    open: props.defaultOpen ?? false,
    search: persistedModelSearch,
    active: "",
    tooltip: "",
    rail: "",
    submenu: "",
  })
  let local: ReturnType<typeof useLocal> | undefined
  try {
    local = useLocal()
  } catch {
    local = undefined
  }
  const modelState = () => props.model ?? local?.model
  const railOrder = () => modelState()?.order?.get("rail") ?? []
  const applyRailOrder = (items: { id: string; name: string }[]): { id: string; name: string }[] => {
    return applySectionOrder(items, railOrder(), (item) => item.id)
  }
  const persistRailOrder = (ids: string[]) => {
    modelState()?.order?.set("rail", ids)
  }
  const forkUsage = useForkUsage()
  // Provider catalog refresh (see selectAccount step 2b): multi-account
  // provider hooks emit per-account ids at provider-load time, but the app
  // caches that catalog while quota reads the vault live — accounts enrolled
  // after load (vault edit) appear in the submenu but not the catalog until
  // the `providers` queries are refetched. Same degrade-on-missing pattern.
  let serverSync: ReturnType<typeof useServerSync> | undefined
  try {
    serverSync = useServerSync()
  } catch {
    serverSync = undefined
  }
  let personal: ReturnType<typeof usePersonalUsage> | undefined
  if (!props.lightweight) {
    try {
      personal = usePersonalUsage()
    } catch {
      personal = undefined
    }
  }
  createEffect(() => {
    if (props.lightweight || !store.open) return
    void personal?.ensure()
    // Land the local generalized projection first so every row can show a
    // useful workload/cost estimate without waiting on remote provider quota
    // fan-out. Direct quota-backed capacity follows immediately afterward.
    void forkUsage.ensureGeneralUsage().finally(() => void forkUsage.ensureCapacity())
  })
  // Reuse the app-wide clock, rather than creating another interval for each
  // mounted picker (including inactive composer instances).
  const limitsNow = useNow(() => store.open)
  const limits = props.lightweight
    ? ({ providers: () => [] } as unknown as ReturnType<typeof useLimits>)
    : useLimits({ now: limitsNow, active: () => store.open })
  // WorkBuddy bills credits-per-request across several independent accounts, so
  // its stretch estimate cannot ride the OpenCode-Go USD-window path. This is a
  // pure projection of the quota result `useLimits` already polls — no extra
  // network traffic.
  const workbuddy = props.lightweight
    ? ({
        accounts: () => [],
        forModel: () => undefined,
        rateFor: (modelID: string) => {
          const rate = props.workBuddyCatalogRateFor?.(modelID)
          if (!rate || (!rate.creditsFree && rate.credits <= 0)) return undefined
          return {
            rate: rate.credits,
            free: rate.creditsFree,
            label: rate.creditsLabel,
            ...(rate.promotionLabel ? { promotion: rate.promotionLabel } : {}),
          }
        },
        modelVariants: () => [],
        result: () => undefined,
      } as ReturnType<typeof useWorkBuddyUsage>)
    : useWorkBuddyUsage({ limits, catalogRateFor: props.workBuddyCatalogRateFor })
  const genspark = props.lightweight
    ? ({
        remainingCredits: () => undefined,
        forModel: () => undefined,
        rateFor: () => undefined,
        result: () => undefined,
      } as unknown as ReturnType<typeof useGensparkUsage>)
    : useGensparkUsage({ limits })
  // Account labels for the model picker — the server's model names are cached
  // in Provider.list() and still carry the old numeric label until the cache is
  // invalidated after a vault edit. Quota's `workbuddyAccounts` rows are
  // live (read directly from the vault on every poll), so prefer those.
  const accountLabels = createMemo(() => {
    const map = new Map<string, string>()
    for (const p of limits.providers() ?? []) {
      const usage = (p as any).result?.usage
      for (const acct of usage?.workbuddyAccounts ?? [])
        if (acct.accountId && acct.label) map.set(acct.accountId, acct.label)
      for (const acct of usage?.zenAccounts ?? []) if (acct.keyId && acct.label) map.set(acct.keyId, acct.label)
    }
    // opencode and opencode-go accounts (env + vault) are all reported by the
    // pool through the `opencode` quota adapter's `zenAccounts`, so their
    // labels resolve here for both providers. Vault UUIDs are kept for legacy
    // synthesized rows (old servers); their pool ids (`zen-<hash>`) come from
    // the zenAccounts rows above.
    for (const cred of forkUsage.credentials.latest ?? []) if (cred.id && cred.label) map.set(cred.id, cred.label)
    return map.size > 0 ? map : undefined
  })
  const zenKeyLimits = createMemo(() => {
    const map = new Map<
      string,
      {
        label: string
        state: "ready" | "cooling" | "exhausted" | "unknown"
        exhausted: boolean
        usedObserved: number | null
        limitEstimate: number | null
        remainingPercent: number | null
      }
    >()
    for (const p of limits.providers() ?? []) {
      const usage = (p as any).result?.usage
      for (const acct of usage?.zenAccounts ?? []) if (acct.keyId) map.set(acct.keyId, acct)
    }
    return map
  })
  // A refreshed pool can replace account A with B without changing its
  // length. One roster revision per quota update avoids per-row scans and
  // prevents the submenu from pinning an account that was just removed.
  const zenRosterRevision = createMemo(() => hostedAccountRosterRevision(zenKeyLimits()))
  // Backend variants exist only for providers whose plugin emits them
  // (WorkBuddy and Zen's `opencode`). opencode-go keys live in the
  // fork credential store, so they never arrive as catalog variants. When a
  // provider has >1 key/credential but no collapsed group, synthesize a
  // display-only group so the row renders the account submenu (which embeds
  // the model tooltip) instead of a plain row plus the floating tooltip.
  // Shared by tooltip suppression and row rendering so the two can't drift.
  // Per-row group cache: building the synthesized variant arrays
  // (Array.from + map + labeled clones) on every call costs one allocation
  // burst per mounted virtual row per render. Cache by model key and reuse
  // while the inputs are unchanged (source group identity + live account
  // source sizes). O(1) hit path; recompute only when quota/credential data
  // actually changes.
  const buildAccountGroup = (
    item: ModelItem,
    group: ModelGroup<ModelItem> | undefined,
  ): ModelGroup<ModelItem> | undefined => {
    // The live account roster is authoritative for Zen/Go. Catalog variants
    // can be stale after a key replacement or absent altogether. Display
    // account rows without inventing model IDs or depending on variant count.
    if (isHostedAccountProvider(item.provider.id) && props.supportsRouteIntent)
      return hostedAccountDisplayGroup(item, zenKeyLimits(), group)
    if (group && group.variants.length > 1) return group
    return group
  }
  const accountGroupCache = new WeakMap<
    ModelItem,
    {
      sourceGroup: ModelGroup<ModelItem> | undefined
      zenRosterRevision: string
      result: ModelGroup<ModelItem> | undefined
    }
  >()
  const accountGroupFor = (item: ModelItem): ModelGroup<ModelItem> | undefined => {
    const sourceGroup = props.groupOf(item)
    // Non-hosted model groups do not depend on the live Zen account roster.
    const revision = isHostedAccountProvider(item.provider.id) ? zenRosterRevision() : ""
    const cached = accountGroupCache.get(item)
    if (cached && cached.sourceGroup === sourceGroup && cached.zenRosterRevision === revision) return cached.result
    const result = buildAccountGroup(item, sourceGroup)
    accountGroupCache.set(item, { sourceGroup, zenRosterRevision: revision, result })
    return result
  }

  const [localTables] = createResource(
    () => (!props.lightweight && store.open && !props.tables ? true : undefined),
    () => getUsageTables(),
  )
  const tablesLatest = () => props.tables?.() ?? localTables.latest
  const profileTable = () => tablesLatest()?.profile ?? []
  const pricingTable = () => tablesLatest()?.pricing ?? []
  const preparedThresholdPricing = createMemo(() => {
    const pricing = pricingTable()
    return pricing.length > 0 ? prepareThresholdIndex(pricing) : undefined
  })
  // The prepared index is shared, but collecting matching tier rows was still
  // repeated by the visible usage loop, tooltip, and row presentation. Cache
  // per catalog object; replacing the table discards all previous matches.
  let thresholdCacheIndex: ReturnType<typeof preparedThresholdPricing>
  let thresholdCache = new WeakMap<ModelItem, ThresholdPricing | undefined>()
  const thresholdPricingFor = (item: ModelItem): ThresholdPricing | undefined => {
    const prepared = preparedThresholdPricing()
    if (!prepared) return undefined
    if (thresholdCacheIndex !== prepared) {
      thresholdCacheIndex = prepared
      thresholdCache = new WeakMap()
    }
    if (thresholdCache.has(item)) return thresholdCache.get(item)
    const value = collectThresholdPricingFromIndex(prepared, {
      name: item.name,
      family: (item as unknown as { family?: string }).family,
      id: item.id,
    }) as ThresholdPricing | undefined
    thresholdCache.set(item, value)
    return value
  }
  // OpenRouter endpoint metadata is server-scoped. Do not acquire the
  // directory-owned SDK merely to reach these unified-SDK routes; global
  // surfaces such as /scheduled intentionally have no ambient SDKProvider.
  const serverSDK = useServerSDK()
  const freeUsage = props.lightweight
    ? ({
        data: () => undefined,
        refetch: () => undefined,
        refresh: () => undefined,
        loading: () => false,
      } as ReturnType<typeof useOpenRouterFreeUsage>)
    : useOpenRouterFreeUsage()
  // Pricing fallback for display: same model id across providers is ~same cost
  // (except openrouter). Build from the full catalog so that an unpriced
  // variant can show a borrowed sibling price instead of "—".
  // Ordinary selectors defer all fuzzy enrichment to their controller; a
  // standalone custom picker without one computes its fallback on open.
  // Both reuse the same weak catalog cache when they see the same snapshot.
  const mergedPricingFallbackForDisplay = createMemo(() => {
    if (props.pricingFallback) return props.pricingFallback()
    if (props.lightweight || !store.open) return undefined
    let list: ModelItem[] = []
    try {
      const full = local?.model.list() ?? []
      if (full.length > 0) list = full as ModelItem[]
    } catch {}
    if (list.length === 0) {
      try {
        list = props.models("") as ModelItem[]
      } catch {}
    }
    return pricingFallbackForCatalog(list as never)
  })
  // Hit rate maps: Usage-owned personal aggregate + OpenRouter endpoint telemetry.
  // Openrouter is built from openRouterStore endpoints.
  // Both are per provider:model and also aggregated by model id for cross-provider fallback.
  // Gated on store.open: map derivation is cheap but still gated.
  const personalHitRates = createMemo(() => {
    if (props.lightweight) return undefined
    if (!store.open) return undefined
    const durable = personal?.hitRates()
    return durable && durable.size > 0 ? durable : undefined
  })
  const personalHitRateFallback = createMemo(() => {
    if (!store.open) return undefined
    const m = personalHitRates()
    if (!m) return undefined
    const byModel = new Map<string, { sum: number; count: number }>()
    for (const [key, hr] of m.entries()) {
      const modelId = key.slice(key.indexOf(":") + 1)
      const agg = byModel.get(modelId)
      if (!agg) byModel.set(modelId, { sum: hr, count: 1 })
      else {
        agg.sum += hr
        agg.count++
      }
    }
    const out = new Map<string, number>()
    for (const [modelId, agg] of byModel.entries()) out.set(modelId, agg.sum / agg.count)
    return out.size > 0 ? out : undefined
  })
  const [openRouterStore, setOpenRouterStore] = createStore<
    Record<string, { loading: boolean; endpoints: OpenRouterEndpoint[] | undefined }>
  >({})
  const openRouterHitRates = createMemo(() => {
    if (!store.open) return undefined
    const map = new Map<string, number>()
    for (const [modelId, entry] of Object.entries(
      openRouterStore as Record<string, { endpoints?: OpenRouterEndpoint[] }>,
    )) {
      const eps = (entry as { endpoints?: OpenRouterEndpoint[] })?.endpoints
      if (!eps || eps.length === 0) continue
      let sum = 0
      let cnt = 0
      for (const ep of eps) {
        const h = ep.telemetry?.cacheHitPercent
        if (h === undefined || !Number.isFinite(h)) continue
        sum += h > 1 ? h / 100 : h
        cnt++
      }
      if (cnt > 0) map.set(`openrouter:${modelId}`, sum / cnt)
    }
    return map.size > 0 ? map : undefined
  })
  const openRouterHitRateFallback = createMemo(() => {
    if (!store.open) return undefined
    const m = openRouterHitRates()
    if (!m) return undefined
    const out = new Map<string, number>()
    for (const [key, hr] of m.entries()) {
      const modelId = key.slice(key.indexOf(":") + 1)
      out.set(modelId, hr)
    }
    return out.size > 0 ? out : undefined
  })
  const combinedHitRates = createMemo(() => {
    if (!store.open) return undefined
    const personal = personalHitRates()
    const openRouter = openRouterHitRates()
    if (!personal && !openRouter) return undefined
    const combined = new Map<string, number>()
    if (personal) for (const [k, v] of personal.entries()) combined.set(k, v)
    if (openRouter) for (const [k, v] of openRouter.entries()) if (!combined.has(k)) combined.set(k, v)
    return combined
  })
  const combinedHitRateFallback = createMemo(() => {
    if (!store.open) return undefined
    const personalFb = personalHitRateFallback()
    const openRouterFb = openRouterHitRateFallback()
    if (!personalFb && !openRouterFb) return undefined
    const combined = new Map<string, number>()
    if (personalFb) for (const [k, v] of personalFb.entries()) combined.set(k, v)
    if (openRouterFb) for (const [k, v] of openRouterFb.entries()) if (!combined.has(k)) combined.set(k, v)
    return combined
  })
  // O(1) per-row hit rate: the provider:model key first, then the cross-provider
  // model-id average. Both inputs are Maps already materialized above, so this is
  // two map hits per render — no new fetch, scan, or history work. Embedded
  // submenu tooltips (multi-account rows included) read it through here instead
  // of the durable personal store, which V2 hover must never bind.
  const hitRateForItem = (item: ModelItem): number | undefined => {
    const direct = combinedHitRates()?.get(modelKey(item))
    if (direct !== undefined) return direct
    return combinedHitRateFallback()?.get(item.id)
  }
  let searchRef: HTMLInputElement | undefined
  let contentRef: HTMLDivElement | undefined
  let railListRef: HTMLDivElement | undefined
  const dismiss = createMenuDismissController(() => contentRef)
  let focusTimer: ReturnType<typeof setTimeout> | undefined
  let focusFrame = 0
  let disposed = false

  // The shared active-only clock already drives quota countdowns. Bucket it
  // by minute so no second timer runs while the selector is closed, and rows
  // receive updates only when the pricing period actually changes.
  const deepSeekMinute = createMemo(() => {
    // When all clock consumers were suspended, the shared signal retains its
    // last tick. On reopening, use wall time immediately instead of painting
    // a stale peak/off-peak period until the global clock effect subscribes.
    const tick = limitsNow()
    return Math.floor((store.open ? Date.now() : tick) / 60_000)
  })
  const deepSeekPeriod = createMemo(() => deepSeekRatePeriod(new Date(deepSeekMinute() * 60_000)))

  // Centralized OpenRouter endpoint cache: one store + one telemetry enrichment
  // path instead of per-row signals/fetches. Upstream ranking is deliberately
  // separate from the model-level Usage Yield sort: providers serving the same
  // model are tri-ranked by equal-weight speed, displayed $/M, and cache-hit
  // percentile. See openrouter-endpoint-ranking.ts for the scale-free fusion.
  const fetchOpenRouterEndpoints = async (model: string): Promise<OpenRouterEndpoint[]> => {
    const endpointsResponse = await serverSDK().client.experimental.openrouterEndpoints.get(
      { model },
      { throwOnError: true },
    )
    const endpoints = normalizeOpenRouterEndpoints(endpointsResponse.data)
    // Before the slower historical telemetry arrives, 30m endpoint throughput
    // can already participate in ranking; missing cache-hit simply removes that
    // dimension until enrichment rather than inventing a value.
    return rankOpenRouterEndpoints(endpoints).map((entry) => entry.endpoint)
  }
  const addOpenRouterTelemetry = async (model: string, endpoints: OpenRouterEndpoint[]) => {
    // Best-effort: telemetry augments uptime/price but must never break the submenu.
    // The server now never 500s (returns [] on no telemetry), so this is silent.
    try {
      const response = await serverSDK().client.experimental.openrouterTelemetry.get(
        { model, timeRange: "1w" },
        { throwOnError: true },
      )
      const telemetry = response.data ?? []
      if (telemetry.length === 0) return endpoints
      const telemetryByName = new Map<string, (typeof telemetry)[number]>()
      const telemetryBySlug = new Map<string, (typeof telemetry)[number] | null>()
      for (const item of telemetry) {
        // `find()` previously selected the first exact display-name match.
        if (!telemetryByName.has(item.providerName)) telemetryByName.set(item.providerName, item)
        if (!telemetryBySlug.has(item.providerSlug)) telemetryBySlug.set(item.providerSlug, item)
        else telemetryBySlug.set(item.providerSlug, null)
      }
      const enriched = endpoints.map((entry) => {
        // providerSlug is not globally unique across endpoint variants (for
        // example a provider can expose standard + fast rows under one slug).
        // Prefer the exact display identity; only accept a slug fallback when
        // it resolves to exactly one telemetry row, otherwise leave it unknown.
        const exact = telemetryByName.get(entry.providerName)
        const slug = exact ? undefined : telemetryBySlug.get(entry.provider)
        const value = exact ?? (slug === null ? undefined : slug)
        const cacheHitPercent =
          value && Number.isFinite(Number(value.cacheHitPercent)) ? Number(value.cacheHitPercent) : undefined
        const throughputTps =
          value && Number.isFinite(Number(value.throughputTps)) ? Number(value.throughputTps) : undefined
        return value && cacheHitPercent !== undefined
          ? {
              ...entry,
              telemetry: {
                cacheHitPercent,
                ...(throughputTps === undefined ? {} : { throughputTps }),
              },
            }
          : entry
      })
      // Final tri-sort after 1w telemetry: highest tok/s + cheapest headline
      // $/M + highest cache-hit rate, fused by equal-weight percentile rank.
      return rankOpenRouterEndpoints(enriched).map((entry) => entry.endpoint)
    } catch (error) {
      // Silent best-effort — log for diagnostics, do not toast (would spam for ~ models).
      console.warn("[openrouter-telemetry] best-effort fetch failed", { model, error: String(error) })
      return endpoints
    }
  }
  const ensureOpenRouter = (modelID: string) => {
    const existing = openRouterStore[modelID]
    if (existing?.loading || existing?.endpoints !== undefined) return
    const cached = peekOpenRouterEndpoints(modelID)
    // Stale endpoint topology is still much more useful than a spinner. The
    // normal fetch below refreshes it, but submenu paint never waits on the
    // network once this model has been observed or background-warmed.
    setOpenRouterStore(modelID, {
      loading: cached === undefined,
      endpoints: cached,
    })
    void getOpenRouterEndpoints(modelID, fetchOpenRouterEndpoints).then((endpoints) => {
      // Endpoint topology is the critical-path answer. Publish it immediately;
      // the independent 1w telemetry request is enrichment and must never hold
      // the provider submenu behind another network round-trip.
      if (!disposed) setOpenRouterStore(modelID, { loading: false, endpoints })
      // Prune a stale pinned upstream provider that would brick the model.
      // OpenRouter returns 404 "No allowed providers are available" when
      // `provider.only` contains a provider that no longer serves the model
      // (e.g. tencent for xiaomi/mimo-v2.5-20260422). The pin is persisted per
      // model, so we clear it automatically when we discover it's invalid.
      if (endpoints && local?.model) {
        const key = { providerID: "openrouter", modelID }
        const pinned = local.model.subProvider.get(key)
        if (pinned && !endpoints.some((entry) => entry.provider === pinned)) {
          local.model.subProvider.set(key, undefined)
        }
      }

      // Empty is an authoritative topology result (aliases/removed models can
      // legitimately have no pin-able upstream). Do not spend a second request
      // on telemetry when there is nothing to enrich.
      if (!endpoints || endpoints.length === 0) return
      void addOpenRouterTelemetry(modelID, endpoints).then((enriched) => {
        if (!disposed) setOpenRouterStore(modelID, { loading: false, endpoints: enriched })
      })
    })
  }

  // Hover is intentionally treated as an intent, not an immediate state change.
  // Scanning across rows should stay entirely CSS-only; only a row that remains
  // hovered long enough gets a tooltip/submenu and the associated reactive work.
  const TOOLTIP_INTENT_DELAY = 64
  // Kobalte focuses a menu item and writes the menu selection manager on every
  // mouse `pointermove`, so scanning a catalog paid real DOM focus per pointer
  // event. An ordinary row cancels that move and marks itself with this value;
  // the admitted hover intent then pays that focus once, on the row the pointer
  // actually settled on. Only ordinary rows carry the marker, so SubTrigger
  // rows keep owning their own 100ms submenu-intent path untouched.
  const DEFERRED_POINTER_FOCUS = "deferred"
  let hoverRaf = 0
  let hoverTimer: ReturnType<typeof setTimeout> | undefined
  let pendingActive: string | null = null
  const flushPendingActive = () => {
    hoverRaf = 0
    const next = pendingActive
    pendingActive = null
    if (next === null) return
    if (store.active !== next) setStore("active", next)
    setStore("tooltip", next)
    const element = rowRefs.get(next)
    if (element?.dataset.pointerFocus !== DEFERRED_POINTER_FOCUS) return
    if (document.activeElement === element) return
    element.focus({ preventScroll: true })
  }
  const cancelHoverIntent = () => {
    pendingActive = null
    if (hoverRaf) {
      cancelAnimationFrame(hoverRaf)
      hoverRaf = 0
    }
    if (hoverTimer !== undefined) {
      clearTimeout(hoverTimer)
      hoverTimer = undefined
    }
  }
  const setSubmenu = (navKey: string, open: boolean, modelID: string, prefetchOpenRouter = true) => {
    if (!open) {
      if (store.submenu === navKey) setStore("submenu", "")
      return
    }
    setStore("submenu", navKey)
    if (prefetchOpenRouter) ensureOpenRouter(modelID)
  }
  const activate = (navKey: string) => {
    if (store.submenu && store.submenu !== navKey) setStore("submenu", "")
    if (store.tooltip === navKey) {
      cancelHoverIntent()
      return
    }
    pendingActive = navKey
    if (hoverTimer !== undefined) clearTimeout(hoverTimer)
    hoverTimer = setTimeout(() => {
      hoverTimer = undefined
      if (hoverRaf) cancelAnimationFrame(hoverRaf)
      hoverRaf = requestAnimationFrame(flushPendingActive)
    }, TOOLTIP_INTENT_DELAY)
  }
  const deactivate = (navKey: string) => {
    if (pendingActive === navKey) cancelHoverIntent()
    if (store.tooltip === navKey) setStore("tooltip", "")
  }
  onCleanup(() => {
    disposed = true
    cancelHoverIntent()
    if (focusTimer !== undefined) clearTimeout(focusTimer)
    if (focusFrame) cancelAnimationFrame(focusFrame)
  })

  // The controller owns catalog ranking. OpenRouter telemetry arrives one
  // prefetched model at a time; using that live cache here reordered the list
  // after every response and moved virtual rows underneath the pointer.
  const models = createMemo(() => props.models(store.search))
  // Authoritative Go catalog rows for the rows currently in view, including the
  // decoded peak/off-peak pair the tooltip renders. Lookup is O(1) by model key;
  // the map is rebuilt only when the catalog table or visible list changes.
  const officialPricing = createMemo(() => officialPricingByKey(pricingTable(), models()))
  const officialPricingForItem = (item: ModelItem) => officialPricing()?.get(modelKey(item))
  // The provider rail is derived from the full (search-filtered) model list so
  // it never collapses when one provider is selected — filtering happens below.
  const railProviders = createMemo(() => {
    const seen = new Map<string, string>()
    for (const item of models()) {
      if (!seen.has(item.provider.id)) seen.set(item.provider.id, item.provider.name)
    }
    const base = Array.from(seen, ([id, name]) => ({ id, name }))
    return applyRailOrder(base)
  })
  const railModels = createMemo(() => {
    if (store.rail === "" || store.rail === favoritesRailKey || store.rail === recentRailKey) return models()
    return models().filter((item) => item.provider.id === store.rail)
  })
  // WorkBuddy publishes credits per REQUEST rather than token pricing. Reuse
  // the already-fetched quota projection and its effective rateFor() resolver;
  // the generic monetary ranker cannot infer a WorkBuddy free promotion from
  // the model's (always-zero) token-price fields.
  const workbuddySortRates = createMemo(() => {
    if (!store.open || props.lightweight) return undefined
    // Provider-specific and section-only rails cannot display WorkBuddy
    // groups. Do not scan the catalog or subscribe to changing WorkBuddy quota
    // rates while the user is browsing an unrelated provider's models.
    if (store.rail && store.rail !== "workbuddy") return undefined
    const items = railModels()
    const rates = new Map<string, WorkBuddySortRate>()
    const fingerprint: string[] = []
    for (const item of items) {
      if (item.provider.id !== "workbuddy") continue
      const resolved = workbuddy.rateFor(item.id)
      if (resolved) rates.set(item.id, { free: resolved.free, rate: resolved.rate })
      fingerprint.push(`${item.id}\u0000${resolved?.free ? 1 : 0}\u0000${resolved?.rate ?? "?"}`)
    }
    if (fingerprint.length === 0) return undefined
    return { key: fingerprint.join("\u001f"), rates }
  }, undefined, { equals: (a, b) => a?.key === b?.key })
  const groups = createMemo(() => {
    const result = props.groups(railModels())
    const rates = workbuddySortRates()?.rates
    if (!rates) return result
    return result.map((group) =>
      group.category === "workbuddy"
        ? { ...group, items: sortWorkBuddyCreditModels(group.items, rates) }
        : group,
    )
  })
  const sections = createMemo(() => props.sections(models()))
  const favorites = createMemo(() => sections().favorites)
  const recents = createMemo(() => sections().recents)
  const recentModelKeys = createMemo(() => new Set(recents().map(modelKey)))
  const showFavorites = () => favorites().length > 0 && (store.rail === "" || store.rail === favoritesRailKey)
  const showRecents = () => recents().length > 0 && (store.rail === "" || store.rail === recentRailKey)
  const showProviderGroups = () => store.rail !== favoritesRailKey && store.rail !== recentRailKey
  // Favorites/Recent are a partition of the filtered list, so a row they render
  // must not render a second time under its provider group. Only rows in a
  // section that is actually displayed suppress a provider row - with a
  // provider rail active the sections are hidden, so nothing is suppressed.
  // Declared after showFavorites/showRecents: createMemo evaluates eagerly, so
  // referencing them earlier would hit their temporal dead zone and throw.
  const providerGroups = createMemo(() => {
    const consumed = new Set<string>()
    if (showFavorites()) for (const item of favorites()) consumed.add(modelKey(item))
    if (showRecents()) for (const item of recents()) consumed.add(modelKey(item))
    return excludeModelSectionRows(groups(), consumed, modelKey)
  })
  const hasContent = () => {
    if (store.rail === favoritesRailKey) return favorites().length > 0
    if (store.rail === recentRailKey) return recents().length > 0
    return railModels().length > 0
  }
  const favoriteKey = (item: ModelItem) => `fav:${modelKey(item)}`
  const recentKey = (item: ModelItem) => `recent:${modelKey(item)}`

  // O(1) lookups for hover: avoid linear `models().find` per hover and
  // `querySelector` DOM scans (forced layout). Refs are populated as rows mount.
  const rowRefs = new Map<string, HTMLElement>()
  const rowRefCallbacks = new Map<string, (element: HTMLElement | undefined) => void>()
  const setRowRef = (key: string) => {
    const existing = rowRefCallbacks.get(key)
    if (existing) return existing
    // A long-lived composer may browse many catalog revisions. Retain
    // callbacks for mounted rows, not indefinitely for long-gone models.
    if (rowRefCallbacks.size >= 512) {
      for (const cachedKey of rowRefCallbacks.keys()) {
        if (!rowRefs.has(cachedKey)) rowRefCallbacks.delete(cachedKey)
      }
    }
    let current: HTMLElement | undefined
    const callback = (next: HTMLElement | undefined) => {
      if (next) {
        current = next
        rowRefs.set(key, next)
        return
      }
      if (current && rowRefs.get(key) === current) rowRefs.delete(key)
      current = undefined
    }
    rowRefCallbacks.set(key, callback)
    return callback
  }
  onCleanup(() => {
    rowRefs.clear()
    rowRefCallbacks.clear()
  })
  const modelByKey = createMemo(() => {
    const map = new Map<string, ModelItem>()
    for (const item of models()) {
      map.set(modelKey(item), item)
    }
    return map
  })
  /**
   * Requests per $1 this model would buy for the workload the user actually
   * sends, derived from the server-owned general usage projection.
   *
   * This is a $/request yield, NOT a remaining-request count: there is no quota
   * or resource denominator here, so it must never be rendered as
   * "~N requests left". The row only shows it when Capacity has no direct
   * estimate, and the tooltip carries the full detail.
   */
  const generalYieldPerDollar = (
    item: ModelItem,
    general: GeneralUsageView | undefined,
    cost = officialPricingForItem(item)?.expected ?? item.cost,
  ) => {
    if (!general || !cost || isFreeModel({ id: item.id, name: item.name, provider: item.provider, cost }) || isUnlimitedModel(item))
      return undefined
    const priced = evaluateGeneralUsageYield({
      model: { id: item.id, name: item.name, provider: { id: item.provider.id } },
      cost,
      general: general.workload,
      source: general.source,
      contextLimit: item.limit.context,
      thresholdPricing: thresholdPricingFor(item),
    })
    if (!priced.priced || !priced.equivalentRequestsPerDollar) return undefined
    return priced.equivalentRequestsPerDollar
  }
  const generalContextLoad = (item: ModelItem, general: GeneralUsageView | undefined) => {
    const limit = item.limit.context
    if (!general || !(Number.isFinite(limit) && limit > 0)) return undefined
    return general.workload.contextTokens / limit
  }
  const usageFor = (item: ModelItem): ModelUsage | undefined => {
    const general = forkUsage.commonGeneralUsage()
    const contextLoad = generalContextLoad(item, general)
    // OpenRouter's free-model allowance is a distinct provider-side quota pool,
    // not the paid model's monetary Capacity resource. Preserve that raw
    // telemetry for :free rows; every request-count projection below comes from
    // the shared server Capacity owner.
    if (isOpenRouterFreeModel(item)) {
      const report = freeUsage.data()
      if (!report)
        return general
          ? { general, ...(contextLoad !== undefined ? { generalContextLoad: contextLoad } : {}) }
          : undefined
      return {
        percent: report.free.usedPercent,
        ...(general ? { general } : {}),
        ...(contextLoad !== undefined ? { generalContextLoad: contextLoad } : {}),
        remainingPercent: report.free.remainingPercent,
        tone: openRouterFreeUsageTone(report.free.status),
      }
    }

    const split = splitModelIDForProvider(item.id, item.provider.id)
    const estimate = forkUsage.capacityFor(item.provider.id, item.id, split.accountID)
    // No direct capacity at all: the generalized yield is the only economic
    // signal this row has, so compute it here (once, inside the idle-gated
    // `usageMap` memo that already owns per-row work).
    if (!estimate) {
      const perDollar = generalYieldPerDollar(item, general)
      return general
        ? {
            general,
            ...(perDollar ? { generalYieldPerDollar: perDollar } : {}),
            ...(contextLoad !== undefined ? { generalContextLoad: contextLoad } : {}),
          }
        : undefined
    }

    const remainingPercent = estimate.remainingPercent
    const estimatedRequests = estimate.estimatedRequests
    return {
      ...(remainingPercent !== undefined ? { percent: 100 - remainingPercent } : {}),
      ...(general ? { general } : {}),
      ...(contextLoad !== undefined ? { generalContextLoad: contextLoad } : {}),
      ...(estimatedRequests !== undefined ? { estimatedRequests } : {}),
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      personalized: estimate.personalized,
      ...(estimate.predictiveRange ? { predictiveRange: estimate.predictiveRange } : {}),
      ...(estimate.capacityWindows ? { capacityWindows: estimate.capacityWindows } : {}),
      capacityStatus: estimate.status,
      ...(estimate.reason ? { capacityReason: estimate.reason } : {}),
      ...(estimate.economicsBasis ? { economicsBasis: estimate.economicsBasis } : {}),
      tone:
        remainingPercent !== undefined
          ? (toneForRemaining(remainingPercent) as UsageTone)
          : estimatedRequests !== undefined
            ? (stretchTone(estimatedRequests) as UsageTone)
            : undefined,
    }
  }
  // Shared tooltip: single floating card driven by active row, instead of N
  // Kobalte Tooltip instances each with MutationObserver + floating-ui overhead
  // and openDelay=0 mount on every hover. This cuts ~50 Tooltip managers to 1.
  const [tooltipPos, setTooltipPos] = createSignal<{ x: number; y: number } | null>(null)
  let tooltipPositionFrame = 0
  let tooltipEl: HTMLDivElement | undefined
  let tooltipSuppressedFor: string | undefined
  onCleanup(() => {
    if (tooltipPositionFrame) cancelAnimationFrame(tooltipPositionFrame)
  })
  const setTooltipPosition = (position: { x: number; y: number } | null) => {
    const current = tooltipPos()
    if (!position) {
      if (current) setTooltipPos(null)
      return
    }
    if (current?.x === position.x && current.y === position.y) return
    setTooltipPos(position)
  }
  const tooltipModel = createMemo<ModelItem | undefined>(() => {
    const active = store.tooltip
    if (!active || active === manageKey) return undefined
    const plain = active.startsWith("fav:") ? active.slice(4) : active.startsWith("recent:") ? active.slice(7) : active
    const candidate = modelByKey().get(plain)
    const group = candidate && candidate.provider.id !== "openrouter" ? accountGroupFor(candidate) : undefined
    if (
      !candidate ||
      candidate.provider.id === "openrouter" ||
      (group && showAccountSubmenu(candidate.provider.id, group.variants.length, props.supportsRouteIntent))
    )
      return undefined
    if (
      store.rail !== "" &&
      store.rail !== favoritesRailKey &&
      store.rail !== recentRailKey &&
      candidate.provider.id !== store.rail
    )
      return undefined
    if (store.rail === favoritesRailKey && !props.isFavorite(candidate)) return undefined
    if (store.rail === recentRailKey && !recentModelKeys().has(modelKey(candidate))) return undefined
    if (!store.open) return undefined
    return candidate
  })
  const tooltipUsage = createMemo(() => {
    const item = tooltipModel()
    if (!item) return undefined
    return usageMap().get(modelKey(item)) ?? (usageReady() && store.open ? usageFor(item) : undefined)
  })
  const tooltipHitRate = createMemo(() => {
    const item = tooltipModel()
    if (!item) return undefined
    return hitRateForItem(item)
  })
  /**
   * The pooled card's price, with its provenance attached.
   *
   * `resolveEffectiveCost` returns a substituted sibling-provider rate whenever
   * the hovered provider published none, and the card needs that rate to explain
   * the row — so the cost travels, and `inferred` travels with it. Resolving once
   * here is what keeps the two in sync: they used to be two independent
   * lookups, and when only the cost was threaded across, the card printed an
   * inference as if this provider had published it. Provenance is per-hover
   * display state, so it stays beside the price instead of being written onto
   * the shared model object.
   */
  const tooltipPricing = createMemo(() => {
    const item = tooltipModel()
    if (!item) return undefined
    const official = officialPricingForItem(item)
    if (official) {
      return {
        model: { ...item, cost: official.expected } as never,
        inferred: false,
        timePricing: official.time,
      }
    }
    const effective = resolveEffectiveCost(item, mergedPricingFallbackForDisplay())
    return {
      model: effective.borrowed ? ({ ...item, cost: effective.cost } as never) : item,
      inferred: effective.borrowed,
      timePricing: undefined as TimeRegimePricing | undefined,
    }
  })
  const updateTooltipPosition = () => {
    const active = store.tooltip
    if (tooltipSuppressedFor === active) {
      setTooltipPosition(null)
      return
    }
    const item = tooltipModel()
    if (!item) {
      setTooltipPosition(null)
      return
    }
    const element = rowRefs.get(active)
    const viewport = scrollRoot()
    if (!viewport) {
      setTooltipPosition(null)
      return
    }
    if (!element || !element.isConnected || !contentRef?.contains(element)) {
      tooltipSuppressedFor = active
      setTooltipPosition(null)
      return
    }
    const rect = element.getBoundingClientRect()
    const viewportRect = viewport.getBoundingClientRect()
    if (rect.bottom <= viewportRect.top || rect.top >= viewportRect.bottom || rect.height === 0) {
      tooltipSuppressedFor = active
      setTooltipPosition(null)
      return
    }
    const MARGIN = 15
    // Measure the card if it exists; fall back to the inspector's own width
    // (model-inspector.css) plus its 1px border, and a typical height.
    let measuredWidth = 302
    let measuredHeight = 360
    if (tooltipEl) {
      const tooltipRect = tooltipEl.getBoundingClientRect()
      measuredWidth = Math.round(tooltipRect.width) || 302
      measuredHeight = Math.round(tooltipRect.height) || 360
    }
    const width = measuredWidth
    const height = measuredHeight
    let x = rect.right + 6
    let y = rect.top
    // Clamp horizontally: flip to left if it would overflow right, then enforce margin
    if (x + width > window.innerWidth - MARGIN) x = rect.left - width - 6
    if (x < MARGIN) x = MARGIN
    // Clamp vertically: push up if it would overflow bottom, then enforce margin
    if (y + height > window.innerHeight - MARGIN) y = Math.max(MARGIN, window.innerHeight - height - MARGIN)
    if (y < MARGIN) y = MARGIN
    setTooltipPosition({ x, y })
  }
  createEffect(() => {
    void tooltipModel()
    void store.open
    void scrollRoot()
    if (tooltipSuppressedFor !== store.tooltip) tooltipSuppressedFor = undefined
    if (!store.open) {
      setTooltipPos(null)
      return
    }
    if (tooltipPositionFrame) cancelAnimationFrame(tooltipPositionFrame)
    tooltipPositionFrame = requestAnimationFrame(() => {
      tooltipPositionFrame = 0
      updateTooltipPosition()
    })
  })
  createEffect(() => {
    if (!store.open || !tooltipModel()) return
    const viewport = scrollRoot()
    if (!viewport) return
    const onScroll = () => {
      if (tooltipSuppressedFor === store.tooltip) return
      if (tooltipPositionFrame) return
      tooltipPositionFrame = requestAnimationFrame(() => {
        tooltipPositionFrame = 0
        updateTooltipPosition()
      })
    }
    viewport.addEventListener("scroll", onScroll)
    window.addEventListener("resize", onScroll)
    onCleanup(() => {
      viewport.removeEventListener("scroll", onScroll)
      window.removeEventListener("resize", onScroll)
    })
  })

  const renderRows = createMemo<SelectorRenderRow[]>(() => {
    const result: SelectorRenderRow[] = []
    if (showRecents()) {
      result.push({ kind: "header", key: "header:recent", title: language.t("dialog.model.recent") })
      for (const item of recents()) {
        const key = recentKey(item)
        result.push({ kind: "item", key, navKey: key, item })
      }
      result.push({ kind: "separator", key: "separator:recent" })
    }
    if (showFavorites()) {
      result.push({ kind: "header", key: "header:favorites", title: language.t("dialog.model.favorites") })
      for (const item of favorites()) {
        const key = favoriteKey(item)
        result.push({ kind: "item", key, navKey: key, item })
      }
      result.push({ kind: "separator", key: "separator:favorites" })
    }
    if (showProviderGroups()) {
      for (const group of providerGroups()) {
        result.push({
          kind: "header",
          key: `header:${group.category}`,
          provider: group.category,
          title: group.items[0].provider.name,
        })
        for (const item of group.items) {
          const key = modelKey(item)
          result.push({ kind: "item", key, navKey: key, item })
        }
      }
    }
    return result
  })
  // One pass serves virtual focus, keyboard navigation, and selection.
  // Avoid allocating intermediate flatMap arrays for every model.
  const navigation = createMemo(() => indexSelectorRows(renderRows(), manageKey))
  const renderRowIndex = () => navigation().renderIndex
  const [scrollRoot, setScrollRoot] = createSignal<HTMLDivElement>()
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return renderRows().length
    },
    getScrollElement: () => scrollRoot() ?? null,
    initialRect: { width: 380, height: 320 },
    get estimateSize() {
      const snapshot = renderRows()
      return (index: number) =>
        snapshot[index]?.kind === "header" ? 24 : snapshot[index]?.kind === "separator" ? 5 : 25
    },
    overscan: 8,
    get getItemKey() {
      const snapshot = renderRows()
      return (index: number) => snapshot[index]?.key ?? index
    },
    get rangeExtractor() {
      return (range: Parameters<typeof defaultRangeExtractor>[0]) => {
        const indexes = defaultRangeExtractor(range)
        const active = store.active
        const activeIndex = renderRowIndex().get(active) ?? -1
        if (activeIndex < 0 || indexes.includes(activeIndex)) return indexes
        return [...indexes, activeIndex].sort((a, b) => a - b)
      }
    },
  })
  // Solid's <For> keys by object identity. Preserve snapshots for unchanged
  // rows so an active-row hover does not remount the visible virtual window;
  // replace only rows whose identity or measured position actually changed.
  const virtualRows = createMemo<
    { virtualRow: ReturnType<typeof virtualizer.getVirtualItems>[number]; row: SelectorRenderRow | undefined }[]
  >((previous = []) => {
    return reconcileVirtualModelRows(renderRows(), virtualizer.getVirtualItems(), previous)
  })
  let scrollIntentQueued = false
  createEffect(() => {
    if (!store.open || !store.active) return
    const active = store.active
    const index = renderRowIndex().get(active) ?? -1
    if (index < 0 || !scrollRoot()) return
    const range = virtualizer.range
    if (range && index >= range.startIndex && index <= range.endIndex) return
    if (scrollIntentQueued) return
    scrollIntentQueued = true
    queueMicrotask(() => {
      scrollIntentQueued = false
      // Keyboard auto-repeat can change focus multiple times in one task.
      // Scroll once to the latest selection, never to stale intermediate rows
      // or a dialog already closed/disposed before this microtask executed.
      if (!store.open || disposed || !scrollRoot()) return
      const next = renderRowIndex().get(store.active) ?? -1
      if (next < 0) return
      const visible = virtualizer.range
      if (visible && next >= visible.startIndex && next <= visible.endIndex) return
      virtualizer.scrollToIndex(next, { align: "auto" })
    })
  })
  // Usage bars are presentation metadata, not navigation data. Calculate them
  // only for mounted virtual rows; the full catalog must never be scanned just
  // because the selector opened.
  const [usageReady, setUsageReady] = createSignal(false)
  createEffect(() => {
    if (!store.open) {
      setUsageReady(false)
      return
    }

    // Optional usage bars must never compete with menu admission/first paint.
    // Arm enrichment only after two frames of the *current* open and cancel it
    // if the selector closes again. The former onMount/close idle callbacks
    // could make usageReady=true while closed, pulling enrichment back into the
    // next first paint and accumulating uncancelled callbacks over many cycles.
    setUsageReady(false)
    let frame1 = 0
    let frame2 = 0
    let idleHandle: number | undefined
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    frame1 = requestAnimationFrame(() => {
      frame1 = 0
      frame2 = requestAnimationFrame(() => {
        frame2 = 0
        if (typeof requestIdleCallback === "function") {
          idleHandle = requestIdleCallback(() => setUsageReady(true), { timeout: 200 })
        } else {
          timeoutHandle = setTimeout(() => setUsageReady(true), 0)
        }
      })
    })
    onCleanup(() => {
      if (frame1) cancelAnimationFrame(frame1)
      if (frame2) cancelAnimationFrame(frame2)
      if (idleHandle !== undefined && typeof cancelIdleCallback === "function") cancelIdleCallback(idleHandle)
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
    })
  })
  const visibleUsageItems = createMemo(() => {
    const result: ModelItem[] = []
    const snapshot = renderRows()
    const range = virtualizer.range
    for (const virtualRow of virtualizer.getVirtualItems()) {
      if (range && (virtualRow.index < range.startIndex || virtualRow.index > range.endIndex)) continue
      const row = snapshot[virtualRow.index]
      if (row?.kind === "item") result.push(row.item)
    }
    return result
  })
  const usageMap = createMemo(() => {
    const map = new Map<string, ReturnType<typeof usageFor>>()
    if (!usageReady() || !store.open) return map
    for (const item of visibleUsageItems()) map.set(modelKey(item), usageFor(item))
    return map
  })
  const navKeys = () => navigation().keys
  createEffect(
    on(
      () => store.rail,
      () => {
        cancelHoverIntent()
        setStore({ active: navKeys()[0] ?? manageKey, tooltip: "", submenu: "" })
        setTooltipPos(null)
        if (scrollRoot()) {
          virtualizer.measure()
          virtualizer.scrollToOffset(0)
        }
      },
      { defer: true },
    ),
  )
  createEffect(() => {
    if (!store.open) return
    const nav = navigation()
    if (nav.indexByKey.has(store.active)) return
    setStore({ active: nav.keys[0] ?? manageKey, tooltip: "", submenu: "" })
  })
  const initialActive = () => {
    const selected = props.current()
    const nav = navigation()
    if (selected && nav.indexByKey.has(selected)) return selected
    return nav.keys[0] ?? ""
  }
  const setOpen = (open: boolean) => {
    if (open === store.open) return
    if (open) {
      cancelHoverIntent()
      dismiss.allowTriggerRestore()
      // One flush for BOTH gates. `store.open` (view) and the controller's
      // `isOpen` signal (L993, flipped via onExternalOpenChange) are separate
      // reactive layers; unbatched, opening invalidates ~19 gated memos across
      // both and re-renders between them. batch() collapses that to one pass.
      batch(() => {
        setStore({ open: true, active: initialActive(), tooltip: "", submenu: "" })
        props.onExternalOpenChange?.(true)
      })
      focusTimer = setTimeout(() => {
        focusTimer = undefined
        focusFrame = requestAnimationFrame(() => {
          focusFrame = 0
          if (store.open && searchRef?.isConnected) searchRef.focus()
        })
      })
      return
    }
    cancelHoverIntent()
    if (focusTimer !== undefined) clearTimeout(focusTimer)
    focusTimer = undefined
    if (focusFrame) cancelAnimationFrame(focusFrame)
    focusFrame = 0
    // Keep the query for the next open; the explicit clear control remains the
    // user's way to reset it. This makes repeated model switching much faster.
    // Mirrors the open branch: both gates flip in one flush.
    batch(() => {
      setStore({ open: false, active: "", tooltip: "", submenu: "" })
      props.onExternalOpenChange?.(false)
    })
  }
  let closeAction: (() => void) | undefined
  let closeGeneration = 0
  onCleanup(() => {
    closeGeneration++
    closeAction = undefined
  })
  const closeWith = (action: () => void) => {
    if (!store.open) return
    const generation = ++closeGeneration
    closeAction = action
    setOpen(false)
    const valid = () => generation === closeGeneration && !store.open
    dismiss.afterClose(() => {
      const callback = closeAction
      closeAction = undefined
      callback?.()
    }, valid)
  }
  const onOpenChange = (open: boolean) => {
    if (open) {
      closeGeneration++
      closeAction = undefined
      setOpen(true)
      return
    }
    if (!store.open) return
    closeWith(props.onClose)
  }
  const selectModel = (item: ModelItem) => {
    dismiss.preventTriggerRestore()
    if (props.commitSelectionBeforeClose) {
      props.select(item)
      closeWith(props.onClose)
      return
    }
    closeWith(() => props.select(item))
  }
  const manage = () => {
    dismiss.preventTriggerRestore()
    closeWith(() => {
      props.onClose()
      props.onManage()
    })
  }
  const compare = () => {
    dismiss.preventTriggerRestore()
    closeWith(() => {
      props.onClose()
      props.onCompare()
    })
  }
  const selectActive = () => {
    const row = navigation().byKey.get(store.active)
    if (!row) return
    if (row.item) {
      selectModel(row.item)
      return
    }
    manage()
  }
  const moveActive = (delta: number) => {
    cancelHoverIntent()
    setStore({ tooltip: "", submenu: "" })
    const options = navKeys()
    if (options.length === 0) return
    const index = navigation().indexByKey.get(store.active) ?? -1
    const next =
      index === -1
        ? options[delta > 0 ? 0 : options.length - 1]
        : options[(index + delta + options.length) % options.length]
    setStore("active", next)
    queueMicrotask(() => {
      const index = renderRowIndex().get(next) ?? -1
      const range = virtualizer.range
      if (index >= 0 && (!range || index < range.startIndex || index > range.endIndex)) {
        virtualizer.scrollToIndex(index, { align: "auto" })
      }
    })
  }
  let searchDebounceTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    if (searchDebounceTimer !== undefined) clearTimeout(searchDebounceTimer)
  })
  const setSearch = (value: string) => {
    cancelHoverIntent()
    setStore({ tooltip: "", submenu: "" })
    persistedModelSearch = value
    if (searchDebounceTimer !== undefined) clearTimeout(searchDebounceTimer)
    if (value === "") {
      setStore("search", value)
      return
    }
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = undefined
      setStore("search", value)
    }, 100)
  }

  // Wait for the search memo to settle before choosing the first result. Reading
  // models() immediately after setStore("search", ...) observes the old list
  // during Solid's event batch and leaves the UI stale until the next reopen.
  createEffect(
    on(
      () => store.search,
      () => {
        const firstKey = navKeys()[0] ?? manageKey
        if (store.active !== firstKey) setStore("active", firstKey)
        if (scrollRoot()) {
          virtualizer.scrollToOffset(0)
        }
      },
      { defer: true },
    ),
  )

  createEffect(() => {
    if (!store.open) return
    createEventListener(
      document,
      "keydown",
      (event: KeyboardEvent) => {
        if (store.submenu && event.target instanceof Element && event.target.closest("[data-model-selector-submenu]")) {
          return
        }
        handleDocumentSearchKeydown(searchRef, event, store.search, setSearch)
      },
      true,
    )
  })

  // Hosted Zen/Go accounts are first-class route intents, not per-account
  // catalog entries. Pin the account with the base model id so current(),
  // the composer snapshot and the runtime resolver agree. Older providers
  // such as WorkBuddy retain their catalog-variant selection mechanism.
  // View-level (defined once, not once per row): `renderRow` runs for every
  // mounted virtual row, so a per-row `async` closure here would allocate the
  // whole resolve chain per row per render. Rows pass a tiny wrapper instead.
  const selectAccountFor = async (item: ModelItem, group: ModelGroup<ModelItem> | undefined, accountID: string) => {
    try {
      // The hosted route owner accepts an explicit hard account pin even when
      // the canonical catalog deliberately contains only account-neutral
       // models. Never refresh a catalog or silently discard an account pin here.
      if (isHostedAccountProvider(item.provider.id)) {
        if (!props.supportsRouteIntent) throw new Error("This picker does not support account-specific routing")
        // A quota/credential refresh may remove a row between submenu mount
        // and its click. Re-check the most recent roster before committing an
        // explicit hard pin; retain the previous model on a stale click.
        if (!hostedAccountStillVisible(accountID, accountGroupFor(item)?.variants ?? [])) {
          showToast({
            title: language.t("dialog.model.account.pinUnavailable"),
            description: language.t("dialog.model.account.pinUnavailableDescription"),
            variant: "error",
          })
          return
        }
        // Account pinning expresses user intent, not route admissibility.
        // Cooling, exhausted, or model-incompatible accounts remain pinnable;
        // generation-time resolution reports any actual execution failure.
        // Never silently substitute a different account for an explicit pin.
        if (!props.selectPinnedAccount(item, accountID)) throw new Error("Invalid hosted account selection")
        return
      }
      // 1. Real catalog variant — always routable.
      if (group?.variants.some((variant) => variant.accountID === accountID)) {
        props.selectVariant(item, accountID)
        return
      }
      // Strip any existing account suffix first so re-pinning from a
      // variant row (e.g. search results) can't stack `@a@b`. Context
      // suffixes (`@300k`) survive — same account, other window.
      const base = splitModelIDForProvider(item.id, item.provider.id).baseModelID
      const candidate = `${base}@${accountID}`
      const catalogHas = () => {
        try {
          const catalog = (local?.model.list() ?? []) as ModelItem[]
          return catalog.some((entry) => entry.provider.id === item.provider.id && entry.id === candidate)
        } catch {
          return false
        }
      }
      // 2. Hidden-but-real: the id exists in the full (unfiltered) catalog.
      if (catalogHas()) {
        props.select({ ...item, id: candidate } as ModelItem)
        return
      }
      // 2b. Stale catalog: the provider's models hook emits per-account
      // ids at load time, but accounts enrolled afterwards (vault edit)
      // only appear in live quota — never in the cached catalog. Refresh
      // the `providers` queries once and re-check; the memos rebuild
      // reactively, so a hit here also fixes the next open. If the proxy
      // itself is down this changes nothing and we fall through.
      // `useServerSync` returns an accessor (mirrors `useServerSDK`), so it
      // must be invoked before reaching `refreshProviders`.
      try {
        await serverSync?.()?.refreshProviders()
        if (catalogHas()) {
          props.select({ ...item, id: candidate } as ModelItem)
          return
        }
      } catch {
        // Fall through to the provider mechanism below.
      }
      // 3. Account not routable through this provider's catalog. Keep the
       // previous selection; silently replacing a hard pin with a strategy is destructive.
      showToast({
        title: language.t("dialog.model.account.pinUnavailable"),
        description: language.t("dialog.model.account.pinUnavailableDescription"),
        variant: "error",
      })
    } catch (error) {
      showToast({
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : undefined,
        variant: "error",
      })
    }
  }
  // One account projection path for every multi-account provider. Provider
  // semantics stay server-side; the submenu only renders the normalized view.
  const usageForCapacityAccount = (item: ModelItem) => (accountID: string): AccountOptionUsage | undefined => {
    const estimate = forkUsage.capacityFor(item.provider.id, item.id, accountID)
    if (!estimate) return undefined
    return {
      ...(estimate.estimatedRequests !== undefined ? { estimatedRequests: estimate.estimatedRequests } : {}),
      ...(estimate.remainingPercent !== undefined ? { remainingPercent: estimate.remainingPercent } : {}),
      ...(estimate.predictiveRange ? { predictiveRange: estimate.predictiveRange } : {}),
      status: estimate.status,
      ...(estimate.reason ? { reason: estimate.reason } : {}),
      account: estimate.accountLabel ?? accountLabels()?.get(accountID) ?? accountID,
      creditsExhausted:
        estimate.estimatedRequests === 0 ||
        (estimate.remainingPercent !== undefined && estimate.remainingPercent <= 0),
    }
  }
  const usageForAccountCache = new WeakMap<ModelItem, (accountID: string) => AccountOptionUsage | undefined>()
  const usageForAccountFor = (item: ModelItem) => {
    const cached = usageForAccountCache.get(item)
    if (cached) return cached
    const fn = usageForCapacityAccount(item)
    usageForAccountCache.set(item, fn)
    return fn
  }

  const renderRow = (item: ModelItem, navKey: string) => {
    const itemKey = modelKey(item)
    const group = props.groupOf(item)
    const rowRef = setRowRef(navKey)
    // Ref callbacks do not necessarily receive undefined on virtual unmount.
    // Dispose explicitly to release detached DOM nodes retained in rowRefs.
    onCleanup(() => rowRef(undefined))
    // Recent/search sections can render a *qualified variant* as the row
    // while controller.current() intentionally resolves to its canonical
    // group key. Compare the same identity on both sides, otherwise a
    // correctly pinned WorkBuddy account loses its selected checkmark and
    // the submenu reports neither account as selected on reopen.
    const current = () => props.current() === (group?.key ?? itemKey)
    const usage = () => usageMap().get(itemKey)
    // Cross-provider + fuzzy-name pricing fallback for display: if this
    // provider's variant is unpriced but a sibling provider offers the same
    // (or a name-matched free/paid variant) model with pricing, show the
    // borrowed price (with "~" to hint it's inferred) instead of "—" so the
    // user sees why it's sorted where it is. Sorting already uses the same
    // fallback (see mergedPricingFallback in the controller).
    // Official Go catalog pricing outranks both the stale models.dev row and any
    // cross-provider inference: it is the same source Capacity settles against.
    const official = createMemo(() => officialPricingForItem(item))
    const timePricing = () => official()?.time
    const effective = createMemo(() => {
      const priced = official()
      if (priced) return { cost: priced.expected as never, borrowed: false }
      return resolveEffectiveCost(item, mergedPricingFallbackForDisplay())
    })
    const effectiveCost = () => effective().cost
    const isBorrowed = () => effective().borrowed
    const effectiveItem = createMemo(() =>
      isBorrowed() || official() ? ({ ...item, cost: effectiveCost() } as ModelItem) : item,
    )
    const displayGroup = accountGroupFor(item)
    // Thin per-row wrapper over the view-level `selectAccountFor` (defined
    // once above): the full resolve chain must not be reallocated per mounted
    // virtual row. See the comment on `selectAccountFor` for the guarantees.
    const selectAccount = (accountID: string) => void selectAccountFor(item, group, accountID)
    const price = () => {
      // WorkBuddy publishes no token price — it charges credits per request.
      // Showing "—" would waste the slot and hide the single most useful
      // number, so show the actual consumption rate instead.
      if (item.provider.id === "workbuddy") {
        const rate = workbuddy.rateFor(item.id)
        if (!rate) return "—"
        if (rate.free) return rate.promotion ?? language.t("model.tag.free")
        return rate.rate > 0 ? `x${rate.rate}` : "—"
      }
      if (item.provider.id === "genspark") {
        const cost = effectiveCost()
        const dollarPerM = hasPublishedPricing(cost) ? cost.input + cost.output : undefined
        const rate = genspark.rateFor(dollarPerM)
        if (!rate) return "—"
        return `${isBorrowed() ? "~" : ""}${formatCreditsPerMillion(rate.creditsPerM)}`
      }
      return hasPublishedPricing(effectiveCost())
        ? `${isBorrowed() ? "~" : ""}${formatPricePerM(effectiveCost().input + effectiveCost().output)}`
        : "—"
    }
    if (item.provider.id === "openrouter") {
      const cached = () => openRouterStore[item.id]
      return (
        <OpenRouterRow
          item={effectiveItem()}
          navKey={navKey}
          current={current()}
          favorited={props.isFavorite(item)}
          pinned={props.subProviderGet(item)}
          usage={usage()}
          priceLabel={price()}
          intelligence={props.intelligenceFor?.(item)}
          indexVersion={props.intelligence?.indexVersion}
          freeLabel={workBuddyFreeLabel(workbuddy.rateFor(item.id))}
          rowRef={rowRef}
          endpoints={cached()?.endpoints}
          loading={cached()?.loading ?? false}
          period={deepSeekPeriod()}
          hitRate={hitRateForItem(item)}
          thresholdPricing={thresholdPricingFor(item)}
          onActivate={() => {
            activate(navKey)
          }}
          onDeactivate={() => deactivate(navKey)}
          onToggleFavorite={() => props.onToggleFavorite(item)}
          submenuOpen={store.submenu === navKey}
          onSubmenuChange={(open) => setSubmenu(navKey, open, item.id)}
          onPickProvider={(tag) => {
            props.subProviderSet(item, tag)
            selectModel(item)
          }}
        />
      )
    }
    if (displayGroup && showAccountSubmenu(item.provider.id, displayGroup.variants.length, props.supportsRouteIntent)) {
      const routingOptions = hostedAccountRoutingStrategies(
        item.provider.id,
        props.supportsRouteIntent,
        displayGroup.variants.length,
      )
      return (
        <MultiAccountRow
          item={effectiveItem()}
          displayName={displayGroup.label}
          variants={displayGroup.variants}
          navKey={navKey}
          current={current()}
          selectedAccountID={current() ? (props.currentAccountID?.() ?? props.currentVariant()?.accountID) : undefined}
          auto={displayGroup.auto}
          selectedAuto={
            current() &&
            !props.currentVariant() &&
            !props.currentAccountID?.() &&
            props.currentRouteIntent()?.kind !== "strategy"
          }
          routingOptions={routingOptions}
          providerDefaultRow={showsProviderDefaultRow(item.provider.id, routingOptions)}
          selectedRoutingStrategy={
            (() => {
              const intent = props.currentRouteIntent()
              if (
                !props.supportsRouteIntent ||
                !current() ||
                props.currentVariant() ||
                props.currentAccountID?.() ||
                (intent && intent.kind !== "strategy")
              ) {
                return undefined
              }
              // WorkBuddy has an explicit Provider-default row alongside the
              // strategy rows: no persisted strategy means that default row is
              // selected, not Adaptive.
              if (item.provider.id === "workbuddy" && intent === undefined) return undefined
              return effectiveStrategy(intent)
            })()
          }
          favorited={props.isFavorite(item)}
          usage={usage()}
          priceLabel={price()}
          intelligence={props.intelligenceFor?.(item)}
          indexVersion={props.intelligence?.indexVersion}
          freeLabel={workBuddyFreeLabel(workbuddy.rateFor(item.id))}
          hitRate={hitRateForItem(item)}
          thresholdPricing={thresholdPricingFor(item)}
          accountLabels={accountLabels()}
          // View-level cached picker (`usageForAccountFor`, defined once
          // above): the 4-branch closure tree used to be rebuilt per row per
          // render. O(1) map hit; resolvers read live memos when invoked.
          usageForAccount={usageForAccountFor(item)}
          rowRef={rowRef}
          onActivate={() => activate(navKey)}
          onDeactivate={() => deactivate(navKey)}
          onToggleFavorite={() => props.onToggleFavorite(item)}
          submenuOpen={store.submenu === navKey}
          onSubmenuChange={(open) => setSubmenu(navKey, open, item.id, false)}
          onSelectAuto={() => {
            dismiss.preventTriggerRestore()
            // Single closeWith: selectModel wraps in another closeWith, which
             // bails on `!store.open` after unmount — nesting it here silently
             // dropped provider-default selection. Call props.select directly.
             // Search can expand an account-specific variant into the row:
             // selecting "Provider default" must use the actual bare catalog
             // model, not the row's account-qualified search match.
             closeWith(() => props.selectProviderDefault(displayGroup.auto ?? item))
          }}
          onSelectRoutingStrategy={(strategy) => {
            dismiss.preventTriggerRestore()
            closeWith(() => props.selectRoutingStrategy(displayGroup.auto ?? item, strategy))
          }}
          onSelectAccount={(accountID) => {
            dismiss.preventTriggerRestore()
            // Selecting a concrete catalog/account route is execution input:
            // commit synchronously before the submenu unmounts. Deferring
            // selectAccount through afterClose can be invalidated by
            // closeGeneration/onCleanup, silently losing the pin.
            // The stale-catalog retry branch remains asynchronous, and its
            // own fail-closed checks prevent an unsupported account switch.
            void selectAccount(accountID)
            if (store.open) closeWith(props.onClose)
          }}
        />
      )
    }
    return (
      <MenuV2.Item
        ref={rowRef}
        data-option-key={navKey}
        data-pointer-focus={DEFERRED_POINTER_FOCUS}
        data-selected-model={current() ? true : undefined}
        classList={{ "!bg-v2-overlay-simple-overlay-hover": current() }}
        class="scroll-my-6 w-full hover:bg-v2-overlay-simple-overlay-hover"
        onMouseEnter={() => activate(navKey)}
        onMouseLeave={() => deactivate(navKey)}
        // `MenuItemBase` runs this first, then focuses the row and updates the
        // selection manager unless the move was cancelled. Cancelling keeps a
        // fast scan CSS-only and costs no hover paint: `:hover` and
        // `data-highlighted` resolve to the same overlay-hover token.
        onPointerMove={(event) => event.preventDefault()}
        onSelect={() => selectModel(item)}
      >
        <ProviderIcon id={item.provider.id} class="size-3.5 shrink-0 opacity-60" />
        <span class="min-w-0 flex-1 truncate leading-5">{stripUnlimitedSuffix(group?.label ?? item.name)}</span>
        {/* Guard the badge mount: `DeepSeekRateBadge` is a no-render `Show`
            for every non-DeepSeek row, but mounting the component still costs
            a context read + effect per virtual row. Skip it entirely unless
            this row can actually show it. */}
        <Show when={isDeepSeekPeakPricedModel(item)}>
          <DeepSeekRateBadge model={item} v2 period={deepSeekPeriod()} />
        </Show>
        <Show when={item.provider.id === "workbuddy"}>
          <WorkBuddyFreeBadge label={workBuddyFreeLabel(workbuddy.rateFor(item.id))} />
        </Show>
        <Show when={isUnlimitedModel(item)}>
          <TagV2 class="shrink-0">{language.t("model.tag.unlimited")}</TagV2>
        </Show>
        <Show when={item.provider.id !== "workbuddy" && item.provider.id !== "genspark" && isFreeModel(item as never)}>
          <TagV2 class="shrink-0">{language.t("model.tag.free")}</TagV2>
        </Show>
        <Show when={item.latest}>
          <TagV2 class="shrink-0">{language.t("model.tag.latest")}</TagV2>
        </Show>
        <ModelRowMeta
          item={item}
          usage={usage()}
          intelligence={props.intelligenceFor?.(item)}
          indexVersion={props.intelligence?.indexVersion}
          price={price()}
        />
        <Show when={current()}>
          <Icon name="check" size="small" class="shrink-0 text-v2-text-text-accent" />
        </Show>
        <ModelFavoriteToggle favorited={props.isFavorite(item)} onToggle={() => props.onToggleFavorite(item)} />
      </MenuV2.Item>
    )
  }

  return (
    <MenuV2
      open={store.open}
      modal={false}
      placement={props.placement ?? "top-start"}
      gutter={6}
      flip
      slide
      fitViewport
      shift={2}
      overflowPadding={8}
      onOpenChange={onOpenChange}
    >
      <MenuV2.Trigger as={props.trigger} />
      <MenuV2.Portal>
        <MenuV2.Content
          ref={(element: HTMLDivElement) => (contentRef = element)}
          class="w-[380px] max-w-[calc(100vw-16px)] overflow-hidden rounded-md border-0 bg-v2-background-bg-layer-01 !p-0 shadow-[var(--v2-elevation-floating)] focus:outline-none"
          style={{ "max-height": "var(--kb-popper-content-available-height, calc(100dvh - 16px))" }}
          onPointerDownOutside={dismiss.preventTriggerRestore}
          onFocusOutside={dismiss.preventTriggerRestore}
          onCloseAutoFocus={dismiss.onCloseAutoFocus}
        >
          <div class="flex flex-col p-0.5">
            <div class="flex h-7 items-center gap-2 rounded-sm pl-3 pr-2.5 text-v2-icon-icon-muted">
              <Icon name="magnifying-glass" size="small" class="shrink-0" />
              <input
                ref={(el) => (searchRef = el)}
                data-model-selector-search
                value={store.search}
                placeholder={language.t("dialog.model.search.placeholder")}
                class="h-7 min-w-0 flex-1 border-0 bg-transparent text-[13px] font-[440] leading-5 tracking-[-0.04px] text-v2-text-text-base outline-none placeholder:text-v2-text-text-faint"
                spellcheck={false}
                autocorrect="off"
                autocomplete="off"
                autocapitalize="off"
                onInput={(event) => setSearch(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Tab") return
                  event.stopPropagation()
                  if (event.key === "Escape") {
                    event.preventDefault()
                    dismiss.preventTriggerRestore()
                    closeWith(props.onClose)
                    return
                  }
                  if (event.altKey || event.metaKey) return
                  if (event.key === "ArrowDown") {
                    event.preventDefault()
                    moveActive(1)
                    return
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault()
                    moveActive(-1)
                    return
                  }
                  if (event.key === "Enter" && !event.isComposing) {
                    event.preventDefault()
                    selectActive()
                  }
                }}
              />
              <Show when={props.workBuddyCatalogStatus?.() === "loading"}>
                <Spinner class="size-3.5 shrink-0" />
              </Show>
              <Show when={store.search.trim()}>
                <button
                  type="button"
                  class="flex size-5 items-center justify-center rounded-sm text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => setSearch("")}
                  aria-label={language.t("common.clear")}
                >
                  <Icon name="close" size="small" />
                </button>
              </Show>
              <button
                type="button"
                class="flex size-5 shrink-0 items-center justify-center rounded-sm text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover"
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => {
                  compare()
                }}
                aria-label={language.t("dialog.model.compare")}
                title={language.t("dialog.model.compare")}
              >
                <Icon name="compare" size="small" />
              </button>
            </div>
          </div>
           <div class="h-px bg-v2-border-border-muted" />
           <div class="flex h-8 items-center justify-between gap-2 px-2" data-slot="model-sort-toolbar">
             <div role="group" aria-label="Sort models within each provider" class="inline-flex items-center gap-0.5 rounded-md border border-v2-border-border-muted bg-v2-background-bg-layer-02 p-0.5">
               <For each={[{ mode: "price" as const, label: "Price" }, { mode: "intelligence" as const, label: "Intelligence" }]}>
                 {(option) => (
                   <button
                     type="button"
                     data-slot="model-sort-option"
                     data-active={props.sortMode?.() === option.mode ? true : undefined}
                     aria-pressed={props.sortMode?.() === option.mode}
                     class="h-5 rounded-[3px] px-2 text-[10px] font-[550] leading-5 transition-colors"
                     classList={{
                       "bg-v2-background-bg-layer-01 text-v2-text-text-base shadow-sm": props.sortMode?.() === option.mode,
                       "text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover": props.sortMode?.() !== option.mode,
                     }}
                     onPointerDown={(event) => event.preventDefault()}
                     onClick={(event) => {
                       event.stopPropagation()
                       props.onSortModeChange?.(option.mode)
                     }}
                   >{option.label}</button>
                 )}
               </For>
             </div>
              <a
                data-slot="model-intelligence-status"
                class="max-w-[148px] truncate text-right text-[9px] font-[480] text-v2-text-text-faint underline-offset-2 hover:text-v2-text-text-base hover:underline"
                title="Artificial Analysis Intelligence Index — independent benchmark score, not a provider rate"
                href="https://artificialanalysis.ai/"
                target="_blank"
                rel="noopener noreferrer"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
              >
                {props.intelligence?.indexVersion ? `Artificial Analysis v${props.intelligence.indexVersion}` :
                  props.intelligence?.status === "unconfigured" ? "AA API key required" :
                  props.intelligence?.status === "unavailable" ? "AA unavailable" : "Artificial Analysis"}
                {props.intelligence?.status === "stale" ? " · cached" : ""}
              </a>
           </div>
           <div class="h-px bg-v2-border-border-muted" />
           <Show when={["failed", "retry-after", "unavailable"].includes(props.workBuddyCatalogStatus?.() ?? "")}>
            <div role="status" class="px-3 py-1.5 text-[11px] leading-4 text-v2-text-text-faint">
              WorkBuddy catalog unavailable; showing previously available models
            </div>
          </Show>
          <Show when={props.workBuddyCatalogStatus?.() === "degraded"}>
            <div role="status" class="px-3 py-1.5 text-[11px] leading-4 text-v2-text-text-faint">
              WorkBuddy catalog partly refreshed; some models use last-known-good information
            </div>
          </Show>
          <div class="flex min-h-0 max-h-[320px] flex-1">
            <div class="flex min-h-0 max-h-full w-8 shrink-0 flex-col items-stretch gap-0.5 overflow-y-auto border-r border-v2-border-border-muted p-0.5 py-1 no-scrollbar">
              <TooltipV2
                placement="right-start"
                gutter={6}
                openDelay={0}
                value={<span class="text-[12px] font-[500]">{language.t("dialog.model.recent")}</span>}
              >
                <button
                  type="button"
                  class="relative flex size-7 items-center justify-center rounded-sm text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover"
                  classList={{ "!text-v2-text-text-accent": store.rail === recentRailKey }}
                  aria-label={language.t("dialog.model.recent")}
                  onClick={() => {
                    tooltipSuppressedFor = store.tooltip
                    setTooltipPos(null)
                    setStore("rail", store.rail === recentRailKey ? "" : recentRailKey)
                  }}
                >
                  <Show when={store.rail === recentRailKey}>
                    <span class="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-v2-text-text-accent" />
                  </Show>
                  <Icon name="clock" size="small" class="shrink-0" />
                </button>
              </TooltipV2>
              <TooltipV2
                placement="right-start"
                gutter={6}
                openDelay={0}
                value={<span class="text-[12px] font-[500]">{language.t("dialog.model.favorites")}</span>}
              >
                <button
                  type="button"
                  class="relative flex size-7 items-center justify-center rounded-sm text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover"
                  classList={{ "!text-v2-state-fg-warning": store.rail === favoritesRailKey }}
                  aria-label={language.t("dialog.model.favorites")}
                  onClick={() => {
                    tooltipSuppressedFor = store.tooltip
                    setTooltipPos(null)
                    setStore("rail", store.rail === favoritesRailKey ? "" : favoritesRailKey)
                  }}
                >
                  <Show when={store.rail === favoritesRailKey}>
                    <span class="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-v2-state-fg-warning" />
                  </Show>
                  <Icon name="star-filled" size="small" class="shrink-0" />
                </button>
              </TooltipV2>
              <DragDropProvider
                sensors={(defaults) => [
                  ...defaults.filter((sensor) => sensor !== PointerSensor),
                  PointerSensor.configure({
                    activationConstraints: [new PointerActivationConstraints.Distance({ value: 4 })],
                    preventActivation: (event) =>
                      !!store.search.trim() ||
                      (event.target instanceof Element && !!event.target.closest("[data-action]")),
                  }),
                ]}
                modifiers={[
                  RestrictToVerticalAxis,
                  RestrictToElement.configure({ element: () => railListRef ?? null }),
                ]}
                plugins={(defaults) => [
                  ...defaults,
                  AutoScroller.configure({ acceleration: 8, threshold: { x: 0, y: 0.05 } }),
                  Feedback.configure({ dropAnimation: null }),
                ]}
                onDragEnd={(event) => {
                  if (store.search.trim()) return
                  const source = event.operation.source
                  if (event.canceled || !isSortable(source)) return
                  const currentIds = railProviders().map((p) => p.id)
                  const initialIndex = source.initialIndex ?? 0
                  const index = source.index ?? initialIndex
                  if (initialIndex !== index && initialIndex >= 0 && index >= 0) {
                    const reordered = arrayMove(currentIds, initialIndex, index)
                    persistRailOrder(reordered)
                  }
                }}
              >
                <div ref={railListRef} class="flex flex-col gap-0.5">
                  <For each={railProviders()}>
                    {(provider, index) => {
                      const sortable = useSortable({
                        get id() {
                          return provider.id
                        },
                        get index() {
                          return index()
                        },
                      })
                      return (
                        <TooltipV2
                          placement="right-start"
                          gutter={6}
                          openDelay={0}
                          value={<span class="text-[12px] font-[500]">{provider.name}</span>}
                        >
                          <button
                            ref={sortable.ref}
                            data-sortable-id={provider.id}
                            type="button"
                            class="relative flex size-7 items-center justify-center rounded-sm text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover"
                            classList={{ "!text-v2-text-text-accent": store.rail === provider.id }}
                            aria-label={provider.name}
                            onClick={() => {
                              tooltipSuppressedFor = store.tooltip
                              setTooltipPos(null)
                              setStore("rail", store.rail === provider.id ? "" : provider.id)
                            }}
                          >
                            <Show when={store.rail === provider.id}>
                              <span class="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-v2-text-text-accent" />
                            </Show>
                            <ProviderIcon id={provider.id} class="size-4 shrink-0 opacity-70" />
                          </button>
                        </TooltipV2>
                      )
                    }}
                  </For>
                </div>
              </DragDropProvider>
            </div>
            <ScrollView data-slot="model-selector-scroll" class="min-h-0 flex-1" viewportRef={setScrollRoot}>
              <Show
                when={hasContent()}
                fallback={
                  <div class="flex h-12 items-center px-3 text-[13px] font-[440] leading-5 tracking-[-0.04px] text-v2-text-text-faint">
                    {language.t("dialog.model.empty")}
                  </div>
                }
              >
                <div class="relative p-0.5 pt-0" style={{ height: `${virtualizer.getTotalSize()}px` }}>
                  <For each={virtualRows()}>
                    {(entry) => {
                      const virtualRow = entry.virtualRow
                      const row = entry.row
                      if (!row) return null
                      if (row.kind === "separator") {
                        return (
                          <div
                            class="absolute inset-x-0 top-0 h-px bg-v2-border-border-muted"
                            style={{ transform: `translateY(${virtualRow.start}px)` }}
                          />
                        )
                      }
                      if (row.kind === "header") {
                        return (
                          <div
                            data-slot="menu-v2-group-label"
                            class="absolute inset-x-0 top-0 box-border flex h-7 items-center gap-2 px-3 text-[11px] font-[530] leading-none tracking-[0.05px] text-v2-text-text-faint"
                            style={{ transform: `translateY(${virtualRow.start}px)` }}
                          >
                            <Show
                              when={row.provider}
                              fallback={
                                <Show
                                  when={row.key === "header:recent"}
                                  fallback={
                                    <Icon name="star-filled" size="small" class="shrink-0 text-v2-state-fg-warning" />
                                  }
                                >
                                  <Icon name="clock" size="small" class="shrink-0 text-v2-text-text-faint" />
                                </Show>
                              }
                            >
                              <ProviderIcon id={row.provider!} class="size-3.5 shrink-0 opacity-70" />
                            </Show>
                            <span class="min-w-0 flex-1 truncate">{row.title}</span>
                            <Show when={row.provider === "opencode" || row.provider === "opencode-go"}>
                              <button
                                type="button"
                                class="flex size-5 shrink-0 items-center justify-center rounded-sm text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover"
                                aria-label={language.t("dialog.credential.manageKeys")}
                                onPointerDown={(event) => event.preventDefault()}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  props.onManageCredentials()
                                }}
                              >
                                <Icon name="outline-sliders" size="small" />
                              </button>
                            </Show>
                          </div>
                        )
                      }
                      return (
                        <div
                          class="absolute inset-x-0 top-0"
                          style={{ transform: `translateY(${virtualRow.start}px)` }}
                        >
                          {renderRow(row.item, row.navKey)}
                        </div>
                      )
                    }}
                  </For>
                </div>
              </Show>
            </ScrollView>
          </div>
          <div class="h-px bg-v2-border-border-muted" />
          <div class="flex flex-col p-0.5">
            <MenuV2.Item
              data-option-key={manageKey}
              class="hover:bg-v2-overlay-simple-overlay-hover"
              onMouseEnter={() => activate(manageKey)}
              onSelect={manage}
            >
              <Icon name="outline-sliders" size="small" />
              <span class="min-w-0 flex-1 truncate leading-5">{language.t("dialog.model.manage")}</span>
            </MenuV2.Item>
          </div>
        </MenuV2.Content>
        <Show when={tooltipModel()}>
          {(item) => (
            <Show when={tooltipPos()}>
              {(position) => (
                <div
                  ref={(el: HTMLDivElement) => {
                    tooltipEl = el
                    if (tooltipPositionFrame) cancelAnimationFrame(tooltipPositionFrame)
                    tooltipPositionFrame = requestAnimationFrame(() => {
                      tooltipPositionFrame = 0
                      updateTooltipPosition()
                    })
                  }}
                  data-component="model-inspector-float"
                  style={{ transform: `translate3d(${position().x}px, ${position().y}px, 0)` }}
                >
                  <ModelTooltip
                    model={tooltipPricing()!.model}
                    pricingInferred={tooltipPricing()!.inferred}
                    latest={item().latest}
                    free={isFreeModel(item() as never)}
                    unlimited={isUnlimitedModel(item())}
                    usage={tooltipUsage()}
                    period={deepSeekPeriod()}
                    hitRate={tooltipHitRate()}
                    thresholdPricing={thresholdPricingFor(item())}
                    v2
                  />
                </div>
              )}
            </Show>
          )}
        </Show>
      </MenuV2.Portal>
    </MenuV2>
  )
}

export const DialogSelectModel: Component<{ provider?: string; model?: ModelState }> = (props) => {
  const dialog = useDialog()
  const language = useLanguage()
  const local = useLocal()
  const directory = () => decode64(local.slug())

  const provider = () => {
    void import("./dialog-connect-provider").then((x) => {
      void dialog.show(() => <x.DialogConnectProvider directory={directory} />)
    })
  }

  const manage = () => {
    void import("./dialog-manage-models").then((x) => {
      dialog.show(() => <x.DialogManageModels />)
    })
  }

  return (
    <Dialog
      title={language.t("dialog.model.select.title")}
      action={
        <Button class="h-7 -my-1 text-14-medium" icon="plus-small" tabIndex={-1} onClick={provider}>
          {language.t("command.provider.connect")}
        </Button>
      }
    >
      <ModelList provider={props.provider} model={props.model} onSelect={() => dialog.close()} />
      <Button variant="ghost" class="ml-3 mt-5 mb-6 text-text-base self-start" onClick={manage}>
        {language.t("dialog.model.manage")}
      </Button>
    </Dialog>
  )
}
