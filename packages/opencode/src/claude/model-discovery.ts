import { defaultSdkLoader, resolveSdkCliPath, sdkCliUsesNode } from "./availability"
import { buildChildEnv, type ChildEnv } from "./env"
import {
  CLAUDE_SUBSCRIPTION_MODEL_REFRESH_MS,
  claudeSubscriptionCatalogNeedsRefresh,
  claudeSubscriptionAccountBinding,
  recordClaudeSubscriptionModels,
  type ClaudeSdkModelRow,
} from "./models"

let lastRefreshAttemptAt = 0
let lastRefreshAttemptAccount: string | undefined
let refreshInFlight: { readonly accountFingerprint?: string; readonly promise: Promise<boolean> } | undefined

function currentAccountKey(): string {
  const binding = claudeSubscriptionAccountBinding()
  return binding.state === "account" ? binding.fingerprint : binding.state
}

/**
 * Minimal SDK query shape used for model discovery. Keeping it here avoids
 * eagerly importing the optional Agent SDK into provider/model listing.
 */
interface SupportedModelsQuery {
  supportedModels?: () => Promise<unknown[]>
  initializationResult?: () => Promise<{ claude_code_version?: string }>
  setModel?: (model: string) => Promise<void>
  getContextUsage?: (options: { detail: "summary" }) => Promise<{ rawMaxTokens?: number }>
  close?: () => void
  return?: () => unknown
}

export interface SupportedModelsHandle {
  supportedModels?: () => Promise<unknown[]>
}

function rows(value: unknown): ClaudeSdkModelRow[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is ClaudeSdkModelRow => {
    if (!item || typeof item !== "object") return false
    const row = item as Record<string, unknown>
    return typeof row.value === "string"
  })
}

// Native OpenCode requires CLI 2.1.257+ for summary-only context usage.
// Older binaries keep our existing conservative fallback capacities.
export function supportsClaudeContextDiscovery(version: string | undefined): boolean {
  if (!version) return false
  const values = version.split(/[-+]/, 1)[0]?.split(".").map(Number) ?? []
  if (values.length < 3 || values.some((number) => !Number.isSafeInteger(number) || number < 0)) return false
  const minimum = [2, 1, 257]
  for (let i = 0; i < 3; i++) {
    if (values[i]! > minimum[i]!) return true
    if (values[i]! < minimum[i]!) return false
  }
  return true
}

/**
 * Native upstream source: packages/core/src/plugin/provider/claude-agent/claude/probe.ts
 * Read the model's raw capacity, not maxTokens (which can reflect compaction
 * headroom). Never send a user message or begin a billed model turn.
 * The overall deadline is bounded, and one stuck control ends discovery.
 */
export async function measureContextWindows(
  query: SupportedModelsQuery,
  models: ClaudeSdkModelRow[],
  expiresAt: number,
): Promise<ClaudeSdkModelRow[]> {
  if (!query.initializationResult || !query.setModel || !query.getContextUsage) return models
  const budget = expiresAt - Date.now()
  if (budget <= 0) return models
  let timer: ReturnType<typeof setTimeout> | undefined
  let init: { claude_code_version?: string } | undefined
  try {
    init = await Promise.race([
      query.initializationResult(),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), Math.min(3000, budget)); timer.unref?.() }),
    ])
  } catch { return models }
  finally { if (timer) clearTimeout(timer) }
  if (!supportsClaudeContextDiscovery(init?.claude_code_version)) return models
  const enriched: ClaudeSdkModelRow[] = []
  for (const model of models.slice(0, 32)) {
    if (model.value === "default") { enriched.push(model); continue }
    const remaining = expiresAt - Date.now()
    if (remaining <= 0) { enriched.push(model); continue }
    let expire: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([
      (async () => {
        await query.setModel!(model.value)
        return query.getContextUsage!({ detail: "summary" })
      })().catch(() => undefined),
      new Promise<undefined>((resolve) => { expire = setTimeout(() => resolve(undefined), Math.min(3500, remaining)); expire.unref?.() }),
    ])
    if (expire) clearTimeout(expire)
    const raw = result?.rawMaxTokens
    if (raw !== undefined && Number.isSafeInteger(raw) && raw >= 8192 && raw <= 10_000_000) {
      enriched.push({ ...model, contextWindow: raw })
      continue
    }
    enriched.push(model)
    // An unresponsive control may still be pending. Do not stack more calls
    // onto its query; preserve successfully observed rows and fall back.
    if (result === undefined) return [...enriched, ...models.slice(enriched.length)]
  }
  return [...enriched, ...models.slice(enriched.length)]
}

function closeQuery(query: SupportedModelsQuery) {
  try {
    if (typeof query.close === "function") query.close()
    else if (typeof query.return === "function") void Promise.resolve(query.return()).catch(() => {})
  } catch {
    // Discovery cleanup is best-effort.
  }
}

async function refreshOnce(
  force: boolean,
  accountFingerprint: string | undefined,
  discover: () => Promise<ClaudeSdkModelRow[] | undefined>,
): Promise<boolean> {
  const now = Date.now()
  const startIdentity = currentAccountKey()
  const selectedAccount = accountFingerprint ?? (startIdentity === "unknown" || startIdentity === "signed-out"
    ? undefined
    : startIdentity)
  const key = selectedAccount ?? startIdentity
  if (refreshInFlight) {
    if (refreshInFlight.accountFingerprint === key) return refreshInFlight.promise
    // A catalog refresh for one CLI account must not be attributed to another.
    // Let the previous account settle, then run this account's refresh.
    await refreshInFlight.promise.catch(() => false)
    if (refreshInFlight) return refreshOnce(force, selectedAccount, discover)
  }
  if (!force) {
    if (!claudeSubscriptionCatalogNeedsRefresh(now)) return false
    // A different account's recent discovery is never a reason to keep the
    // current account's model picker stale for another ten minutes.
    if (lastRefreshAttemptAccount === key &&
        now - lastRefreshAttemptAt < CLAUDE_SUBSCRIPTION_MODEL_REFRESH_MS) return false
  }

  lastRefreshAttemptAt = now
  lastRefreshAttemptAccount = key
  const active = (async () => {
    const discovered = await discover()
    if (!discovered?.length) return false
    // A slow SDK control may finish after a CLI account switch. Never persist
    // A's model entitlements under B's globally selected identity.
    if (currentAccountKey() !== startIdentity) return false
    if (selectedAccount && currentAccountKey() !== selectedAccount) return false
    return recordClaudeSubscriptionModels(discovered, Date.now(), selectedAccount)
  })().finally(() => {
    if (refreshInFlight?.promise === active) refreshInFlight = undefined
  })
  refreshInFlight = { accountFingerprint: key, promise: active }
  return active
}

/**
 * Ask the official Claude Agent SDK/CLI which models the signed-in account can
 * use. This is an explicit active operation; passive provider listing must
 * never call it.
 */
export async function listClaudeSupportedModels(input?: {
  readonly env?: ChildEnv
  readonly timeoutMs?: number
}): Promise<ClaudeSdkModelRow[] | undefined> {
  const sdk = await defaultSdkLoader()
  if (typeof sdk.query !== "function") return undefined

  let release: () => void = () => {}
  const idle = (async function* () {
    await new Promise<void>((resolve) => {
      release = resolve
    })
  })()

  const env = buildChildEnv(input?.env ?? process.env)
   const executable = resolveSdkCliPath(env)
   const query = (sdk.query as (request: unknown) => unknown)({
    prompt: idle,
    options: {
      env,
      persistSession: false,
      settingSources: [],
      strictMcpConfig: true,
      settings: { disableClaudeAiConnectors: true },
       ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
       ...(executable && sdkCliUsesNode(executable) ? { executable: "node" } : {}),
    },
  }) as SupportedModelsQuery

  const timeoutMs = input?.timeoutMs ?? 20_000
  const expiresAt = Date.now() + timeoutMs
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (typeof query.supportedModels !== "function") return undefined
    const result = await Promise.race([
      query.supportedModels(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
    const parsed = rows(result)
    return parsed.length ? await measureContextWindows(query, parsed, expiresAt) : undefined
  } finally {
    if (timer) clearTimeout(timer)
    release()
    closeQuery(query)
  }
}

/**
 * Refresh the durable account-visible catalog. A 10-minute freshness gate
 * mirrors opencode-claude's cadence; force=true is used after explicit login.
 */
export async function refreshClaudeSubscriptionModels(input?: {
  readonly force?: boolean
  readonly env?: ChildEnv
  readonly timeoutMs?: number
  /** Non-secret account digest from an explicit CLI auth-status observation. */
  readonly accountFingerprint?: string
}): Promise<boolean> {
  const force = Boolean(input?.force)
  if (!force) {
    return refreshOnce(false, input?.accountFingerprint, () =>
      listClaudeSupportedModels({ env: input?.env, timeoutMs: input?.timeoutMs }),
    )
  }
  return refreshOnce(true, input?.accountFingerprint, async () => {
    const discovered = await listClaudeSupportedModels({ env: input?.env, timeoutMs: input?.timeoutMs })
    if (!discovered?.length) {
      throw new Error("Claude Agent SDK supportedModels() returned no models")
    }
    return discovered
  })
}

/**
 * Piggyback discovery on the authenticated query OpenFork already owns. This
 * avoids a second Claude process on normal turns while keeping provider
 * listing side-effect-free.
 */
export async function refreshClaudeSubscriptionModelsFromHandle(
  handle: SupportedModelsHandle,
  accountFingerprint?: string,
): Promise<boolean> {
  if (typeof handle.supportedModels !== "function") return false
  return refreshOnce(false, accountFingerprint, async () => {
    try {
      const discovered = rows(await handle.supportedModels!())
      return discovered.length ? discovered : undefined
    } catch {
      return undefined
    }
  })
}

export function resetClaudeModelDiscoveryForTest() {
  lastRefreshAttemptAt = 0
  lastRefreshAttemptAccount = undefined
  refreshInFlight = undefined
}

export * as ClaudeModelDiscovery from "./model-discovery"
