import { expect, test } from "bun:test"
import type { NormalizedProviderListResponse } from "@opencode-ai/session-ui/context"
import { createProviderCatalogSelector, resolveDefaultModel, selectProviderCatalog } from "./provider-catalog"

const catalog = (id: string): NormalizedProviderListResponse => ({
  all: new Map([[id, { id, name: id, source: "api", env: [], options: {}, models: {} }]]),
  connected: [id],
  default: { [id]: `${id}-model` },
})

test("selects the ready catalog for an explicit directory", () => {
  const directory = catalog("directory")

  expect(
    selectProviderCatalog({
      explicit: true,
      directory: "/repo",
      catalog: { ready: true, providers: directory },
    }),
  ).toBe(directory)
})

test("returns an empty catalog while an explicit directory is unresolved", () => {
  expect(selectProviderCatalog({ explicit: true })).toEqual({ all: new Map(), connected: [], default: {} })
  expect(
    selectProviderCatalog({
      explicit: true,
      directory: "/repo",
      catalog: { ready: false, providers: catalog("directory") },
    }),
  ).toEqual({ all: new Map(), connected: [], default: {} })
})

test("retains the previous directory catalog while a project switch query resolves", () => {
  const scope = {}
  const selector = createProviderCatalogSelector(() => scope)
  const empty = { all: new Map(), connected: [], default: {} }
  const first = catalog("first")

  expect(
    selector.select({
      explicit: true,
      directory: "/first",
      catalog: { ready: true, providers: first },
    }),
  ).toBe(first)

  // The directory key changed, but the new scoped query has not resolved. The
  // picker must keep the prior project's catalog instead of flashing empty.
  expect(
    selector.select({
      explicit: true,
      directory: "/second",
      catalog: { ready: false, providers: empty },
    }),
  ).toBe(first)
  // The project switch remounts the directory-scoped consumer. Retention is
  // shared per server connection so the remounted selector still sees it.
  const remounted = createProviderCatalogSelector(() => scope)
  expect(remounted.select({ explicit: true, directory: "/second" })).toBe(first)

  const second = catalog("second")
  expect(
    remounted.select({
      explicit: true,
      directory: "/second",
      catalog: { ready: true, providers: second },
    }),
  ).toBe(second)

  // Retention follows the latest authoritative directory, never becoming a
  // directory-less/global catalog.
  expect(
    selector.select({
      explicit: true,
      directory: "/third",
      catalog: { ready: false, providers: empty },
    }),
  ).toBe(second)

  // A first-ever cold load has no prior catalog to retain.
  const cold = createProviderCatalogSelector(() => ({}))
  expect(
    cold.select({
      explicit: true,
      directory: "/first",
      catalog: { ready: false, providers: empty },
    }),
  ).toEqual(empty)
})

test("uses the route catalog when it is ready", () => {
  const directory = catalog("directory")

  expect(
    selectProviderCatalog({
      explicit: false,
      directory: "/repo",
      catalog: { ready: true, providers: directory },
      global: catalog("global"),
    }),
  ).toBe(directory)
})

test("falls back to the global catalog for route consumers", () => {
  const global = catalog("global")

  expect(selectProviderCatalog({ explicit: false, global })).toBe(global)
  expect(
    selectProviderCatalog({
      explicit: false,
      directory: "/repo",
      catalog: { ready: false, providers: catalog("directory") },
      global,
    }),
  ).toBe(global)
})

test("uses the current server default model", () => {
  expect(resolveDefaultModel({ providerID: "openai", modelID: "gpt-5" }, "anthropic/claude")).toEqual({
    providerID: "openai",
    modelID: "gpt-5",
  })
})

test("does not use legacy config when the current server has no default", () => {
  expect(resolveDefaultModel(null, "anthropic/claude")).toBeUndefined()
})

test("uses config for legacy servers", () => {
  expect(resolveDefaultModel(undefined, "anthropic/claude")).toEqual({
    providerID: "anthropic",
    modelID: "claude",
  })
})
