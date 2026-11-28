import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { AccessToken, AccountID, Info, Org, OrgID } from "../../src/account/account"
import { consoleGoAccountSource } from "../../src/quota/providers/console-account"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

function selected(id = "account-a", org = "org_a", url = "https://opencode.ai/console") {
  return new Info({
    id: AccountID.make(id),
    email: `${id}@example.test`,
    url,
    active_org_id: org ? OrgID.make(org) : null,
  })
}

const authorizedOrg = (org = "org_a") => new Org({ id: OrgID.make(org), name: "Selected" })

describe("Console Go account source", () => {
  test("provider listing performs only local selection reads; quota reads verify org membership and exact account token", async () => {
    const info = selected()
    let localReads = 0
    let membershipReads = 0
    let tokenReads = 0
    const repo = {
      active: () => Effect.sync(() => { localReads++; return Option.some(info) }),
    }
    const accounts = {
      activeOrg: () => Effect.sync(() => {
        membershipReads++
        return Option.some({ account: info, org: authorizedOrg() })
      }),
      token: (id: AccountID) => Effect.sync(() => {
        tokenReads++
        expect(id).toBe(info.id)
        return Option.some(AccessToken.make("account-specific-token"))
      }),
    }
    const source = consoleGoAccountSource(accounts, repo)
    expect(await run(source.configured())).toBe(true)
    expect(localReads).toBe(1)
    expect(membershipReads).toBe(0)
    expect(tokenReads).toBe(0)
    expect(await run(source.current())).toEqual({
      accountID: info.id,
      orgID: "org_a",
      accessToken: "account-specific-token",
      server: "https://opencode.ai/console",
    })
    expect(localReads).toBe(3)
    expect(membershipReads).toBe(1)
    expect(tokenReads).toBe(1)
  })

  test("missing active account or organization never accesses tokens or membership", async () => {
    let calls = 0
    const accounts = {
      activeOrg: () => Effect.sync(() => { calls++; return Option.none() }),
      token: (_: AccountID) => Effect.sync(() => { calls++; return Option.none() }),
    }
    for (const current of [Option.none<Info>(), Option.some(selected("account-a", ""))]) {
      const source = consoleGoAccountSource(accounts, { active: () => Effect.succeed(current) })
      expect(await run(source.configured())).toBe(false)
      expect(await run(source.current())).toBeUndefined()
    }
    expect(calls).toBe(0)
  })

  test("custom servers cannot trigger a canonical Go quota token or organization read", async () => {
    let calls = 0
    const source = consoleGoAccountSource({
      activeOrg: () => Effect.sync(() => { calls++; return Option.none() }),
      token: (_: AccountID) => Effect.sync(() => { calls++; return Option.none() }),
    }, { active: () => Effect.succeed(Option.some(selected("account-a", "org_a", "https://private.example/console"))) })
    expect(await run(source.configured())).toBe(true)
    expect(await run(source.current())).toBeUndefined()
    expect(calls).toBe(0)
  })

  test("membership for a different org or account never grants a bearer", async () => {
    let tokenCalls = 0
    const current = selected()
    const other = selected("account-b", "org_a")
    for (const membership of [
      { account: current, org: authorizedOrg("org_other") },
      { account: other, org: authorizedOrg("org_a") },
    ]) {
      const source = consoleGoAccountSource({
        activeOrg: () => Effect.succeed(Option.some(membership)),
        token: (_: AccountID) => Effect.sync(() => { tokenCalls++; return Option.some(AccessToken.make("never")) }),
      }, { active: () => Effect.succeed(Option.some(current)) })
      expect(await run(source.current())).toBeUndefined()
    }
    expect(tokenCalls).toBe(0)
  })

  test("a concurrent account or organization switch during OAuth token refresh fails closed", async () => {
    for (const changed of [selected("account-b", "org_a"), selected("account-a", "org_other")]) {
      const first = selected()
      let reads = 0
      let tokens = 0
      const source = consoleGoAccountSource({
        activeOrg: () => Effect.succeed(Option.some({ account: first, org: authorizedOrg() })),
        token: (_: AccountID) => Effect.sync(() => { tokens++; return Option.some(AccessToken.make("old-token")) }),
      }, { active: () => Effect.sync(() => Option.some(++reads === 1 ? first : changed)) })
      expect(await run(source.current())).toBeUndefined()
      expect(reads).toBe(2)
      expect(tokens).toBe(1)
    }
  })

  test("missing or revoked account token does not become an unscoped Console request", async () => {
    const info = selected()
    const source = consoleGoAccountSource({
      activeOrg: () => Effect.succeed(Option.some({ account: info, org: authorizedOrg() })),
      token: (_: AccountID) => Effect.succeed(Option.none()),
    }, { active: () => Effect.succeed(Option.some(info)) })
    expect(await run(source.current())).toBeUndefined()
  })
})
