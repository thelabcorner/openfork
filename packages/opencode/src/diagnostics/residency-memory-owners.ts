/**
 * Server-isolate owner memory attribution, read-only and bootstrap-free.
 *
 * Only scalar counters. No Session / Location / workspace materialization;
 * no payloads, paths, credentials, output strings or retained object graphs.
 * Called by the Electron NodeService sampler through the CURRENT accepted
 * runtime module, so OXP code-refresh generations remain distinguishable.
 */
import { compressPoolStats } from "@opencode-ai/core/database/compress-pool"
import { decompressPoolStats } from "@opencode-ai/core/database/decompress-pool"
import { toolOutputPressureStats } from "@opencode-ai/core/tool-output-pressure"
import { watcherResidencyStats } from "@opencode-ai/core/filesystem/watcher"
import { instanceStoreResidencyStats } from "../project/instance-store-residency"
import { instanceStateResidencyStats } from "../project/instance-state-residency"
import { v1DrainResidencyStats } from "../session/v1-drain-residency"

export function residencyMemoryOwnerStats() {
  return {
    v1: v1DrainResidencyStats(),
    compression: compressPoolStats(),
    decompression: decompressPoolStats(),
    toolOutput: toolOutputPressureStats(),
    watcher: watcherResidencyStats(),
    instances: {
      ...instanceStoreResidencyStats(),
      // These service scopes outlive their original HTTP request. Surface
      // their aggregate residency, not just the lightweight InstanceStore map.
      ...instanceStateResidencyStats(),
    },
  }
}
