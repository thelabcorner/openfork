import { describe, expect, test } from "bun:test"
import { indexIntelligence, intelligenceForModel, resolveIntelligenceForModel } from "./artificial-analysis-intelligence"
import type { IntelligenceReferenceModel, ModelIdentity } from "./artificial-analysis-intelligence"

const row = (creator: string, slug: string, name: string, intelligenceIndex: number): IntelligenceReferenceModel =>
  ({ creator, slug, name, intelligenceIndex })
const model = (id: string, name: string, canonicalModelID?: string, provider = "opencode-go", apiID?: string): ModelIdentity =>
  ({ id, name, provider: { id: provider }, ...(canonicalModelID !== undefined ? { canonicalModelID } : {}), ...(apiID ? { api: { id: apiID } } : {}) })

// Release/slug/name/score rows observed in the 2026-11-20 AA v5 snapshot.
const corpus = [
  row("DeepSeek", "deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash 1017 (Max)", 32.6),
  row("DeepSeek", "deepseek-v4-1-flash-1017-high", "DeepSeek V4.1 Flash 1017 (High)", 28.6),
  row("DeepSeek", "deepseek-v4-1-flash-1017-non-reasoning", "DeepSeek V4.1 Flash 1017 (Non-reasoning)", 18.5),
  row("Reflection", "reflection-beam", "Beam 1.0", 17.7),
  row("Tencent", "tencent-hy4", "Tencent Hy4", 34.6),
  row("Meta", "muse-spark-1-3", "Muse Spark 1.3 (Max)", 36.6),
  row("Alibaba", "qwen3-8-max", "Qwen3.8 Max (0902)", 33.7),
  row("Alibaba", "qwen3-8-flash-next", "Qwen3.8-Flash-Next", 28.6),
  row("SpaceXAI", "grok-4-7", "Grok 4.7 (Xhigh)", 35.5),
  row("SpaceXAI", "grok-4-7-high", "Grok 4.7 (High)", 35.2),
  row("Anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5 (Max, Default Fallback)", 54.5),
  row("Anthropic", "claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High, Default Fallback)", 41.5),
]
const index = indexIntelligence(corpus)

describe("AA canonical release identity", () => {
  test("dated release survives rolling endpoint, account and context identity", () => {
    for (const id of ["deepseek-v4.1-flash", "deepseek-v4.1-flash@zen-0123456789ab", "deepseek-v4.1-flash#ctx-32768"]) {
      const m = model(id, "DeepSeek V4.1 Flash 1017", "deepseek/deepseek-v4.1-flash-1017", "opencode-go", "deepseek-v4.1-flash")
      expect(resolveIntelligenceForModel(m, index)?.slug).toBe("deepseek-v4-1-flash-1017")
      expect(intelligenceForModel(m, index)).toBe(32.6)
    }
  })
  test("old server display release refines a rolling alias without guessing a date", () => {
    expect(intelligenceForModel(model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1017"), index)).toBe(32.6)
    expect(intelligenceForModel(model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash"), index)).toBeUndefined()
    expect(intelligenceForModel(model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1020"), index)).toBeUndefined()
    expect(intelligenceForModel(model("deepseek-v4.1-flash-1020", "DeepSeek V4.1 Flash 1017"), index)).toBeUndefined()
  })
  test("canonical identity outranks a misleading endpoint alias or name", () => {
    expect(intelligenceForModel(model("muse-spark-1.3-contributor", "Muse Spark 1.3 Contributor", "meta/muse-spark-1.3"), index)).toBe(36.6)
    expect(intelligenceForModel(model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1017", "deepseek/deepseek-v4.1-flash"), index)).toBeUndefined()
    expect(intelligenceForModel(model("hy4-flash-free", "Tencent Hy4", "tencent/hy4-flash"), index)).toBeUndefined()
    expect(intelligenceForModel(model("hy4-preview", "Tencent Hy4", "tencent/hy4-preview"), index)).toBeUndefined()
    expect(intelligenceForModel(model("qwen3.8-flash", "Qwen3.8 Flash Next", "alibaba/qwen3.8-flash"), index)).toBeUndefined()
    expect(intelligenceForModel(model("foo", "DeepSeek V4.1 Flash 1017", "unknown/deepseek-v4.1-flash-1017"), index)).toBeUndefined()
  })
  test("known creator aliases and exact release crosswalks", () => {
    expect(intelligenceForModel(model("beam-free", "Beam Free", "reflection/beam-1.0-501b-a23b"), index)).toBe(17.7)
    expect(intelligenceForModel(model("hy4", "Hy4", "tencent/hy4"), index)).toBe(34.6)
    expect(intelligenceForModel(model("hy4-free", "Hy4 Free"), index)).toBe(34.6)
    expect(intelligenceForModel(model("qwen3.8-max", "Qwen3.8 Max", "alibaba/qwen3.8-max-0902"), index)).toBe(33.7)
    expect(intelligenceForModel(model("grok-4.7", "Grok 4.7", "xai/grok-4.7"), index)).toBe(35.5)
    expect(intelligenceForModel(model("qwen/qwen3.8-flash-next", "Qwen3.8 Flash Next", undefined, "openrouter"), index)).toBe(28.6)
    expect(intelligenceForModel(model("beam-free", "Beam Free", "reflection/beam-1.0-500b-a23b"), index)).toBeUndefined()
    const aliases = indexIntelligence([
      row("Kimi", "kimi-k3-1-pro", "Kimi K3.1 Pro", 20),
      row("Z AI", "glm-5-3", "GLM-5.3 (Max)", 30),
      row("Thinking Machines", "inkling", "Inkling (Xhigh)", 40),
    ])
    expect(intelligenceForModel(model("kimi-k3.1-pro", "Kimi K3.1 Pro", "moonshotai/kimi-k3.1-pro"), aliases)).toBe(20)
    expect(intelligenceForModel(model("glm-5.3", "GLM-5.3", "zhipuai/glm-5.3"), aliases)).toBe(30)
    expect(intelligenceForModel(model("inkling", "Inkling", "thinkingmachines/inkling"), aliases)).toBe(40)
  })
  test("verified release crosswalks preserve canonical sizes and dates", () => {
    const cases = [
      ["nvidia/nemotron-3.5-super-vl-120b-a12b", "NVIDIA", "nemotron-3-5-super-vl", "Nemotron 3.5 Super VL"],
      ["mistral/mistral-small-2603", "Mistral", "mistral-small-4", "Mistral Small 4"],
      ["mistral/mistral-medium-2604", "Mistral", "mistral-medium-3-5", "Mistral Medium 3.5"],
      ["google/gemma-4-31b-it", "Google", "gemma-4-31b", "Gemma 4 31B"],
      ["google/gemma-4-E4B-it", "Google", "gemma-4-e4b", "Gemma 4 E4B"],
      ["cohere/north-mini-code-1-0", "Cohere", "north-mini-code", "North Mini Code"],
      ["cohere/command-a-plus-05-2026", "Cohere", "command-a-plus", "Command A+"],
      ["meta/muse-wonder-1.0", "Meta", "muse-wonder", "Muse Wonder"],
      ["meta/muse-ember-1.0", "Meta", "muse-ember", "Muse Ember"],
      ["meta/muse-glimmer-30b", "Meta", "muse-glimmer", "Muse Glimmer"],
    ] as const
    const references = indexIntelligence(cases.map(([, creator, slug, name], i) => row(creator, slug, name, i + 1)))
    for (const [canonical, , slug, name] of cases) {
      expect(resolveIntelligenceForModel(model("opaque", name, canonical), references)?.slug).toBe(slug)
      expect(resolveIntelligenceForModel(model("opaque", name, canonical + "-preview"), references)).toBeUndefined()
    }
    expect(intelligenceForModel(model("command-a", "Command A", "cohere/command-a-03-2025"), references)).toBeUndefined()
    expect(intelligenceForModel(model("gemma", "Gemma 4 31B", "google/gemma-4-31b-base"), references)).toBeUndefined()
    expect(intelligenceForModel(model("nemotron", "Nemotron 3.5 Super VL", "nvidia/nemotron-3.5-super-vl-120b-a10b"), references)).toBeUndefined()
  })
  test("explicit effort is not a model tier; default profile is independent of score ordering", () => {
    expect(intelligenceForModel(model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1017 (High)"), index)).toBe(28.6)
    expect(intelligenceForModel(model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1017 (Non-reasoning)"), index)).toBe(18.5)
    expect(intelligenceForModel(model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1017 (Low)"), index)).toBeUndefined()
    expect(intelligenceForModel(model("claude-sonnet-5.5-high", "Claude Sonnet 5.5 High", "anthropic/claude-sonnet-5.5-high"), index)).toBe(41.5)
    expect(intelligenceForModel(model("claude-sonnet-5.5-high", "Claude Sonnet 5.5 (Max)", "anthropic/claude-sonnet-5.5-high"), index)).toBeUndefined()
    expect(intelligenceForModel(model("qwen3.8", "Qwen3.8", "alibaba/qwen3.8"), index)).toBeUndefined()
    const unusual = indexIntelligence([
      row("Lab", "foo-max", "Foo Max (Max)", 12),
      row("Lab", "foo-max-high", "Foo Max (High)", 99),
      row("Lab", "foo", "Foo", 7),
    ])
    expect(intelligenceForModel(model("foo-max", "Foo Max", "lab/foo-max"), unusual)).toBe(12)
    expect(intelligenceForModel(model("foo", "Foo", "lab/foo"), unusual)).toBe(7)
  })
  test("bounded fuzzy representation, not unconstrained string similarity", () => {
    const names = indexIntelligence([
      row("Anthropic", "claude-4-5-haiku-reasoning", "Claude 4.5 Haiku (Reasoning)", 23),
      row("Cohere", "command-a-plus", "Command A+", 30),
      row("Lab", "alpha-model-4-10", "Alpha Model 4.10", 17),
    ])
    expect(intelligenceForModel(model("claude-haiku-4.5", "Claude Haiku 4.5", "anthropic/claude-haiku-4.5"), names)).toBe(23)
    expect(intelligenceForModel(model("command-a+", "Command A+", "cohere/command-a+"), names)).toBe(30)
    expect(intelligenceForModel(model("command-a", "Command A", "cohere/command-a"), names)).toBeUndefined()
    for (const id of ["alpha-model-41.0", "alpha-model-4.1", "alpha-model-10.4", "alpha-model-4.10-flash", "alpha-model-4.10-next"]) {
      expect(intelligenceForModel(model(id, id, "lab/" + id), names)).toBeUndefined()
    }
  })
  test("conflicting duplicate rows, creator and revision evidence fail closed", () => {
    const reference = corpus[0]!
    const m = model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1017", "deepseek/deepseek-v4.1-flash-1017")
    expect(intelligenceForModel(m, indexIntelligence([reference, { ...reference }]))).toBe(32.6)
    expect(intelligenceForModel(m, indexIntelligence([reference, { ...reference, intelligenceIndex: 0 }]))).toBeUndefined()
    expect(intelligenceForModel(model("other/deepseek-v4.1-flash-1017", reference.name, undefined, "openrouter"), index)).toBeUndefined()
    expect(intelligenceForModel(model("deepseek-v4.1-flash-1020", "DeepSeek V4.1 Flash 1017", undefined, "opencode-go", "deepseek-v4.1-flash-1017"), index)).toBeUndefined()
  })
  test("snapshot replacement invalidates positive and negative resolution caches", () => {
    const m = model("x", "Opaque", "lab/x")
    const old = indexIntelligence([])
    expect(intelligenceForModel(m, old)).toBeUndefined()
    const next = indexIntelligence([row("Lab", "x", "X", 0)])
    expect(intelligenceForModel(m, next)).toBe(0)
    expect(intelligenceForModel(m, old)).toBeUndefined()
  })
})