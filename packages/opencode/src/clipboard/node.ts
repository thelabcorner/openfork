import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Clipboard } from "./typed"
import { ClipboardHostBroker } from "./broker"

/**
 * Default native clipboard owner.
 *
 * The typed service is backed by the authenticated desktop-host broker. When no
 * desktop host has registered, the broker reports every operation as
 * `NO_DESKTOP`, so this path fails closed and never touches an OS clipboard.
 * There is no shell, browser, OSC52 or cloud fallback.
 */
export const node = LayerNode.make({
  service: Clipboard.Service,
  layer: Layer.effect(
    Clipboard.Service,
    Effect.gen(function* () {
      const broker = yield* ClipboardHostBroker.Service
      return yield* Clipboard.make(ClipboardHostBroker.makeHostBackend(broker))
    }),
  ),
  deps: [ClipboardHostBroker.node],
})

export * as ClipboardNode from "./node"
