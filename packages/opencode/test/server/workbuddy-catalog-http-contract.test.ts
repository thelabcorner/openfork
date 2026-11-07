import { expect, test } from "bun:test"
import { OpenApi } from "effect/unstable/httpapi"
import { ProviderApi } from "@/server/routes/instance/httpapi/groups/provider"

test("model-catalog refresh is a registered authenticated, provider-scoped POST", () => {
  const api = OpenApi.fromApi(ProviderApi)
  const path = "/provider/{providerID}/catalog/refresh"
  const methods = api.paths[path]
  expect(methods).toBeDefined()
  expect(Object.keys(methods ?? {})).toEqual(["post"])
  const operation = methods?.post
  expect(operation?.operationId).toBe("provider.catalog.refresh")
  expect(operation?.parameters?.some((p) => p.name === "providerID" && p.in === "path" && p.required)).toBe(true)
  expect(operation?.parameters?.some((p) => p.name === "directory" && p.in === "query")).toBe(true)
  expect(Object.keys(operation?.responses ?? {})).toContain("200")
  // Auth middleware contributes the 401 contract; the request must go through
  // the ordinary instance/workspace routing and authentication boundaries.
  expect(Object.keys(operation?.responses ?? {})).toContain("401")
  // No GET route: browsing the picker cannot silently perform a mutation.
  expect(methods?.get).toBeUndefined()
})
