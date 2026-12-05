import { generalRankingWorkloads } from "@/utils/model-general-yield"
import type { Workload } from "@/utils/model-usage-yield"
import type { ForkGeneralUsageWorkload } from "@/utils/fork-client"

/**
 * The request mix every model is priced on: the user's own typical request, or
 * undefined when there is no usable workload (callers then use the standardized
 * corpus). Same workload as the row's requests-per-$1 figure.
 */
export function rankingWorkloadsFor(workload: ForkGeneralUsageWorkload | undefined): Workload[] | undefined {
  return generalRankingWorkloads(workload)
}

/** Changes whenever the request mix changes, so a pinned order can be invalidated. */
export function rankingWorkloadKey(workloads: readonly Workload[] | undefined): string {
  if (!workloads) return ""
  return workloads
    .map((workload) =>
      [workload.freshInputTokens, workload.cachedReadTokens, workload.cacheWriteTokens ?? 0, workload.outputTokens].join(
        "|",
      ),
    )
    .join(";")
}
