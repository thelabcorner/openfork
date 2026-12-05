import { afterAll, afterEach, expect } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ProviderRoute } from "@opencode-ai/core/provider-route"
import { ProviderRouteHealth } from "@opencode-ai/core/provider-route-health"
import { Provider } from "@/provider/provider"
import { setTestAccountStore, setTestBackend } from "@/plugin/workbuddy"
import { AccountVault, stableAccountIdentity, type Credential } from "@/plugin/workbuddy-accounts"
import { testEffect } from "../lib/effect"

/**
 * Explicit account pins are owned by whichever runtime can actually serve the
 * account. WorkBuddy accounts live in the plugin registry, not the OpenCode
 * Console credential inventory, so Core's candidate source has no evidence for
 * `workbuddy`. The pin must fall through to the provider's direct/plugin path
 * instead of failing as an unavailable Console account.
 *
 * These tests run the real Provider layer and the real built-in WorkBuddy
 * plugin. Only the upstream WorkBuddy backend is replaced with an invalid
 * loopback URL: passive model materialization never contacts it, and the
 * background discovery attempt fails fast without reaching the network.
 */

const workBuddyRoot = mkdtempSync(path.join(tmpdir(), "openfork-workbuddy-route-ownership-"))
const workBuddyCredential: Credential = {
  path: path.join(workBuddyRoot, "test-workbuddy.info"),
  accessToken: "workbuddy-route-ownership-token",
  refreshToken: "workbuddy-route-ownership-refresh",
  domain: "www.workbuddy.ai",
  uid: "workbuddy-route-ownership-user",
  enterpriseId: "",
  expiresAt: Date.now() + 60 * 60_000,
  nickname: "route-ownership@example.test",
  enrollmentEpoch: "workbuddy-route-ownership-epoch",
}
new AccountVault(workBuddyRoot).save(workBuddyCredential)
setTestAccountStore(workBuddyRoot)

const workBuddyProviderID = ProviderV2.ID.make("workbuddy")
const accountID = stableAccountIdentity(workBuddyCredential)
const knownModelID = ModelV2.ID.make(`hy4-preview@${accountID}`)
const unknownModelID = ModelV2.ID.make("hy4-preview@wb-unknown-route-ownership")

const client = HttpClient.make((request) =>
  Effect.sync(() => {
    if (request.url.startsWith("https://models.opencode.ai/models.json")) {
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ models: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
    }
    return HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify({ error: "not stubbed" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    )
  }),
)

const layer = LayerNode.compile(
  LayerNode.group([Provider.node, ProviderRoute.node, ProviderRouteHealth.node, Database.node]),
  [[httpClient, Layer.succeed(HttpClient.HttpClient, client)]],
)
const it = testEffect(layer)

afterEach(() => {
  setTestBackend(undefined)
})

afterAll(() => {
  rmSync(workBuddyRoot, { recursive: true, force: true })
})

it.instance(
  "an explicit WorkBuddy account pin resolves through the direct plugin path",
  () =>
    Effect.gen(function* () {
      setTestBackend("http://127.0.0.1:1")
      const provider = yield* Provider.Service

      // The Console candidate source cannot enumerate WorkBuddy accounts, so
      // ownership routing must decline instead of failing the pin.
      const routed = yield* provider.resolveRoutedModel({
        sessionID: "ses_workbuddy_account_pin" as never,
        providerID: workBuddyProviderID,
        modelID: knownModelID,
      })
      expect(routed).toBeUndefined()

      // The direct path serves the exact account-qualified model, so the
      // picker's pinned account is the one that executes.
      const known = yield* provider.getModel(workBuddyProviderID, knownModelID)
      expect(known.id).toBe(knownModelID)
      expect(known.providerID).toBe(workBuddyProviderID)
    }),
  30_000,
)

it.instance(
  "an unknown WorkBuddy account pin fails closed as ModelNotFound and never substitutes",
  () =>
    Effect.gen(function* () {
      setTestBackend("http://127.0.0.1:1")
      const provider = yield* Provider.Service

      const routed = yield* provider.resolveRoutedModel({
        sessionID: "ses_workbuddy_unknown_pin" as never,
        providerID: workBuddyProviderID,
        modelID: unknownModelID,
      })
      expect(routed).toBeUndefined()

      const failed = yield* provider
        .getModel(workBuddyProviderID, unknownModelID)
        .pipe(Effect.flip)
      expect(failed._tag).toBe("ProviderModelNotFoundError")
      if (failed._tag === "ProviderModelNotFoundError") {
        expect(failed.providerID).toBe(workBuddyProviderID)
        expect(failed.modelID).toBe(unknownModelID)
      }

      // The known account's model remains resolvable, proving the failure did
      // not substitute or fall back to the configured account.
      const known = yield* provider.getModel(workBuddyProviderID, knownModelID)
      expect(known.id).toBe(knownModelID)
    }),
  30_000,
)
