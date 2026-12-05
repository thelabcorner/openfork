import type { ForkCredentialInfo, ForkUsageResult } from "@/utils/fork-client"

/**
 * Resolve a committed provider account ID to its local display label when the
 * existing OpenCode Go credential/usage snapshots can establish that mapping.
 * Never substitute the currently active/default credential for another ID.
 */
export function resolveSessionContextAccountLabel(
  accountID: string,
  credentials: readonly ForkCredentialInfo[] = [],
  usage?: ForkUsageResult,
): string | undefined {
  const usageCredential = usage?.byCredential.find((item) => item.accountID === accountID)
  const credential = credentials.find((item) => item.id === usageCredential?.credentialID) ??
    credentials.find((item) => item.id === accountID)
  const label = credential?.label.trim()
  if (label) return label
  if (usage?.routedAccountID === accountID) return usage.routedAccountLabel
  if (usage?.defaultAccountID === accountID) return usage.defaultAccountLabel
  return undefined
}
