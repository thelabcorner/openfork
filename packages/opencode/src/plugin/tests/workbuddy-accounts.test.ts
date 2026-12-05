import { describe, it, expect, test } from "bun:test"
import {
  accountLabels,
  AccountRouter,
  DEFAULT_ACCOUNT_ROUTING_STRATEGY,
  normalizeAccountRoutingStrategy,
  stableAccountIdentity,
  strategyFromRouteIntent,
  workBuddyProviderAccounts,
  type WorkBuddyAccount,
} from "../workbuddy-accounts"
import { WorkBuddyEntitlementGovernor, type EntitlementState } from "../workbuddy-governor"
import type { AccountRegistry } from "../workbuddy-accounts"

function fakeAccount(
  id: string,
  nickname: string,
  opts?: { uid?: string; state?: EntitlementState; load?: number; credits?: number | null },
): WorkBuddyAccount {
  const state = opts?.state ?? "READY"
  const load = opts?.load ?? 0
  const credits = opts?.credits === undefined ? null : opts.credits
  return {
    id,
    uid: opts?.uid ?? id,
    nickname,
    realm: "www.workbuddy.ai",
    authPath: `/tmp/${id}.json`,
    credential: {
      path: `/tmp/${id}.json`,
      accessToken: "access",
      refreshToken: "refresh",
      domain: "www.workbuddy.ai",
      uid: opts?.uid ?? id,
      enterpriseId: "",
      expiresAt: 0,
      nickname,
    },
    governor: {
      metrics: () => ({ state, active: load, queued: 0, cooldownUntil: 0, packageCreditsRemaining: credits }),
      canAdmitModel: () => state !== "WINDOW_LIMITED",
      hasKnownCredits: () => credits === null || credits > 0,
    } as unknown as WorkBuddyEntitlementGovernor,
    mtime: 0,
    source: "vault",
  }
}

function fakeRegistry(accounts: WorkBuddyAccount[]): AccountRegistry {
  return {
    all: () => accounts,
    get: (id: string) => accounts.find((account) => account.id === id),
  } as unknown as AccountRegistry
}

const MODEL = "hy4-preview"

describe("workBuddyProviderAccounts", () => {
  it("publishes stable ids, display labels, and exact human aliases from the same account source", () => {
    const accounts = [
      { id: "wb-account-0001", uid: "uid-a", nickname: "team" },
      { id: "wb-account-0002", uid: "uid-b", nickname: "team" },
      { id: "wb-account-0003", uid: "uid-c", nickname: "  " },
    ]

    expect(workBuddyProviderAccounts(accounts)).toEqual([
      {
        id: "wb-account-0001",
        label: "team #0001",
        aliases: ["team", "uid-a"],
      },
      {
        id: "wb-account-0002",
        label: "team #0002",
        aliases: ["team", "uid-b"],
      },
      {
        id: "wb-account-0003",
        label: "uid-c",
        aliases: ["uid-c"],
      },
    ])
  })
})

describe("AccountRouter.select", () => {
  it("binds the session on the first automatic selection", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a]) })
    const selection = router.select("ses_1", MODEL)
    expect(selection?.account.id).toBe("wb-aaa-0001")
    expect(selection?.reason).toBe("automatic")
    expect(router.binding("ses_1")).toBe("wb-aaa-0001")
  })

  it("honours an explicit account selection on an unbound session", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a, b]) })
    const selection = router.select("ses_1", MODEL, "wb-bbb-0002")
    expect(selection?.account.id).toBe("wb-bbb-0002")
    expect(selection?.reason).toBe("explicit")
  })

  // Regression: affinity used to be checked before the explicit account id, so
  // picking an account-qualified model (`hy4-preview@wb-bbb-0002`) in a session
  // already bound to A silently kept serving A — including A's rate limit.
  it("explicit selection rebinds an already-bound session", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a, b]) })

    router.bind("ses_1", a.id)
    expect(router.select("ses_1", MODEL)?.account.id).toBe("wb-aaa-0001")

    const switched = router.select("ses_1", MODEL, "wb-bbb-0002")
    expect(switched?.account.id).toBe("wb-bbb-0002")
    expect(switched?.reason).toBe("explicit")
    expect(router.binding("ses_1")).toBe("wb-bbb-0002")
  })

  it("keeps the rebound account for later unqualified requests", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a, b]) })

    router.bind("ses_1", a.id)
    router.select("ses_1", MODEL, b.id)

    // The plain (non account-qualified) model id must now resolve to B.
    const followUp = router.select("ses_1", MODEL)
    expect(followUp?.account.id).toBe("wb-bbb-0002")
    expect(followUp?.reason).toBe("affinity")
  })

  it("can switch back to the original account", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a, b]) })

    router.bind("ses_1", a.id)
    router.select("ses_1", MODEL, b.id)
    const back = router.select("ses_1", MODEL, a.id)
    expect(back?.account.id).toBe("wb-aaa-0001")
    expect(router.binding("ses_1")).toBe("wb-aaa-0001")
  })

  it("does not let automatic routing override an existing binding", () => {
    const healthy = fakeAccount("wb-aaa-0001", "a@example.com", { state: "READY" })
    const limited = fakeAccount("wb-zzz-0009", "z@example.com", { state: "WINDOW_LIMITED" })
    const router = new AccountRouter({ registry: fakeRegistry([healthy, limited]) })

    // Automatic selection alone would prefer the healthy account.
    expect(router.select("ses_2", MODEL)?.account.id).toBe("wb-aaa-0001")

    // A healthy session pinned to a healthy account stays pinned — affinity
    // prevents automatic hopping when the bound account is still eligible.
    const healthyPinned = fakeAccount("wb-aaa-0001", "a@example.com", { state: "READY" })
    const otherHealthy = fakeAccount("wb-bbb-0002", "b@example.com", { state: "READY" })
    const router2 = new AccountRouter({ registry: fakeRegistry([healthyPinned, otherHealthy]) })
    router2.bind("ses_1", healthyPinned.id)
    const pinned = router2.select("ses_1", MODEL)
    expect(pinned?.account.id).toBe("wb-aaa-0001")
    expect(pinned?.reason).toBe("affinity")
  })

  it("auto-rotates a blocked pinned session to a healthy account", () => {
    const healthy = fakeAccount("wb-aaa-0001", "a@example.com", { state: "READY" })
    const limited = fakeAccount("wb-zzz-0009", "z@example.com", { state: "WINDOW_LIMITED" })
    const router = new AccountRouter({ registry: fakeRegistry([healthy, limited]) })
    router.bind("ses_1", limited.id)
    const rotated = router.select("ses_1", MODEL)
    // Blocked pinned sessions break affinity so the session can pool-rotate
    // to an eligible account instead of staying stuck on the failing one.
    expect(rotated?.account.id).toBe("wb-aaa-0001")
    expect(rotated?.reason).toBe("automatic")
  })

  it("lets an explicit selection land on a rate-limited account", () => {
    const ready = fakeAccount("wb-aaa-0001", "a@example.com", { state: "READY" })
    const limited = fakeAccount("wb-zzz-0009", "z@example.com", { state: "WINDOW_LIMITED" })
    const router = new AccountRouter({ registry: fakeRegistry([ready, limited]) })

    router.bind("ses_1", ready.id)
    // The user picked the limited account on purpose; the governor owns the
    // rejection, the router must not silently substitute a different account.
    const selection = router.select("ses_1", MODEL, limited.id)
    expect(selection?.account.id).toBe("wb-zzz-0009")
    expect(selection?.reason).toBe("explicit")
  })

  it("never substitutes a healthy account for an explicitly selected forbidden account", () => {
    const ready = fakeAccount("wb-aaa-0001", "a@example.com", { state: "READY" })
    const forbidden = fakeAccount("wb-bad-0009", "restricted@example.com", { state: "ACCOUNT_FORBIDDEN" })
    const router = new AccountRouter({ registry: fakeRegistry([ready, forbidden]) })

    const selection = router.select("ses_1", MODEL, forbidden.id)

    // Explicit provider-account authority is exact. The provider/governor may
    // reject this account, but routing must never turn that rejection into
    // provider roulette by silently moving the request onto another account.
    expect(selection?.account.id).toBe(forbidden.id)
    expect(selection?.reason).toBe("explicit")
    expect(router.binding("ses_1")).toBe(forbidden.id)
  })

  it("returns undefined for an unknown explicit account id", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a]) })
    expect(router.select("ses_1", MODEL, "wb-nope-9999")).toBeUndefined()
    expect(router.binding("ses_1")).toBeUndefined()
  })

  it("keeps bindings independent per session", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a, b]) })

    router.bind("ses_1", a.id)
    router.bind("ses_2", b.id)
    router.select("ses_1", MODEL, b.id)

    expect(router.binding("ses_1")).toBe("wb-bbb-0002")
    expect(router.binding("ses_2")).toBe("wb-bbb-0002")
  })
})

describe("account routing strategy parsing", () => {
  test("only Adaptive and Round Robin are accepted", () => {
    expect(normalizeAccountRoutingStrategy("adaptive")).toBe("adaptive")
    expect(normalizeAccountRoutingStrategy("round-robin")).toBe("round-robin")
    for (const invalid of [undefined, null, "", "auto", "sticky", "headroom", "spread", "round_robin"]) {
      expect(normalizeAccountRoutingStrategy(invalid)).toBeUndefined()
    }
  })

  test("route intents expose a strategy only for strategy-shaped intent", () => {
    expect(strategyFromRouteIntent(undefined)).toBeUndefined()
    expect(strategyFromRouteIntent({ kind: "public" })).toBeUndefined()
    expect(strategyFromRouteIntent({ kind: "account", strategy: "round-robin" })).toBeUndefined()
    expect(strategyFromRouteIntent({ kind: "strategy" })).toBe(DEFAULT_ACCOUNT_ROUTING_STRATEGY)
    expect(strategyFromRouteIntent({ kind: "strategy", strategy: "round-robin" })).toBe("round-robin")
    // Obsolete persisted discriminator: decoded to strategy by Schema, accepted
    // defensively for already-hydrated messages.
    expect(strategyFromRouteIntent({ kind: "auto", strategy: "round-robin" })).toBe("round-robin")
    expect(strategyFromRouteIntent({ kind: "auto" })).toBe(DEFAULT_ACCOUNT_ROUTING_STRATEGY)
  })
})

describe("AccountRouter strategies", () => {
  test("Adaptive keeps a healthy session affinity even when another account ranks better", () => {
    const bound = fakeAccount("wb-zzz-0001", "bound@example.com", { load: 5 })
    const better = fakeAccount("wb-aaa-0002", "better@example.com", { load: 0, credits: 100 })
    const router = new AccountRouter({ registry: fakeRegistry([bound, better]) })
    router.bind("ses_1", bound.id)

    const selection = router.select("ses_1", MODEL, undefined, undefined, "adaptive")
    expect(selection?.account.id).toBe(bound.id)
    expect(selection?.reason).toBe("affinity")
  })

  test("Adaptive ranks governor health before credit headroom and load", () => {
    const degradedRich = fakeAccount("wb-aaa-0001", "degraded@example.com", {
      state: "UPSTREAM_DEGRADED",
      credits: 10_000,
      load: 0,
    })
    const ready = fakeAccount("wb-zzz-0002", "ready@example.com", { credits: 1, load: 4 })
    const router = new AccountRouter({ registry: fakeRegistry([degradedRich, ready]) })

    expect(router.select("ses_1", MODEL, undefined, undefined, "adaptive")?.account.id).toBe(ready.id)
  })

  test("Adaptive prefers more known credit headroom, then lower load, then account id", () => {
    const lowCredits = fakeAccount("wb-aaa-0001", "low@example.com", { credits: 5 })
    const highCredits = fakeAccount("wb-zzz-0002", "high@example.com", { credits: 50 })
    expect(
      new AccountRouter({ registry: fakeRegistry([lowCredits, highCredits]) })
        .select("ses_1", MODEL, undefined, undefined, "adaptive")?.account.id,
    ).toBe(highCredits.id)

    // Equal credit headroom falls through to live load.
    const busy = fakeAccount("wb-zzz-0002", "busy@example.com", { credits: 50, load: 3 })
    const idle = fakeAccount("wb-aaa-0001", "idle@example.com", { credits: 50, load: 0 })
    expect(
      new AccountRouter({ registry: fakeRegistry([busy, idle]) })
        .select("ses_2", MODEL, undefined, undefined, "adaptive")?.account.id,
    ).toBe(idle.id)

    // Fully equal candidates use the stable account id.
    const first = fakeAccount("wb-aaa-0001", "first@example.com", { credits: 5 })
    const second = fakeAccount("wb-bbb-0002", "second@example.com", { credits: 5 })
    expect(
      new AccountRouter({ registry: fakeRegistry([second, first]) })
        .select("ses_3", MODEL, undefined, undefined, "adaptive")?.account.id,
    ).toBe(first.id)
  })

  test("Round Robin rotates fresh session affinities through a durable cursor", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const c = fakeAccount("wb-ccc-0003", "c@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([c, a, b]) })

    const first = router.select("ses_1", MODEL, undefined, undefined, "round-robin")
    const second = router.select("ses_2", MODEL, undefined, undefined, "round-robin")
    const third = router.select("ses_3", MODEL, undefined, undefined, "round-robin")
    const fourth = router.select("ses_4", MODEL, undefined, undefined, "round-robin")

    expect([first?.account.id, second?.account.id, third?.account.id, fourth?.account.id]).toEqual([
      a.id,
      b.id,
      c.id,
      a.id,
    ])
  })

  test("Round Robin keeps each healthy session sticky on its assigned account", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a, b]) })

    const first = router.select("ses_1", MODEL, undefined, undefined, "round-robin")
    const again = router.select("ses_1", MODEL, undefined, undefined, "round-robin")
    expect(first?.account.id).toBe(a.id)
    expect(again?.account.id).toBe(a.id)
    expect(again?.reason).toBe("affinity")
  })

  test("Round Robin failover advances past the excluded account without repeating it", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const c = fakeAccount("wb-ccc-0003", "c@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a, b, c]) })
    router.select("ses_1", MODEL, undefined, undefined, "round-robin")

    const next = router.select("ses_1", MODEL, undefined, new Set([a.id]), "round-robin")
    expect(next?.account.id).toBe(b.id)
    const final = router.select("ses_1", MODEL, undefined, new Set([a.id, b.id]), "round-robin")
    expect(final?.account.id).toBe(c.id)
  })

  test("selecting a strategy releases a previous manual pin instead of silently keeping it", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a, b]) })

    expect(router.select("ses_1", MODEL, a.id)?.reason).toBe("explicit")
    const strategy = router.select("ses_1", MODEL, undefined, undefined, "round-robin")
    expect(strategy?.account.id).toBe(b.id)
    expect(strategy?.reason).toBe("automatic")
    expect(router.binding("ses_1")).toBe(b.id)
  })

  test("an explicit pin still wins over a strategy", () => {
    const a = fakeAccount("wb-aaa-0001", "a@example.com")
    const b = fakeAccount("wb-bbb-0002", "b@example.com")
    const router = new AccountRouter({ registry: fakeRegistry([a, b]) })

    const pinned = router.select("ses_1", MODEL, b.id, undefined, "round-robin")
    expect(pinned?.account.id).toBe(b.id)
    expect(pinned?.reason).toBe("explicit")
  })

  test("strategies fail closed when no account is eligible", () => {
    const exhausted = fakeAccount("wb-aaa-0001", "exhausted@example.com", { state: "QUOTA_EXHAUSTED" })
    const forbidden = fakeAccount("wb-bbb-0002", "forbidden@example.com", { state: "ACCOUNT_FORBIDDEN" })
    const router = new AccountRouter({ registry: fakeRegistry([exhausted, forbidden]) })

    expect(router.select("ses_1", MODEL, undefined, undefined, "adaptive")).toBeUndefined()
    expect(router.select("ses_2", MODEL, undefined, undefined, "round-robin")).toBeUndefined()
  })
})

describe("accountLabels", () => {
  it("prefers the nickname, which is usually the account email", () => {
    const labels = accountLabels([
      fakeAccount("wb-aaa-0001", "thedabcorner@gmail.com"),
      fakeAccount("wb-bbb-0002", "thelabcorner"),
    ])
    expect(labels.get("wb-aaa-0001")).toBe("thedabcorner@gmail.com")
    expect(labels.get("wb-bbb-0002")).toBe("thelabcorner")
  })

  it("falls back to the uid when the nickname is blank", () => {
    const labels = accountLabels([fakeAccount("wb-aaa-0001", "   ", { uid: "uid-1234" })])
    expect(labels.get("wb-aaa-0001")).toBe("uid-1234")
  })

  it("falls back to the account id when nickname and uid are both blank", () => {
    const labels = accountLabels([fakeAccount("wb-aaa-0001", "", { uid: "" })])
    expect(labels.get("wb-aaa-0001")).toBe("wb-aaa-0001")
  })

  it("disambiguates duplicate nicknames with a short id tail", () => {
    const labels = accountLabels([
      fakeAccount("wb-aaa-0001", "same@example.com"),
      fakeAccount("wb-bbb-0002", "same@example.com"),
    ])
    expect(labels.get("wb-aaa-0001")).toBe("same@example.com #0001")
    expect(labels.get("wb-bbb-0002")).toBe("same@example.com #0002")
  })

  it("does not append a tail when nicknames are unique", () => {
    const labels = accountLabels([
      fakeAccount("wb-aaa-0001", "one@example.com"),
      fakeAccount("wb-bbb-0002", "two@example.com"),
    ])
    expect(labels.get("wb-aaa-0001")).toBe("one@example.com")
    expect(labels.get("wb-bbb-0002")).toBe("two@example.com")
  })
})

describe("stableAccountIdentity", () => {
  it("is stable across nickname edits", () => {
    const base = {
      path: "/tmp/workbuddy-desktop-ai.info",
      accessToken: "a",
      refreshToken: "r",
      domain: "www.workbuddy.ai",
      uid: "215789ee-59bf-4d13-a45b",
      enterpriseId: "",
      expiresAt: 0,
      nickname: "old@example.com",
    }
    const renamed = { ...base, nickname: "new@example.com" }
    expect(stableAccountIdentity(renamed)).toBe(stableAccountIdentity(base))
  })
})
