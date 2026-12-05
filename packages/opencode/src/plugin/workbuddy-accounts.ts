import { createHash, randomBytes } from "crypto"
import { homedir, tmpdir } from "os"
import { basename, join } from "path"
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs"
import {
  AdmissionError,
  WorkBuddyEntitlementGovernor,
  type EntitlementState,
  type RefreshResult,
  type RunGenerationResult,
} from "./workbuddy-governor"
import { workBuddyClientHeaders, workBuddyUserAgent } from "./workbuddy-identity"

/** Credential shape written by WorkBuddy/CodeBuddy desktop or OAuth enrollment. */
export type Credential = {
  path: string
  accessToken: string
  refreshToken: string
  domain: string
  uid: string
  enterpriseId: string
  expiresAt: number
  nickname: string
  /** Non-secret enrollment generation; bearer rotation does not change it. */
  enrollmentEpoch?: string
}

export type AccountCatalog = {
  ids: Set<string>
  updatedAt: number
}

export type WorkBuddyAccount = {
  id: string
  uid: string
  nickname: string
  realm: string
  authPath: string
  credential: Credential
  governor: WorkBuddyEntitlementGovernor
  catalog?: AccountCatalog
  mtime: number
  source: "vault" | "desktop-import"
}

/**
 * Human-readable per-account labels for account-qualified model names.
 *
 * Account ids are stable `wb-<uid-slug>-<hash>` strings. They are the correct
 * routing key but a useless picker label: every account looks like
 * `wb-85c380ab-b3d4-4cc7-a9af--149f497950`. The Tencent `nickname` is the
 * user-facing identity and in practice is usually the account email.
 *
 * Nicknames are user-editable and not guaranteed unique or non-empty, so a
 * missing nickname falls back to the UID and a duplicated one gets a short id
 * tail to keep two accounts distinguishable in the model selector.
 *
 * Shared by the model picker (workbuddy.ts's `provider.models()`) and the
 * Limits pane's WorkBuddy quota adapter (quota/providers/workbuddy.ts) so an
 * account is named identically in both places. Takes the minimal shape
 * rather than the full `WorkBuddyAccount` so the quota adapter — which only
 * ever reads `Credential[]` from the vault, never the full governor-backed
 * account object — doesn't need to construct one just to get a label.
 */
export function accountLabels(accounts: Array<Pick<WorkBuddyAccount, "id" | "uid" | "nickname">>): Map<string, string> {
  const base = new Map<string, string>()
  const counts = new Map<string, number>()
  for (const account of accounts) {
    const label = account.nickname.trim() || account.uid.trim() || account.id
    base.set(account.id, label)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const labels = new Map<string, string>()
  for (const account of accounts) {
    const label = base.get(account.id)!
    labels.set(account.id, (counts.get(label) ?? 0) > 1 ? `${label} #${account.id.slice(-4)}` : label)
  }
  return labels
}

export function workBuddyProviderAccounts(
  accounts: Array<Pick<WorkBuddyAccount, "id" | "uid" | "nickname">>,
): Array<{ id: string; label: string; aliases: string[] }> {
  const labels = accountLabels(accounts)
  return accounts.map((account) => ({
    id: account.id,
    label: labels.get(account.id) ?? account.id,
    aliases: [...new Set([account.nickname.trim(), account.uid.trim()].filter(Boolean))],
  }))
}

export type AccountRegistryOptions = {
  /** Test-only or embedding override for current desktop files. */
  authFiles?: string[]
  /** Account-local entitlement-state directory. */
  persistenceDir?: string
  /** OpenFork-owned credential vault. */
  vault?: AccountVault
}

export type StoredCredential = Omit<Credential, "path"> & {
  schema: 1
  enrolledAt: number
  importedFrom?: string
}

function authDirs(): string[] {
  const rel = ["CodeBuddyExtension", "Data", "Public", "auth"]
  if (process.platform === "darwin") return [join(homedir(), "Library", "Application Support", ...rel)]
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local")
    return [join(base, ...rel)]
  }
  const base = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
  return [join(base, ...rel)]
}

function candidateFiles(explicit?: string[]): string[] {
  if (explicit) return [...explicit]
  const override = process.env.WORKBUDDY_AUTH_FILE
  if (override) return [override]
  const out: string[] = []
  for (const dir of authDirs()) {
    try {
      for (const f of readdirSync(dir)) {
        if (f.toLowerCase().endsWith(".info")) out.push(join(dir, f))
      }
    } catch {
      // directory absent or unreadable
    }
  }
  return out
}

export function parseCredentialFile(path: string): Credential | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    const auth = parsed?.auth ?? parsed
    if (typeof auth?.accessToken !== "string" || !auth.accessToken) return undefined
    const account = parsed?.account ?? parsed
    return {
      path,
      accessToken: auth.accessToken,
      refreshToken: typeof auth.refreshToken === "string" ? auth.refreshToken : "",
      domain: typeof auth.domain === "string" && auth.domain ? auth.domain : "www.workbuddy.ai",
      uid: typeof account.uid === "string" ? account.uid : "",
      enterpriseId: typeof account.enterpriseId === "string" ? account.enterpriseId : "",
      expiresAt: typeof auth.expiresAt === "number" ? auth.expiresAt : 0,
      nickname: typeof account.nickname === "string" ? account.nickname : "",
      enrollmentEpoch: typeof parsed?.enrollmentEpoch === "string" ? parsed.enrollmentEpoch : undefined,
    }
  } catch {
    return undefined
  }
}

/** Stable identity: prefer Tencent UID; fall back to realm/tenant identity. */
export function stableAccountIdentity(credential: Credential): string {
  const durable = credential.uid
    ? `uid:${credential.uid}`
    : `realm:${credential.domain}|enterprise:${credential.enterpriseId}|file:${basename(credential.path)}`
  const hash = createHash("sha256").update(`${credential.domain}|${credential.enterpriseId}|${durable}`).digest("hex").slice(0, 10)
  // The human-readable label must not change the durable identity. Nicknames
  // can be edited by Tencent; UID + realm + enterprise are the stable key.
  const label = (credential.uid || credential.nickname || basename(credential.path, ".info"))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24) || "account"
  return `wb-${label}-${hash}`
}

function accountFileName(credential: Credential): string {
  // The stable identity includes realm and enterprise identity, preventing a
  // Global/CN same-UID collision on disk.
  return `workbuddy-${stableAccountIdentity(credential)}.json`
}

function persistenceFile(dir: string, accountId: string): string {
  return join(dir, `${accountId}-entitlement.json`)
}

/**
 * OpenFork-owned durable credential vault.
 *
 * The official desktop `workbuddy-desktop.info` is an import source only. This
 * vault is the authoritative multi-account store, so switching the desktop UI
 * from A to B cannot remove A from OpenFork's account pool.
 */
export class AccountVault {
  readonly root: string
  readonly accountsDir: string

  constructor(root = join(homedir(), ".workbuddy-ai", "workbuddy")) {
    this.root = root
    this.accountsDir = join(root, "accounts")
    mkdirSync(this.accountsDir, { recursive: true })
  }

  private pathFor(credential: Credential): string {
    return join(this.accountsDir, accountFileName(credential))
  }

  private storedToCredential(path: string, stored: StoredCredential): Credential {
    return {
      path,
      accessToken: stored.accessToken,
      refreshToken: stored.refreshToken,
      domain: stored.domain,
      uid: stored.uid,
      enterpriseId: stored.enterpriseId,
      expiresAt: stored.expiresAt,
      nickname: stored.nickname,
      enrollmentEpoch: stored.enrollmentEpoch,
    }
  }

  list(): Credential[] {
    const result: Credential[] = []
    try {
      for (const name of readdirSync(this.accountsDir)) {
        if (!/^workbuddy-[^/\\]+\.json$/i.test(name)) continue
        const path = join(this.accountsDir, name)
        try {
          const stored = JSON.parse(readFileSync(path, "utf8")) as StoredCredential
          if (stored?.schema !== 1 || !stored.accessToken) continue
          result.push(this.storedToCredential(path, stored))
        } catch {
          // Ignore malformed account records; one bad account must not hide others.
        }
      }
    } catch {
      // vault is empty/unavailable
    }
    return result
  }

  /** Persist one account, replacing only that account's own record. */
  save(credential: Credential, importedFrom?: string): Credential {
    const path = credential.path.startsWith(this.accountsDir) ? credential.path : this.pathFor(credential)
    const stored: StoredCredential = {
      schema: 1,
      enrolledAt: Date.now(),
      importedFrom,
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken,
      domain: credential.domain,
      uid: credential.uid,
      enterpriseId: credential.enterpriseId,
      expiresAt: credential.expiresAt,
      nickname: credential.nickname,
      enrollmentEpoch: credential.enrollmentEpoch,
    }
    const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    writeFileSync(temp, JSON.stringify(stored, null, 2), { mode: 0o600 })
    try {
      renameSync(temp, path)
    } catch {
      // Windows may reject replacing an existing file. The target is this one
      // account record only; fall back to a direct replacement.
      writeFileSync(path, JSON.stringify(stored, null, 2), { mode: 0o600 })
      try { unlinkSync(temp) } catch { /* no-op */ }
    }
    return { ...credential, path }
  }

  /** Import the current desktop account into the vault without switching it. */
  importCredential(credential: Credential, importedFrom = credential.path): Credential {
    if (!credential.uid) throw new Error("WorkBuddy account import requires Tencent UID")
    const canonicalPath = this.pathFor(credential)
    const existing = this.list().find((item) => stableAccountIdentity(item) === stableAccountIdentity(credential))
    if (existing) {
      // Import/update never creates a new entitlement epoch. Migrate legacy
      // UID-only filenames to the stable identity filename when encountered.
      const saved = this.save({ ...credential, path: canonicalPath, enrollmentEpoch: existing.enrollmentEpoch }, importedFrom)
      if (existing.path !== canonicalPath) {
        try { unlinkSync(existing.path) } catch { /* best effort */ }
      }
      return saved
    }
    return this.save({
      ...credential,
      path: canonicalPath,
      enrollmentEpoch: credential.enrollmentEpoch ?? randomBytes(16).toString("hex"),
    }, importedFrom)
  }

  remove(accountId: string): boolean {
    const credential = this.list().find((item) => stableAccountIdentity(item) === accountId)
    if (!credential) return false
    // Remove only the exact enrolled account file selected by stable identity.
    try {
      unlinkSync(credential.path)
      return true
    } catch {
      return false
    }
  }
}

/** OAuth realm configuration. */
export type WorkBuddyOAuthRealm = "global" | "cn"

export function oauthBackend(realm: WorkBuddyOAuthRealm): string {
  return realm === "cn" ? "https://copilot.tencent.com" : "https://www.workbuddy.ai"
}

function envelopeData(body: any): any {
  return body?.data ?? body
}

function setCookies(target: Map<string, string>, response: Response) {
  const values = typeof (response.headers as any).getSetCookie === "function"
    ? (response.headers as any).getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean)
  for (const raw of values) {
    const pair = String(raw).split(";", 1)[0]
    const index = pair.indexOf("=")
    if (index > 0) target.set(pair.slice(0, index), pair.slice(index + 1))
  }
}

function cookieHeader(cookies: Map<string, string>): string {
  return [...cookies.entries()].map(([key, value]) => `${key}=${value}`).join("; ")
}

type OAuthFlow = {
  realm: WorkBuddyOAuthRealm
  state: string
  url: string
  cookies: Map<string, string>
  expiresAt: number
}

const oauthFlows = new Map<string, OAuthFlow>()

/**
 * Start Tencent's normal OAuth flow. No account is created; the user must
 * authorize in the returned browser URL. Each flow has isolated cookies.
 */
export async function startWorkBuddyOAuth(realm: WorkBuddyOAuthRealm = "global"): Promise<{ url: string; state: string; expiresAt: number }> {
  const cookies = new Map<string, string>()
  const base = oauthBackend(realm)
  const origin = realm === "cn" ? "https://www.codebuddy.cn" : "https://www.workbuddy.ai"
  const response = await fetch(`${base}/v2/plugin/auth/state?platform=CLI`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
      "X-Requested-With": "XMLHttpRequest",
      Origin: origin,
      Referer: `${origin}/`,
      "User-Agent": workBuddyUserAgent(),
      ...workBuddyClientHeaders(),
    },
    body: "{}",
  })
  setCookies(cookies, response)
  const body = await response.json().catch(() => ({}))
  if (!response.ok || body?.code && body.code !== 0) throw new Error(`WorkBuddy OAuth state failed (${response.status})`)
  const data = envelopeData(body)
  const state = String(data?.state ?? "")
  const url = String(data?.authUrl ?? data?.url ?? "")
  if (!state || !url) throw new Error("WorkBuddy OAuth response omitted state or auth URL")
  const expiresAt = Date.now() + 5 * 60_000
  oauthFlows.set(state, { realm, state, url, cookies, expiresAt })
  return { url, state, expiresAt }
}

/** Poll one OAuth flow once; the host/UI should call this until it succeeds. */
export async function pollWorkBuddyOAuth(state: string, vault: AccountVault): Promise<
  | { status: "pending"; message: string }
  | { status: "success"; credential: Credential }
> {
  const flow = oauthFlows.get(state)
  if (!flow || Date.now() >= flow.expiresAt) {
    oauthFlows.delete(state)
    throw new Error("WorkBuddy OAuth flow expired; start it again")
  }
  const base = oauthBackend(flow.realm)
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": workBuddyUserAgent(),
    ...workBuddyClientHeaders(),
  }
  const cookie = cookieHeader(flow.cookies)
  if (cookie) headers.Cookie = cookie
  const response = await fetch(`${base}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, { headers })
  setCookies(flow.cookies, response)
  const body = await response.json().catch(() => ({}))
  const code = body?.code
  if (!response.ok && response.status >= 500) throw new Error(`WorkBuddy OAuth token poll failed (${response.status})`)
  if (code && code !== 0) return { status: "pending", message: body?.msg ?? "waiting for login" }
  const token = envelopeData(body)
  if (!token?.accessToken) return { status: "pending", message: "waiting for login" }

  let account: any = {}
  const accountResponse = await fetch(`${base}/v2/plugin/login/account?state=${encodeURIComponent(state)}`, {
    headers: { ...headers, Authorization: `Bearer ${token.accessToken}` },
  })
  const accountBody = await accountResponse.json().catch(() => ({}))
  if (accountResponse.ok && (!accountBody?.code || accountBody.code === 0)) account = envelopeData(accountBody) ?? {}

  const credential: Credential = {
    path: "",
    accessToken: String(token.accessToken),
    refreshToken: String(token.refreshToken ?? ""),
    domain: String(token.domain ?? (flow.realm === "cn" ? "www.codebuddy.cn" : "www.workbuddy.ai")),
    uid: String(account.uid ?? token.uid ?? ""),
    enterpriseId: String(account.enterpriseId ?? token.enterpriseId ?? ""),
    expiresAt: Date.now() + (Number(token.expiresIn) || 3600) * 1000,
    nickname: String(account.nickname ?? token.nickname ?? ""),
    enrollmentEpoch: randomBytes(16).toString("hex"),
  }
  if (!credential.uid) throw new Error("WorkBuddy OAuth completed without Tencent UID")
  const saved = vault.save(credential)
  oauthFlows.delete(state)
  return { status: "success", credential: saved }
}

/**
 * Discovers all enrolled accounts plus the currently active desktop login.
 * Desktop import is additive and never replaces an enrolled credential unless
 * the user explicitly calls importCurrentDesktopAccount(). This prevents a
 * stale or switched `.info` file from overwriting a refreshed vault token.
 */
export class AccountRegistry {
  private readonly explicitFiles?: string[]
  private readonly persistenceDir: string
  readonly vault: AccountVault
  private accountsById = new Map<string, WorkBuddyAccount>()
  private lastScan: string[] = []

  constructor(options: AccountRegistryOptions = {}) {
    this.explicitFiles = options.authFiles
    this.persistenceDir = options.persistenceDir ?? join(tmpdir(), "opencode-workbuddy-accounts")
    this.vault = options.vault ?? new AccountVault()
    mkdirSync(this.persistenceDir, { recursive: true })
  }

  private accountFrom(credential: Credential, source: WorkBuddyAccount["source"], mtime: number): WorkBuddyAccount {
    const id = stableAccountIdentity(credential)
    const prior = this.accountsById.get(id)
    if (prior) {
      // Vault credentials are authoritative and long-lived. A registry scan
      // must not replace the object captured by an active transport; refreshes
      // mutate this object and persist it to the vault instead.
      if (prior.source === "vault") return prior
      Object.assign(prior.credential, credential)
      prior.authPath = credential.path
      prior.uid = credential.uid
      prior.nickname = credential.nickname
      prior.realm = credential.domain
      prior.mtime = mtime
      prior.source = source
      return prior
    }
    return {
      id,
      uid: credential.uid,
      nickname: credential.nickname,
      realm: credential.domain,
      authPath: credential.path,
      credential,
      governor: new WorkBuddyEntitlementGovernor({ persistenceFile: persistenceFile(this.persistenceDir, id) }),
      mtime,
      source,
    }
  }

  discover(): WorkBuddyAccount[] {
    const next = new Map<string, WorkBuddyAccount>()

    // Vault is authoritative. Refreshes and OAuth-enrolled accounts survive
    // official desktop sign-out/account switching.
    for (const credential of this.vault.list()) {
      const id = stableAccountIdentity(credential)
      const prior = this.accountsById.get(id)
      const account = this.accountFrom(credential, "vault", prior?.mtime ?? 0)
      next.set(id, account)
    }

    // Import current desktop login additively if it is not already enrolled.
    const paths = candidateFiles(this.explicitFiles)
    this.lastScan = paths
    const desktopCandidates: Array<{ path: string; credential: Credential; mtime: number }> = []
    for (const path of paths) {
      const credential = parseCredentialFile(path)
      if (!credential || !credential.uid) continue
      let mtime = 0
      try { mtime = statSync(path).mtimeMs } catch { /* best effort */ }
      desktopCandidates.push({ path, credential, mtime })
    }
    // If a test harness or future desktop build exposes duplicate .info files,
    // import the newest copy first; the vault still remains authoritative after
    // this one-time import.
    desktopCandidates.sort((a, b) => b.mtime - a.mtime)
    for (const candidate of desktopCandidates) {
      const id = stableAccountIdentity(candidate.credential)
      if (next.has(id)) continue
      const enrolled = this.vault.importCredential(candidate.credential, candidate.path)
      next.set(id, this.accountFrom(enrolled, "desktop-import", candidate.mtime))
    }

    this.accountsById = next
    return [...next.values()]
  }

  /** Explicitly import the currently authenticated desktop identity. */
  importCurrentDesktopAccount(path?: string): WorkBuddyAccount {
    const source = path ?? candidateFiles(this.explicitFiles)[0]
    if (!source) throw new Error("No current WorkBuddy desktop .info login found")
    const credential = parseCredentialFile(source)
    if (!credential) throw new Error("Current WorkBuddy desktop credential is unreadable or uses a protected token format. Authorize this account directly using Add WorkBuddy account (OAuth) instead of importing the desktop file.")
    if (!credential.uid) throw new Error("Current WorkBuddy desktop credential has no Tencent UID")
    const saved = this.vault.importCredential(credential, source)
    const account = this.accountFrom(saved, "desktop-import", Date.now())
    // accountFrom intentionally preserves the object captured by live
    // transports. If this identity was already vault-backed, update that same
    // object rather than leaving memory on the stale pre-import token.
    Object.assign(account.credential, saved)
    account.authPath = saved.path
    this.accountsById.set(account.id, account)
    // An explicit user import is a deliberate re-authorization: previously
    // learned account blocks (dead token, auth_forbidden quarantine) must not
    // survive it.
    account.governor.recordCredentialReplacement()
    return account
  }

  /**
   * Heal a dead vault credential from a fresher desktop login with the SAME
   * stable identity.
   *
   * The vault stays authoritative for healthy accounts (a switched desktop
   * `.info` never overwrites a working vault token — see `discover()`), but
   * when the vault token for the CURRENT desktop login is dead and the
   * desktop holds a different, fresher token for that same identity, keeping
   * the stale copy is just failure persistence. This adopts the desktop token
   * pair for that one account only: it never creates accounts (additive
   * desktop import in `discover()` already covers new identities) and never
   * mints a new enrollment epoch (a heal is not a re-enrollment, so a learned
   * QUOTA_EXHAUSTED survives it). Returns true when a heal happened.
   */
  tryHealFromDesktop(account: WorkBuddyAccount): boolean {
    for (const path of candidateFiles(this.explicitFiles)) {
      const credential = parseCredentialFile(path)
      if (!credential || !credential.uid) continue
      if (stableAccountIdentity(credential) !== account.id) continue
      if (credential.accessToken === account.credential.accessToken) return false
      const saved = this.vault.importCredential(credential, path)
      // Preserve object identity for transports that already captured the
      // credential reference during a concurrent generation.
      Object.assign(account.credential, saved)
      account.authPath = saved.path
      account.source = "vault"
      account.governor.recordCredentialReplacement()
      this.accountsById.set(account.id, account)
      return true
    }
    return false
  }

  /** Add one OAuth-enrolled credential; explicit re-enrollment creates a new epoch. */
  enrollCredential(credential: Credential): WorkBuddyAccount {
    if (!credential.uid) throw new Error("WorkBuddy enrollment requires Tencent UID")
    const existing = this.vault.list().find((item) => stableAccountIdentity(item) === stableAccountIdentity(credential))
    const saved = this.vault.save({
      ...credential,
      path: existing?.path ?? credential.path,
      enrollmentEpoch: credential.enrollmentEpoch ?? randomBytes(16).toString("hex"),
    })
    const account = this.accountFrom(saved, "vault", Date.now())
    Object.assign(account.credential, saved)
    account.authPath = saved.path
    account.source = "vault"
    // Explicit re-enrollment is a deliberate re-authorization: previously
    // learned account blocks (dead token, auth_forbidden quarantine) must not
    // survive it.
    account.governor.recordCredentialReplacement()
    this.accountsById.set(account.id, account)
    return account
  }

  /** Persist only this account's latest token pair/expiry. */
  persistCredential(account: WorkBuddyAccount) {
    const saved = account.source === "vault"
      ? this.vault.save(account.credential)
      : this.vault.importCredential(account.credential, account.authPath)
    // Preserve object identity for transports that already captured the
    // credential reference during a concurrent generation.
    Object.assign(account.credential, saved)
    account.authPath = saved.path
    account.source = "vault"
  }

  all(): WorkBuddyAccount[] { return this.discover() }

  get(id: string): WorkBuddyAccount | undefined {
    this.discover()
    return this.accountsById.get(id)
  }

  remove(id: string): boolean {
    const account = this.get(id)
    if (!account) return false
    const removed = this.vault.remove(id)
    if (removed) this.accountsById.delete(id)
    return removed
  }

  scanned(): string[] { return [...this.lastScan] }

  snapshot() {
    return this.all().map((account) => ({
      id: account.id,
      uid: account.uid,
      nickname: account.nickname,
      realm: account.realm,
      authPath: account.authPath,
      source: account.source,
    }))
  }
}

/** Bootstrap-free check for whether any WorkBuddy accounts are enrolled in the vault or desktop. */
export function hasWorkBuddyAccounts(): boolean {
  try {
    return new AccountRegistry().all().length > 0
  } catch {
    return false
  }
}

type RouterOptions = { registry: AccountRegistry }

/** Bare-model WorkBuddy account-routing policies. Explicit pins are not policies. */
export type AccountRoutingStrategy = "adaptive" | "round-robin"

export const DEFAULT_ACCOUNT_ROUTING_STRATEGY: AccountRoutingStrategy = "adaptive"

export function normalizeAccountRoutingStrategy(value: unknown): AccountRoutingStrategy | undefined {
  return value === "adaptive" || value === "round-robin" ? value : undefined
}

/**
 * Read the strategy from a persisted route intent. Legacy `auto` records are
 * decoded to `strategy` by Schema, but accept the old discriminator here as a
 * defensive boundary for already-hydrated SDK messages.
 */
export function strategyFromRouteIntent(
  intent: { kind: string; strategy?: string } | undefined,
): AccountRoutingStrategy | undefined {
  if (intent?.kind !== "strategy" && intent?.kind !== "auto") return undefined
  return normalizeAccountRoutingStrategy(intent.strategy) ?? DEFAULT_ACCOUNT_ROUTING_STRATEGY
}

export type AccountSelection = {
  account: WorkBuddyAccount
  bound: boolean
  reason: "explicit" | "affinity" | "automatic"
}

export type AccountRouteGenerationOptions = {
  priority: number
  requestId: string
  requestedModel: string
  session: string
  explicitAccountId?: string
  strategy?: AccountRoutingStrategy
  signal?: AbortSignal
  isExpired: (account: WorkBuddyAccount) => boolean
  refresh: (account: WorkBuddyAccount) => Promise<RefreshResult>
  transport: (account: WorkBuddyAccount) => Promise<Response>
}

export type AccountRouteGenerationResult =
  | {
      kind: "response"
      selection: AccountSelection
      generation: RunGenerationResult
      refreshAttempted: boolean
      attemptedAccountIds: string[]
    }
  | {
      kind: "admission"
      selection: AccountSelection
      error: AdmissionError
      refreshAttempted: boolean
      attemptedAccountIds: string[]
    }
  | {
      kind: "unavailable"
      attemptedAccountIds: string[]
    }

const HEALTH_RANK: Record<EntitlementState, number> = {
  READY: 0,
  UPSTREAM_DEGRADED: 1,
  TRANSIENT_COOLDOWN: 2,
  WINDOW_LIMITED: 3,
  AUTH_INVALID: 4,
  QUOTA_EXHAUSTED: 5,
  ACCOUNT_FORBIDDEN: 6,
}

type RankedAccount = {
  account: WorkBuddyAccount
  health: number
  /** 0 = known funded, 1 = unknown balance, 2 = known zero. */
  creditClass: number
  credits: number
  load: number
}

function rankAccount(account: WorkBuddyAccount): RankedAccount {
  const metrics = account.governor.metrics()
  const remaining = metrics.packageCreditsRemaining
  const creditClass = remaining === null || remaining === undefined ? 1 : remaining > 0 ? 0 : 2
  return {
    account,
    health: HEALTH_RANK[metrics.state] ?? HEALTH_RANK.AUTH_INVALID,
    creditClass,
    credits: typeof remaining === "number" && remaining > 0 ? remaining : 0,
    // Non-READY accounts carry an effective penalty so a healthy peer wins the
    // ranking before raw in-flight load is considered.
    load: metrics.active + metrics.queued + (metrics.state === "READY" ? 0 : 1000),
  }
}

/**
 * Adaptive chooses the healthiest eligible account, then the most credit
 * headroom, then the least live load. Governor health always outranks credit
 * state; within the same health class, known-funded accounts beat unknown
 * balances, which beat known-zero accounts (a known-zero account is still
 * usable when it is the only candidate because the cached balance can be
 * stale). The final account-id tiebreak keeps selection deterministic across
 * discovery order changes.
 */
function rankAdaptive(accounts: WorkBuddyAccount[]): WorkBuddyAccount | undefined {
  // Rank the complete eligible pool. Restricting to known-funded accounts
  // first would let a busy funded account outrank an idle healthier account,
  // inverting the documented health-first priority.
  const ranked = accounts.map(rankAccount)
  ranked.sort(
    (left, right) =>
      left.health - right.health ||
      left.creditClass - right.creditClass ||
      right.credits - left.credits ||
      left.load - right.load ||
      left.account.id.localeCompare(right.account.id),
  )
  return ranked[0]?.account
}

/**
 * Round Robin advances to the account after the durable cursor in stable
 * account-id order. A cursor that is no longer eligible starts the rotation
 * from the first eligible account, and healthy bindings are handled by the
 * affinity path before this runs.
 */
function rotateEligible(
  accounts: WorkBuddyAccount[],
  cursor: string | undefined,
): WorkBuddyAccount | undefined {
  if (accounts.length === 0) return undefined
  const ordered = [...accounts].sort((left, right) => left.id.localeCompare(right.id))
  const current = cursor === undefined ? -1 : ordered.findIndex((account) => account.id === cursor)
  return ordered[(current + 1) % ordered.length] ?? ordered[0]
}

/**
 * Session-level account router.
 *
 * Automatic routing keeps session affinity while the selected account remains
 * eligible. A durable account/model failure may break that affinity and rotate
 * to another eligible account. An explicit account choice (an account-qualified
 * model id, or `X-WorkBuddy-Account`) rebinds it — that is deliberate user
 * intent and is never silently substituted.
 *
 * Bare-model requests may carry an `Adaptive` or `Round Robin` strategy from
 * the model picker. The strategy only changes how a fresh automatic binding is
 * chosen; a healthy existing binding stays sticky, and an explicit pin always
 * wins. Choosing a strategy releases a previous manual pin so the selected
 * policy can take effect.
 */
export class AccountRouter {
  private readonly registry: AccountRegistry
  private bindings = new Map<string, string>()
  /** Sessions whose current binding came from an explicit account pin. */
  private explicitPins = new Set<string>()
  /** Last explicitly selected strategy per session (absent means Adaptive). */
  private strategies = new Map<string, AccountRoutingStrategy>()
  /**
   * Process-durable Round Robin cursor. It names the last account the router
   * assigned, so the next fresh affinity starts at the following eligible
   * account. Healthy Session bindings still win over cursor rotation.
   */
  private roundRobinCursor: string | undefined

  constructor(options: RouterOptions) { this.registry = options.registry }

  bind(session: string, accountId: string): WorkBuddyAccount | undefined {
    const account = this.registry.get(accountId)
    if (!account) return undefined
    this.bindings.set(session, account.id)
    return account
  }

  /**
   * Remove affinity, optionally only when it still points at the account the
   * caller observed. The compare-and-delete form matters when two logical
   * generations fail/rotate concurrently: an older failure must not erase a
   * newer successful binding.
   */
  unbind(session: string, expectedAccountId?: string): boolean {
    if (expectedAccountId !== undefined && this.bindings.get(session) !== expectedAccountId) return false
    this.explicitPins.delete(session)
    return this.bindings.delete(session)
  }
  binding(session: string): string | undefined { return this.bindings.get(session) }

  /**
   * A newly selected strategy releases a previous manual pin so the strategy
   * actually takes effect. An unchanged strategy keeps a healthy automatic
   * binding sticky. Omitting the strategy (maintenance turns, older clients)
   * never releases affinity.
   */
  private applyStrategy(session: string, strategy: AccountRoutingStrategy | undefined) {
    if (strategy === undefined) return
    const previous = this.strategies.get(session)
    this.strategies.set(session, strategy)
    if (this.explicitPins.has(session) || (previous !== undefined && previous !== strategy)) {
      this.unbind(session)
    }
  }

  select(
    session: string,
    requestedModel: string,
    explicitAccountId?: string,
    excludedAccountIds?: ReadonlySet<string>,
    strategy?: AccountRoutingStrategy,
  ): AccountSelection | undefined {
    const accounts = this.registry.all()
    return this.selectFrom(accounts, session, requestedModel, explicitAccountId, excludedAccountIds, strategy)
  }

  private selectFrom(
    accounts: WorkBuddyAccount[],
    session: string,
    requestedModel: string,
    explicitAccountId?: string,
    excludedAccountIds?: ReadonlySet<string>,
    strategy?: AccountRoutingStrategy,
  ): AccountSelection | undefined {

    this.applyStrategy(session, strategy)
    // Omitted intent means the session keeps its selected policy; a new
    // session follows Adaptive, which is also the provider-default semantics.
    const effectiveStrategy = strategy ?? this.strategies.get(session) ?? DEFAULT_ACCOUNT_ROUTING_STRATEGY

    // Explicit user intent is checked FIRST and rebinds the session.
    //
    // Session affinity exists to stop *automatic* account hopping — a session
    // must not silently drift from A to B because A hit a rate limit. It was
    // never meant to override the user picking a different account in the model
    // selector. Checking affinity first made every account-qualified model id
    // (`hy4-preview@wb-...`) a no-op once the session was already bound, so
    // selecting account B kept serving account A (and A's rate limit).
    if (explicitAccountId) {
      const account = accounts.find((item) => item.id === explicitAccountId)
      if (!account) return undefined
      this.bindings.set(session, account.id)
      this.explicitPins.add(session)
      this.roundRobinCursor = account.id
      return { account, bound: true, reason: "explicit" }
    }

    // Only fall back to affinity when the user did not name an account.
    const existing = this.bindings.get(session)
    if (existing) {
      if (excludedAccountIds?.has(existing)) {
        this.unbind(session, existing)
      } else {
        const account = accounts.find((item) => item.id === existing)
        if (!account) return undefined
        // Auto-rotate on 429: if the bound account is blocked for this model
        // (would hit a window/cooldown/quota admission failure), break affinity
        // so the session can pool-rotate to an eligible account instead of
        // staying stuck on the failing one.
        const now = Date.now()
        const metrics = account.governor.metrics()
        // A known-zero package balance blocks EVERY model on this account, not
        // just paid ones: Tencent's server runs its own balance check before
        // every generation regardless of a model's published rate, so a
        // 0-credit account 402s even on a nominally free promotional model.
        // AUTH_INVALID and ACCOUNT_FORBIDDEN break affinity the same way: a
        // session pinned to a dead token or to a Tencent-restricted account
        // would otherwise fail every turn while healthy accounts sit in the
        // pool unused.
        const blocked = metrics.state === "QUOTA_EXHAUSTED" ||
                        metrics.state === "AUTH_INVALID" ||
                        metrics.state === "ACCOUNT_FORBIDDEN" ||
                        !account.governor.canAdmitModel(requestedModel, now) ||
                        !!(metrics.cooldownUntil && now < metrics.cooldownUntil) ||
                        !account.governor.hasKnownCredits()
        if (blocked) {
          this.unbind(session, account.id)
        } else {
          return { account, bound: true, reason: "affinity" }
        }
      }
    }

    const eligible = accounts.filter((account) => {
      if (excludedAccountIds?.has(account.id)) return false
      const state = account.governor.metrics().state as EntitlementState
      // ACCOUNT_FORBIDDEN is excluded outright rather than kept as a
      // fallback: a generation would be rejected at admission anyway, and
      // the caller surfaces an all-forbidden pool as its own diagnosis.
      if (state === "QUOTA_EXHAUSTED" || state === "ACCOUNT_FORBIDDEN") return false
      if (!account.governor.canAdmitModel(requestedModel)) return false
      if (account.catalog && !account.catalog.ids.has(requestedModel)) return false
      return true
    })
    if (!eligible.length) return undefined
    // Prefer accounts whose vault token is not known-dead; a 0-credit account is
    // deprioritized rather than excluded outright, because the cached balance
    // (pushed opportunistically by the quota adapter, see
    // `WorkBuddyEntitlementGovernor.setPackageCredits`) can be stale — trying
    // it is still better than a hard "no eligible account" failure when it's
    // the only option.
    //
    // AUTH_INVALID follows the same prefer-not-exclude rule one level
    // stronger: dead-auth accounts are skipped while ANY healthy account
    // exists, but remain the fallback pool when every account is invalid —
    // otherwise a single-account user with a transient 401 would get "no
    // eligible account" instead of a refresh-and-retry that could heal them.
    const healthy = eligible.filter((account) => account.governor.metrics().state !== "AUTH_INVALID")
    const authFallback = healthy.length > 0 ? healthy : eligible

    // Round Robin rotates across every healthy/model-eligible account so fresh
    // session affinities spread instead of concentrating on the best-ranked
    // account. Adaptive ranks the complete eligible pool by governor health,
    // then credit headroom/class, then live load. Both use account id as the
    // final deterministic tiebreak.
    const account = effectiveStrategy === "round-robin"
      ? rotateEligible(authFallback, this.roundRobinCursor)
      : rankAdaptive(authFallback)
    if (!account) return undefined

    this.roundRobinCursor = account.id
    this.bindings.set(session, account.id)
    this.explicitPins.delete(session)
    return { account, bound: true, reason: "automatic" }
  }

  /**
   * Execute one logical WorkBuddy generation across the account pool.
   *
   * The governor remains the authoritative owner of per-account admission,
   * refresh/retry, and failure learning. This router owns the *cross-account*
   * retry boundary because it alone knows explicit-vs-automatic intent,
   * session affinity, model eligibility, and the remaining candidate pool.
   * Each account can be selected at most once for this logical request.
   */
  async runGeneration(options: AccountRouteGenerationOptions): Promise<AccountRouteGenerationResult> {
    // Discovery reads the vault and desktop auth files. One logical request
    // takes one snapshot, then retries against these same governor-backed
    // account objects so failover is event-driven rather than I/O-driven.
    const accounts = this.registry.all()
    const attempted = new Set<string>()
    let selection = this.selectFrom(
      accounts,
      options.session,
      options.requestedModel,
      options.explicitAccountId,
      attempted,
      options.strategy,
    )
    if (!selection) return { kind: "unavailable", attemptedAccountIds: [] }

    for (;;) {
      const account = selection.account
      let refreshAttempted = false

      if (options.signal?.aborted) {
        return {
          kind: "admission",
          selection,
          error: new AdmissionError(499, 0, "generation canceled before account attempt", "cancel"),
          refreshAttempted,
          attemptedAccountIds: [...attempted],
        }
      }

      attempted.add(account.id)
      try {
        const generation = await account.governor.runGeneration({
          priority: options.priority,
          genKey: `${account.id}:${options.requestId}`,
          model: options.requestedModel,
          session: options.session,
          isExpired: () => options.isExpired(account),
          refresh: () => {
            refreshAttempted = true
            return options.refresh(account)
          },
          transport: () => options.transport(account),
          signal: options.signal,
          enrollmentEpoch: account.credential.enrollmentEpoch,
        })

        // The governor reports what THIS physical generation learned. Do not
        // reconstruct causality from its ambient state: an account that began
        // the attempt AUTH_INVALID can still produce a request-scoped 4xx that
        // must not be silently replayed on another account.
        const accountScopedFailure = !generation.res.ok && generation.routeFailure !== null

        if (selection.reason === "explicit" || !accountScopedFailure) {
          return {
            kind: "response",
            selection,
            generation,
            refreshAttempted,
            attemptedAccountIds: [...attempted],
          }
        }

        // The failing governor has already learned the durable account/model
        // state. Break only the affinity we observed, then pick a genuinely
        // eligible account that has not been tried by this logical request.
        this.unbind(options.session, account.id)

        if (options.signal?.aborted) {
          generation.lease.release()
          await generation.res.body?.cancel().catch(() => undefined)
          return {
            kind: "admission",
            selection,
            error: new AdmissionError(499, 0, "generation canceled after account failure", "cancel"),
            refreshAttempted,
            attemptedAccountIds: [...attempted],
          }
        }

        const next = this.selectFrom(
          accounts,
          options.session,
          options.requestedModel,
          undefined,
          attempted,
          options.strategy,
        )
        if (!next) {
          generation.lease.release()
          await generation.res.body?.cancel().catch(() => undefined)
          return {
            kind: "unavailable",
            attemptedAccountIds: [...attempted],
          }
        }

        // We are intentionally discarding this terminal account-scoped
        // response. Release/cancel it before issuing the next physical attempt.
        generation.lease.release()
        await generation.res.body?.cancel().catch(() => undefined)
        selection = next
      } catch (error) {
        if (!(error instanceof AdmissionError)) throw error

        const accountScopedAdmission =
          error.kind === "forbidden" || error.kind === "quota" || error.kind === "window" || error.kind === "auth"
        if (selection.reason === "explicit" || !accountScopedAdmission || options.signal?.aborted) {
          return {
            kind: "admission",
            selection,
            error,
            refreshAttempted,
            attemptedAccountIds: [...attempted],
          }
        }

        this.unbind(options.session, account.id)
        const next = this.selectFrom(
          accounts,
          options.session,
          options.requestedModel,
          undefined,
          attempted,
          options.strategy,
        )
        if (!next) {
          return {
            kind: "unavailable",
            attemptedAccountIds: [...attempted],
          }
        }
        selection = next
      }
    }
  }

  bindingsSnapshot() { return [...this.bindings.entries()].map(([session, account]) => ({ session, account })) }
}
