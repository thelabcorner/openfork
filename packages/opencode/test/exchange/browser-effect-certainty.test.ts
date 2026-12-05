import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { BrowserHostBroker } from "@opencode-ai/core/browser/host-broker"
import { ExchangeBrowser } from "../../src/exchange/browser"
import { ExchangeError } from "../../src/exchange/error"
import { it } from "../lib/effect"

/**
 * Forward-boundary certainty for OFXP browser calls.
 *
 * The broker records WHERE a failure happened as a verified payload field. This
 * suite pins the projection rule that turns that field into the repository's
 * existing AmbiguousCommit contract: a mutating browser call whose dispatched
 * outcome cannot be confirmed must not be replayed blindly, while a read-only
 * call carries no external effect and stays an ordinary repeatable failure.
 */

const brokerResponse = (response: Effect.Effect<BrowserHostBroker.BrokerResponse>): BrowserHostBroker.Interface =>
  BrowserHostBroker.Service.of({
    register: () => Effect.die("certainty test does not register hosts"),
    dispatch: () => response,
    abort: () => Effect.void,
    pushEvent: () => Effect.void,
    list: () => Effect.succeed([]),
    listTabs: () => Effect.succeed([]),
    assign: () => Effect.die("certainty test does not assign tabs"),
    orphanSession: () => Effect.void,
  })

/** A broker-detected failure whose certainty is the thing under test. */
const interrupted = (
  certainty: BrowserHostBroker.BrowserErrorCertainty | undefined,
  tag: BrowserHostBroker.BrowserErrorTag = "BrowserControlInterrupted",
): Effect.Effect<BrowserHostBroker.BrokerResponse> =>
  Effect.succeed({
    ok: false as const,
    requestId: "req-certainty",
    elapsedMs: 1,
    error: {
      tag,
      message: "Browser control was interrupted",
      // The broker never marks a dispatched_unconfirmed failure retryable.
      retryable: certainty !== "dispatched_unconfirmed",
      ...(certainty === undefined ? {} : { certainty }),
    },
  })

const committedButUnreadable = (result: unknown): Effect.Effect<BrowserHostBroker.BrokerResponse> =>
  Effect.succeed({ ok: true as const, requestId: "req-1", elapsedMs: 1, result })

const contextFor = (
  broker: BrowserHostBroker.Interface,
  options: { readonly signal?: AbortSignal } = {},
): ExchangeBrowser.Context => ({
  principalId: "peer:session",
  broker,
  revalidate: () => Effect.void,
  ...options,
})

const runFailure = (input: ExchangeBrowser.Input, context: ExchangeBrowser.Context) =>
  ExchangeBrowser.execute(input, context).pipe(Effect.flip)

const click: ExchangeBrowser.Input = { operation: "click", args: { target: { ref: "e1", snapshotVersion: 1 } } }

describe("ExchangeBrowser dispatch certainty", () => {
  test("external status projection strips a separate Chrome extension mirror", () => {
    const scoped = ExchangeBrowser.scopeExternalStatus(
      {
        tabs: [{ tabId: "foreign", owner: { kind: "user" } }],
        status: {
          guest: {
            windowId: "window",
            state: "attached",
            activeTab: { tabId: "foreign", url: "https://private.example" },
          },
        },
        chrome: {
          attached: true,
          activeTabId: "private",
          url: "https://chrome-secret.example",
          tabs: [{ tabId: "private" }],
        },
      },
      "oxp:caller",
    ) as {
      tabs: unknown[]
      chrome: { attached: boolean; activeTabId: null; url: null; tabs: unknown[] }
    }
    expect(scoped.tabs).toEqual([])
    expect(scoped.chrome).toEqual({ attached: true, activeTabId: null, url: null, tabs: [] })
    expect(JSON.stringify(scoped)).not.toContain("private.example")
    expect(JSON.stringify(scoped)).not.toContain("chrome-secret.example")
    // OFXP must not learn even the number of human tabs unless its own
    // operator authority evolves; OXP's explicit local discovery is separate.
    expect("discovery" in scoped).toBe(false)
    const forgedDiscovery = ExchangeBrowser.scopeExternalStatus(
      { tabs: [{ tabId: "foreign", owner: { kind: "user" }, title: "Private", url: "https://private.example" }] },
      "oxp:caller",
      { includeUserTabs: true },
    )
    expect(JSON.stringify(forgedDiscovery)).not.toContain("foreign")
    expect(JSON.stringify(forgedDiscovery)).not.toContain("Private")
    expect(JSON.stringify(forgedDiscovery)).not.toContain("discovery")
  })

  test("automatic OXP user tab discovery is bounded, origin-only and not an ownership grant", () => {
    const rows = Array.from({ length: 45 }, (_, index) => ({
      tabId: String(index + 1),
      url: index === 0
        ? "https://alice:password@bank.example/statement/123?access_token=SECRET#balance"
        : index === 1
          ? "file:///C:/Users/Alice/Documents/medical-record.pdf"
          : index === 2
            ? "chrome://settings/passwords?secret=SECRET"
            : `https://site-${index}.example/private?token=SECRET`,
      title: index === 0 ? "Statement\nBank" : `Tab ${index}`,
      active: index === 0,
      muted: false,
      owner: { kind: "user" },
    }))
    const value = {
      status: { connected: true, guest: { windowId: "win", state: "attached", activeTab: { tabId: "1", url: rows[0]!.url } }, recording: { active: true, recordingId: "secret-rec" } },
      tabs: [
        { tabId: "mine", url: "https://own.example/path", title: "Own", active: false, muted: false, owner: { kind: "external", principalId: "oxp:self" } },
        ...rows,
        { tabId: "foreign", url: "https://foreign.example/secret", title: "Foreign title", active: true, muted: false, owner: { kind: "external", principalId: "oxp:someone-else" } },
      ],
      chrome: { attached: true, activeTabId: "1", url: rows[0]!.url, tabs: rows },
    }
    const hidden = ExchangeBrowser.scopeExternalStatus(value, "oxp:self", {
      advertiseUserTabs: true,
      includeUserTabs: false,
    }) as any
    expect(hidden.tabs.map((tab: { tabId: string }) => tab.tabId)).toEqual(["mine"])
    expect(hidden.discovery).toMatchObject({ userTabCount: 45, userTabsListed: 0, remaining: 45 })
    expect(JSON.stringify(hidden)).not.toContain("Statement")

    const visible = ExchangeBrowser.scopeExternalStatus(value, "oxp:self", {
      advertiseUserTabs: true,
    }) as any
    expect(visible.tabs).toHaveLength(41)
    expect(visible.discovery).toMatchObject({ userTabCount: 45, userTabsListed: 40, remaining: 5 })
    expect(visible.tabs[1]).toMatchObject({
      tabId: "1", url: "https://bank.example", title: "Statement Bank", owner: { kind: "user" },
    })
    expect(visible.tabs[2].url).toBe("file:")
    expect(visible.tabs[3].url).toBe("chrome://settings")
    expect(JSON.stringify(visible)).not.toContain("SECRET")
    expect(JSON.stringify(visible)).not.toContain("password@")
    expect(JSON.stringify(visible)).not.toContain("medical-record")
    expect(JSON.stringify(visible)).not.toContain("statement/123")
    expect(JSON.stringify(visible)).not.toContain("foreign.example")
    expect(JSON.stringify(visible)).not.toContain("Foreign title")
    expect(JSON.stringify(visible)).not.toContain("secret-rec")
    expect(visible.status.guest).toMatchObject({ state: "detached" })
    expect(visible.chrome).toEqual({ attached: true, activeTabId: null, url: null, tabs: [] })
    expect(visible.discovery.next).toContain("browser.claim")
    expect(JSON.stringify(visible)).not.toContain("claimed")
  })

  it.live(
    "a mutating call whose dispatched outcome was lost is AmbiguousCommit with inspect-before-replay recovery",
    () =>
      Effect.gen(function* () {
        const error = yield* runFailure(click, contextFor(brokerResponse(interrupted("dispatched_unconfirmed"))))
        expect(error).toBeInstanceOf(ExchangeError.AmbiguousCommit)
        const detail = error instanceof ExchangeError.AmbiguousCommit ? error.detail : ""
        expect(detail).toContain("browser.click")
        // Recovery is state inspection, never blind replay.
        expect(detail).toContain("before replaying")
        expect(detail).not.toMatch(/just retry|retry it/i)
      }),
  )

  it.live("a mutating call rejected BEFORE dispatch is not ambiguous and stays retryable", () =>
    Effect.gen(function* () {
      const error = yield* runFailure(click, contextFor(brokerResponse(interrupted("not_dispatched"))))
      expect(error).not.toBeInstanceOf(ExchangeError.AmbiguousCommit)
      expect(error).toBeInstanceOf(ExchangeError.Cancelled)
    }),
  )

  it.live("a READ-ONLY call whose dispatched outcome was lost stays an ordinary repeatable failure", () =>
    Effect.gen(function* () {
      const error = yield* runFailure(
        { operation: "snapshot", args: {} },
        contextFor(brokerResponse(interrupted("dispatched_unconfirmed", "BrowserHostUnavailable"))),
      )
      expect(error).not.toBeInstanceOf(ExchangeError.AmbiguousCommit)
      expect(error).toBeInstanceOf(ExchangeError.DependencyUnavailable)
    }),
  )

  it.live("a mid-flight INTERRUPTION of a read-only call stays cancellation, never an automatic retry", () =>
    Effect.gen(function* () {
      const error = yield* runFailure(
        { operation: "snapshot", args: {} },
        contextFor(brokerResponse(interrupted("dispatched_unconfirmed"))),
      )
      // Certainty only decides whether the failure is ambiguous; it must never
      // convert an interruption into a silently auto-retried failure.
      expect(error).not.toBeInstanceOf(ExchangeError.AmbiguousCommit)
      expect(error).toBeInstanceOf(ExchangeError.Cancelled)
    }),
  )

  it.live("an unreadable MUTATION result is AmbiguousCommit (the host committed; only the payload was lost)", () =>
    Effect.gen(function* () {
      const error = yield* runFailure(click, contextFor(brokerResponse(committedButUnreadable({ nonsense: true }))))
      expect(error).toBeInstanceOf(ExchangeError.AmbiguousCommit)
    }),
  )

  it.live("an unreadable READ-ONLY result stays DependencyUnavailable", () =>
    Effect.gen(function* () {
      const error = yield* runFailure(
        { operation: "snapshot", args: {} },
        contextFor(brokerResponse(committedButUnreadable({ nonsense: true }))),
      )
      expect(error).toBeInstanceOf(ExchangeError.DependencyUnavailable)
    }),
  )

  it.live("a pre-entry aborted signal stays Cancelled and never reaches the broker", () =>
    Effect.gen(function* () {
      let dispatched = 0
      const response = interrupted("not_dispatched")
      const broker: BrowserHostBroker.Interface = {
        ...brokerResponse(response),
        dispatch: () =>
          Effect.suspend(() => {
            dispatched++
            return response
          }),
      }
      const controller = new AbortController()
      controller.abort()
      const error = yield* runFailure(click, contextFor(broker, { signal: controller.signal }))
      expect(error).toBeInstanceOf(ExchangeError.Cancelled)
      expect(dispatched).toBe(0)
    }),
  )

  it.live("a successful mutating call still reports attempted+committed", () =>
    Effect.gen(function* () {
      const broker = brokerResponse(
        committedButUnreadable({
          clicked: {
            target: { kind: "ref", ref: "e1" },
            coords: { x: 1, y: 2 },
            clickCount: 1,
          },
        }),
      )
      const result = yield* ExchangeBrowser.execute(click, contextFor(broker))
      expect(result.mutation).toEqual({ attempted: true, committed: true })
    }),
  )
})


describe("WebMCP non-idempotent external-tool certainty", () => {
  const discovered: ExchangeBrowser.Input = { operation: "webmcp_list", args: { tabId: "owned" } }
  const invoked: ExchangeBrowser.Input = {
    operation: "webmcp_call",
    args: {
      tabId: "owned", documentId: "loader-current", name: "save_order",
      signature: "wm1-12345678-42", input: { quantity: 1 },
    },
  }
  test("WebMCP metadata discovery is read-only; invocation is always potentially mutating regardless of page annotations", () => {
    expect(ExchangeBrowser.isMutating("webmcp_list")).toBe(false)
    expect(ExchangeBrowser.isMutating("webmcp_call")).toBe(true)
  })
  it.live("lost WebMCP execution receipt produces AmbiguousCommit and never authorizes automatic replay", () =>
    Effect.gen(function* () {
      const error = yield* runFailure(invoked, contextFor(brokerResponse(interrupted("dispatched_unconfirmed"))))
      expect(error).toBeInstanceOf(ExchangeError.AmbiguousCommit)
      if (error instanceof ExchangeError.AmbiguousCommit)
        expect(error.detail).toContain("Inspect")
      const readError = yield* runFailure(discovered,
        contextFor(brokerResponse(interrupted("dispatched_unconfirmed"))))
      expect(readError).not.toBeInstanceOf(ExchangeError.AmbiguousCommit)
    }),
  )
})
