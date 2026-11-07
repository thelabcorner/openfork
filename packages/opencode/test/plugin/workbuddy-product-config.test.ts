import { expect, test } from "bun:test"
import { mergeWorkBuddyProductPayload } from "@/plugin/workbuddy-product-config"

const global = () => ({
  data: {
    models: [
      { id: "shared", name: "Base", credits: "x1.00", maxInputTokens: 200000, supportsReasoning: true },
      { id: "global-only", name: "Global", credits: "x0.07" },
      { id: "unlisted", name: "Hidden", credits: "x7.00" },
    ],
    agents: [
      { name: "cli", models: ["shared", "global-only"] },
      { name: "web", models: ["shared", "unlisted"] },
    ],
    modelPromotions: [{ modelIds: ["global-only"], badge: { label: "Free now" } }],
  },
})

test("enterprise SmartMerge overrides known model metadata and adds only chat-tagged IDs to CLI", () => {
  const upstream = global()
  const enterprise = { data: [
    { id: "shared", name: "Enterprise override", credits: "x0.55" },
    { id: "enterprise-chat", name: "Extra chat", credits: "x0.22", tags: ["chat"] },
    { id: "enterprise-admin-only", name: "Not a CLI model", tags: ["admin"] },
    { id: "unlisted", name: "Still hidden", credits: "x3.00", tags: ["admin"] },
  ] }
  const resolved = mergeWorkBuddyProductPayload(upstream, enterprise) as { data: {
    models: Array<Record<string, unknown>>
    agents: Array<{ name: string; models: string[] }>
    modelPromotions: unknown[]
  } }
  const ids = new Set(resolved.data.agents.find((a) => a.name === "cli")?.models)
  expect(ids).toEqual(new Set(["shared", "global-only", "enterprise-chat"]))
  expect(ids.has("unlisted")).toBe(false)
  expect(ids.has("enterprise-admin-only")).toBe(false)
  expect(resolved.data.models.find((m) => m.id === "shared")).toMatchObject({
    name: "Enterprise override", credits: "x0.55", maxInputTokens: 200000, supportsReasoning: true,
  })
  expect(resolved.data.models.find((m) => m.id === "enterprise-chat")).toBeDefined()
  expect(resolved.data.models.find((m) => m.id === "enterprise-admin-only")).toBeUndefined()
  expect(resolved.data.modelPromotions).toEqual(upstream.data.modelPromotions)
  expect(upstream.data.models[0]!.name).toBe("Base")
  expect(upstream.data.agents[0]!.models).toEqual(["shared", "global-only"])
  expect(enterprise.data[0]!.name).toBe("Enterprise override")
})

test("a global catalog failure never promotes every enterprise model to the picker", () => {
  const resolved = mergeWorkBuddyProductPayload({ data: { models: [{ id: "bad-global" }] } }, {
    data: [
      { id: "with-chat-tag", tags: ["chat"], credits: "x0.08" },
      { id: "without-chat-tag", credits: "x5.00" },
    ],
  }) as { data: { models: Array<{ id: string }>; agents: Array<{ name: string; models: string[] }> } }
  expect(resolved.data.models.map((m) => m.id)).toEqual(["with-chat-tag"])
  expect(resolved.data.agents[0]!.models).toEqual(["with-chat-tag"])
  expect(mergeWorkBuddyProductPayload(null, { data: [{ id: "not-chat" }] })).toBeNull()
  expect(mergeWorkBuddyProductPayload(null, null)).toBeNull()
  const invalidGlobal = {
    data: {
      models: [{ id: "untrusted-global", credits: "x0.00" }],
      agents: [{ name: "cli", models: [""] }],
      modelPromotions: [{ modelIds: ["with-chat-tag"], discount: { factor: 0 } }],
    },
  }
  const isolated = mergeWorkBuddyProductPayload(invalidGlobal, {
    data: [{ id: "with-chat-tag", tags: ["chat"], credits: "x0.25" }],
  }) as { data: { models: Array<{ id: string }>; modelPromotions?: unknown } }
  expect(isolated.data.models.map((m) => m.id)).toEqual(["with-chat-tag"])
  expect(isolated.data.modelPromotions).toBeUndefined()
})

test("global CLI allowlist remains authoritative when enterprise model endpoint fails", () => {
  const resolved = mergeWorkBuddyProductPayload(global(), undefined) as {
    data: { agents: Array<{ name: string; models: string[] }> }
  }
  expect(resolved.data.agents.find((a) => a.name === "cli")?.models)
    .toEqual(["shared", "global-only"])
})
