import { describe, expect, test } from "bun:test"
import type { retry } from "@opencode-ai/core/util/retry"
import type { OpenCodeEvent, SessionApi } from "@opencode-ai/client/promise"
import type { SessionMessageInfo } from "@/utils/session-message-info"
import type { Message, OpencodeClient, Part, Session } from "@opencode-ai/sdk/v2/client"
import { createServerSession } from "./server-session"
import { estimateSessionCacheBytes } from "./global-sync/session-cache"
import type { ServerApi } from "@/utils/server"
import { createServerRequestScheduler } from "@/utils/server-request-scheduler"

type MessageApi = ServerApi["message"]

const session = (id: string, parentID?: string): Session => ({
  id,
  slug: id,
  projectID: "project",
  directory: "/repo",
  title: id,
  version: "1",
  parentID,
  time: { created: 1, updated: 1 },
})

type UserMessage = Extract<Message, { role: "user" }>
type AssistantMessage = Extract<Message, { role: "assistant" }>
type TextPart = Extract<Part, { type: "text" }>
type AssistantSessionMessageInfo = Extract<SessionMessageInfo, { type: "assistant" }>
type MessageResponse = {
  data: { info: Message; parts: Part[] }[]
  response: { headers: Headers }
}
type SingleMessageResponse = { data: MessageResponse["data"][number] }

const userMessage = (id: string, input: Partial<UserMessage> = {}): UserMessage => ({
  id,
  sessionID: "child",
  role: "user",
  time: { created: 1 },
  agent: "build",
  model: { providerID: "provider", modelID: "model" },
  ...input,
})

const assistantMessage = (id: string, parentID: string, input: Partial<AssistantMessage> = {}): AssistantMessage => ({
  id,
  sessionID: "child",
  role: "assistant",
  time: { created: Number(id.at(-1)), completed: Number(id.at(-1)) },
  parentID,
  modelID: "model",
  providerID: "provider",
  mode: "build",
  agent: "build",
  path: { cwd: "/repo", root: "/repo" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  ...input,
})

const textPart = (messageID: string, input: Partial<TextPart> = {}): TextPart => ({
  id: "part",
  sessionID: "child",
  messageID,
  type: "text",
  text: "text",
  ...input,
})

const response = (data: MessageResponse["data"] = [], cursor?: string): MessageResponse => ({
  data,
  response: { headers: new Headers(cursor ? { "x-next-cursor": cursor } : undefined) },
})

const singleResponse = (info: Message, parts: Part[] = []): SingleMessageResponse => ({ data: { info, parts } })

const deferredResponse = () => Promise.withResolvers<MessageResponse>()

const assistantSource = (value: SessionMessageInfo | undefined): AssistantSessionMessageInfo | undefined =>
  value?.type === "assistant" ? value : undefined

function messageClient(...responses: Array<MessageResponse | Promise<MessageResponse>>) {
  let index = 0
  const requests: unknown[] = []
  const waiting = new Map<number, () => void>()
  const client = {
    session: {
      get: async () => ({ data: session("child", "root") }),
      messages: (input: unknown) => {
        requests.push(input)
        waiting.get(requests.length)?.()
        waiting.delete(requests.length)
        return responses[index++]
      },
    },
  } as unknown as OpencodeClient
  return Object.assign(client, {
    requests,
    requested(count: number) {
      if (requests.length >= count) return Promise.resolve()
      return new Promise<void>((resolve) => waiting.set(count, resolve))
    },
  })
}

function rootMessageClient(
  pages: Array<MessageResponse | Promise<MessageResponse>>,
  roots: Array<SingleMessageResponse | Promise<SingleMessageResponse>>,
) {
  let pageIndex = 0
  let rootIndex = 0
  const requests: unknown[] = []
  const rootRequests: unknown[] = []
  const rootWaiting = new Map<number, () => void>()
  const client = {
    session: {
      get: async () => ({ data: session("child", "root") }),
      messages: (input: unknown) => {
        requests.push(input)
        return pages[pageIndex++]
      },
      message: (input: unknown) => {
        rootRequests.push(input)
        rootWaiting.get(rootRequests.length)?.()
        rootWaiting.delete(rootRequests.length)
        return roots[rootIndex++]
      },
    },
  } as unknown as OpencodeClient
  return Object.assign(client, {
    requests,
    rootRequests,
    rootRequested(count: number) {
      if (rootRequests.length >= count) return Promise.resolve()
      return new Promise<void>((resolve) => rootWaiting.set(count, resolve))
    },
  })
}

const retryImmediately: typeof retry = async (task, options = {}) => {
  const attempts = options.attempts ?? 3
  for (let attempt = 0; ; attempt++) {
    try {
      return await task()
    } catch (error) {
      if (attempt === attempts - 1) throw error
    }
  }
}

function setup(sessions: Record<string, Session>) {
  const get: unknown[] = []
  const messages: unknown[] = []
  const client = {
    session: {
      get: async (input: unknown) => {
        get.push(input)
        const id = (input as { sessionID: string }).sessionID
        return { data: sessions[id] }
      },
      messages: async (input: unknown) => {
        messages.push(input)
        return response()
      },
      diff: async () => ({ data: [] }),
      todo: async () => ({ data: [] }),
    },
  } as unknown as OpencodeClient
  return { get, messages, store: createServerSession(client) }
}

describe("server session", () => {
  test("an offset gap repairs the visible session without tab activation and overlaps are applied once", async () => {
    const info = assistantMessage("msg_2", "msg_1", { time: { created: 2 } })
    const repairedPage = deferredResponse()
    const client = messageClient(
      response([{ info: userMessage("msg_1"), parts: [] }, { info, parts: [textPart(info.id, { text: "" })] }]),
      repairedPage.promise,
    )
    const store = createServerSession(client)
    await store.sync("child")
    const delta = (offset: number, text: string) => store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: info.id, partID: "part", field: "text", delta: text, offset },
    })
    delta(5, " world")
    await client.requested(2)
    expect(store.needsRepair("child")).toBe(true)
    const repair = store.repairStreamContent("child")
    repairedPage.resolve(response([{ info: userMessage("msg_1"), parts: [] }, { info, parts: [textPart(info.id, { text: "hello world" })] }]))
    await repair
    expect(store.needsRepair("child")).toBe(false)
    delta(5, " world")
    delta(11, "!")
    expect(store.data.part[info.id]?.[0]).toMatchObject({ text: "hello world!" })
    expect(client.requests).toHaveLength(2)
    store.release("child")
  })

  test("publishes the active timeline set only when stream interest changes", () => {
    const interests: string[][] = []
    const store = createServerSession(messageClient(response()), {
      onStreamInterestChanged: (sessions) => interests.push([...sessions]),
    })

    store.resume("ses_b")
    store.resume("ses_b")
    store.resume("ses_a")
    store.release("missing")
    store.release("ses_b")
    store.release("ses_b")

    expect(interests).toEqual([["ses_b"], ["ses_a", "ses_b"], ["ses_a"]])
  })

  test("promotes queued background hydration when that session becomes foreground", async () => {
    const scheduler = createServerRequestScheduler({ concurrency: 1, backgroundConcurrency: 1, criticalReserve: 0 })
    const blocker = Promise.withResolvers<void>()
    const order: string[] = []
    const held = scheduler.schedule("interactive", () => blocker.promise, { kind: "test-blocker" })
    const client = {
      session: {
        get: async () => {
          order.push("session-info")
          return { data: session("child") }
        },
        messages: async () => {
          order.push("session-messages")
          return response()
        },
      },
    } as unknown as OpencodeClient
    const store = createServerSession(client, { requests: scheduler })

    const background = store.sync("child", { activate: false })
    await Promise.resolve()
    const unrelated = scheduler.schedule("interactive", async () => order.push("unrelated"), { kind: "file-read" })
    const foreground = store.sync("child")

    blocker.resolve()
    await Promise.all([held, background, foreground, unrelated])
    expect(order).toContain("session-info")
    expect(order).toContain("session-messages")
    expect(order.slice(0, 2).sort()).toEqual(["session-info", "session-messages"])
    expect(order.at(-1)).toBe("unrelated")
  })

  test("background stream interest marks cached content stale without retaining unknown sessions", () => {
    const store = createServerSession(messageClient(response()))

    expect(store.acceptStreamContent("unknown")).toBe(false)
    expect(store.needsRepair("unknown")).toBe(false)

    store.set("message", "cached", [])
    expect(store.acceptStreamContent("cached")).toBe(false)
    expect(store.needsRepair("cached")).toBe(true)

    // Foreground ownership is synchronous, but stale content must remain closed
    // at the SDK admission boundary until sync() has installed reconciliation
    // state. Otherwise deltas pay queue/emitter cost only to be rejected later,
    // and can race against the stale base during reconnect repair.
    store.resume("cached")
    expect(store.acceptStreamContent("cached")).toBe(false)
    store.release("cached")
    expect(store.acceptStreamContent("cached")).toBe(false)
  })

  test("retains session.diff in the shared cache without activating or resolving the session", async () => {
    const ctx = setup({ child: session("child") })
    ctx.store.set("message", "child", [])
    ctx.store.release("child")
    const diff = [
      {
        file: "src/app.ts",
        patch: "@@ -1 +1 @@\n-old\n+new\n",
        additions: 1,
        deletions: 1,
        status: "modified" as const,
      },
    ]

    ctx.store.apply({ type: "session.diff", properties: { sessionID: "child", diff } })

    expect(ctx.store.data.session_diff.child).toEqual(diff)
    expect(ctx.store.needsRepair("child")).toBe(false)
    expect(ctx.get).toHaveLength(0)
    await Promise.resolve()
    expect(ctx.get).toHaveLength(0)
  })

  test("does not resolve passive metadata-only events for uncached sessions", async () => {
    const ctx = setup({ child: session("child") })
    const todos = [{ content: "review", status: "pending", priority: "medium" }]
    const permission = {
      id: "perm",
      sessionID: "child",
      permission: "read",
      patterns: ["src/**"],
      metadata: {},
      always: [],
    }
    const question = { id: "question", sessionID: "child", questions: [] }

    ctx.store.apply({ type: "session.status", properties: { sessionID: "child", status: { type: "busy" } } })
    ctx.store.apply({ type: "todo.updated", properties: { sessionID: "child", todos } })
    ctx.store.apply({ type: "permission.asked", properties: permission })
    ctx.store.apply({ type: "question.asked", properties: question })

    expect(ctx.store.data.session_status.child).toEqual({ type: "busy" })
    expect(ctx.store.data.todo.child).toEqual(todos)
    expect(ctx.store.data.permission.child).toEqual([permission])
    expect(ctx.store.data.question.child).toEqual([question])
    expect(ctx.get).toHaveLength(0)
    await Promise.resolve()
    expect(ctx.get).toHaveLength(0)
  })

  test("passive metadata storms do not fan out session-info requests", async () => {
    const ctx = setup({})

    for (let index = 0; index < 250; index++) {
      const sessionID = `passive-${index}`
      ctx.store.apply({ type: "session.status", properties: { sessionID, status: { type: "busy" } } })
      ctx.store.apply({ type: "todo.updated", properties: { sessionID, todos: [{ id: `todo-${index}` }] } })
      ctx.store.apply({ type: "permission.asked", properties: { id: `perm-${index}`, sessionID } })
      ctx.store.apply({ type: "question.asked", properties: { id: `question-${index}`, sessionID } })
    }

    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(ctx.get).toHaveLength(0)
    expect(Object.keys(ctx.store.data.session_status)).toHaveLength(250)
    expect(Object.keys(ctx.store.data.todo)).toHaveLength(250)
    expect(Object.keys(ctx.store.data.permission)).toHaveLength(250)
    expect(Object.keys(ctx.store.data.question)).toHaveLength(250)
  })

  test("terminal idle status removes passive retained state", () => {
    const ctx = setup({})
    const apply = (input: object) => ctx.store.applyV2(input as OpenCodeEvent)

    apply({ id: "started", type: "session.execution.started", data: { sessionID: "passive" } })
    expect(ctx.store.data.session_status.passive).toEqual({ type: "busy" })

    apply({ id: "done", type: "session.execution.succeeded", data: { sessionID: "passive" } })

    expect(ctx.store.data.session_status.passive).toBeUndefined()
    expect(ctx.store.data.session_working("passive")).toBe(false)
  })

  test("still resolves legacy session-info mutations that lack a full info payload", async () => {
    const ctx = setup({ child: session("child") })

    ctx.store.apply({ type: "session.renamed", properties: { sessionID: "child", title: "new title" } })

    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ctx.get).toEqual([{ sessionID: "child" }])
    expect(ctx.store.get("child")?.id).toBe("child")
  })
  test("projects V2 session events into current and legacy message state", () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))
    ctx.store.set("session_message", "child", [
      {
        id: "msg_1_user",
        type: "user",
        text: "hello",
        time: { created: 1 },
      },
    ])
    const apply = (input: object) => ctx.store.applyV2(input as OpenCodeEvent)

    apply({
      id: "evt_step",
      created: 2,
      type: "session.step.started",
      durable: { aggregateID: "child", seq: 1, version: 1 },
      location: { directory: "/repo" },
      data: {
        sessionID: "child",
        assistantMessageID: "msg_2_assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
      },
    })
    apply({
      id: "evt_text_start",
      created: 3,
      type: "session.text.started",
      durable: { aggregateID: "child", seq: 2, version: 1 },
      location: { directory: "/repo" },
      data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0 },
    })
    apply({
      id: "evt_text_delta",
      created: 4,
      type: "session.text.delta",
      location: { directory: "/repo" },
      data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0, delta: "world" },
    })

    expect(ctx.store.data.session_message.child?.at(-1)).toMatchObject({
      id: "msg_2_assistant",
      type: "assistant",
      content: [{ type: "text", text: "world" }],
    })
    expect(ctx.store.data.message.child?.map((message) => message.id)).toEqual(["msg_1_user", "msg_2_assistant"])
    expect(ctx.store.data.part.msg_2_assistant).toMatchObject([{ type: "text", text: "world" }])
  })

  test("applies proven V2 history appends at the authoritative array tail", () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))
    ctx.store.set(
      "session_message",
      "child",
      Array.from({ length: 320 }, (_, index) => ({
        id: `msg_history_${index}`,
        type: "user" as const,
        text: `history ${index}`,
        time: { created: index + 1 },
      })),
    )
    const before = ctx.store.data.session_message.child
    const lastBefore = before?.at(-1)

    ctx.store.applyV2({
      id: "evt_live_synthetic",
      type: "session.synthetic",
      created: 321,
      location: { directory: "/repo" },
      durable: { aggregateID: "child", seq: 1, version: 1 },
      data: { sessionID: "child", text: "live host turn", description: "test" },
    } as OpenCodeEvent)

    expect(ctx.store.data.session_message.child).toBe(before)
    expect(ctx.store.data.session_message.child).toHaveLength(321)
    expect(ctx.store.data.session_message.child?.at(319)).toBe(lastBefore)
    expect(ctx.store.data.session_message.child?.at(320)).toMatchObject({
      id: "msg_live_synthetic",
      type: "synthetic",
      text: "live host turn",
    })
    expect(ctx.store.data.message.child?.at(-1)).toMatchObject({ id: "msg_live_synthetic", role: "user" })
  })

  test("merges live V2 content received during the first history hydration", async () => {
    const page = deferredResponse()
    const client = messageClient(page.promise)
    const store = createServerSession(client)
    const loading = store.sync("child")
    await client.requested(1)

    const apply = (input: object) => store.applyV2(input as OpenCodeEvent)
    apply({
      id: "evt_step_during_load",
      created: 2,
      type: "session.step.started",
      durable: { aggregateID: "child", seq: 1, version: 1 },
      location: { directory: "/repo" },
      data: {
        sessionID: "child",
        assistantMessageID: "msg_live",
        agent: "build",
        model: { id: "model", providerID: "provider" },
      },
    })
    apply({
      id: "evt_text_start_during_load",
      created: 3,
      type: "session.text.started",
      durable: { aggregateID: "child", seq: 2, version: 1 },
      location: { directory: "/repo" },
      data: { sessionID: "child", assistantMessageID: "msg_live", ordinal: 0 },
    })
    apply({
      id: "evt_text_delta_during_load",
      created: 4,
      type: "session.text.delta",
      location: { directory: "/repo" },
      data: { sessionID: "child", assistantMessageID: "msg_live", ordinal: 0, delta: "live text" },
    })

    expect(store.data.session_message.child?.at(-1)).toMatchObject({
      id: "msg_live",
      type: "assistant",
      content: [{ type: "text", text: "live text" }],
    })

    page.resolve(response())
    await loading

    expect(store.data.session_message.child?.at(-1)).toMatchObject({
      id: "msg_live",
      type: "assistant",
      content: [{ type: "text", text: "live text" }],
    })
    store.release("child")
  })

  test("projects current session.next streams with stable legacy part identities", () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))
    ctx.store.set("session_message", "child", [
      { id: "msg_user", type: "user", text: "hello", time: { created: 1 } },
    ])
    // Step boundaries are message lifecycle, not execution lifecycle. Keep an
    // existing authoritative status untouched so continuation turns cannot
    // flicker busy/idle between provider steps.
    ctx.store.set("session_status", "child", { type: "retry", attempt: 1, message: "waiting", next: 99 })
    const apply = (input: object) => ctx.store.applyV2(input as any)

    apply({
      id: "evt_next_step",
      type: "session.next.step.started",
      data: {
        sessionID: "child",
        timestamp: 2,
        assistantMessageID: "msg_assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
      },
    })
    apply({
      id: "evt_next_text_start",
      type: "session.next.text.started",
      data: {
        sessionID: "child",
        timestamp: 3,
        assistantMessageID: "msg_assistant",
        textID: "txt_native",
      },
    })
    apply({
      id: "evt_next_text_delta",
      type: "session.next.text.delta",
      data: {
        sessionID: "child",
        timestamp: 4,
        assistantMessageID: "msg_assistant",
        textID: "txt_native",
        delta: "world",
      },
    })

    expect(ctx.store.data.session_status.child).toEqual({ type: "retry", attempt: 1, message: "waiting", next: 99 })
    expect(ctx.store.data.session_message.child?.at(-1)).toMatchObject({
      id: "msg_assistant",
      type: "assistant",
      content: [{ type: "text", text: "world" }],
    })
    expect(ctx.store.data.part.msg_assistant).toMatchObject([
      { id: "msg_assistant:text:0", type: "text", text: "world" },
    ])

    apply({
      id: "evt_next_step_end",
      type: "session.next.step.ended",
      data: {
        sessionID: "child",
        timestamp: 5,
        assistantMessageID: "msg_assistant",
        finish: "stop",
        cost: 0,
        tokens: { input: 0, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    })
    expect(ctx.store.data.session_status.child).toEqual({ type: "retry", attempt: 1, message: "waiting", next: 99 })
  })

  test("projects a Goal Auditor synthetic root into a live current assistant turn", () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))
    ctx.store.set("session_message", "child", [
      {
        id: "msg_auditor_prompt",
        type: "synthetic",
        text: "audit the latest Goal worker cycle",
        provenance: { owner: "host", source: "special-agent.goal-auditor" },
        time: { created: 1 },
      },
    ])
    const apply = (input: object) => ctx.store.applyV2(input as OpenCodeEvent)

    apply({
      id: "evt_auditor_step",
      type: "session.next.step.started",
      data: {
        sessionID: "child",
        timestamp: 2,
        assistantMessageID: "msg_auditor_assistant",
        agent: "goal_auditor",
        model: { id: "auditor-model", providerID: "opencode" },
      },
    })
    apply({
      id: "evt_auditor_text_start",
      type: "session.next.text.started",
      data: {
        sessionID: "child",
        timestamp: 3,
        assistantMessageID: "msg_auditor_assistant",
        textID: "txt_auditor",
      },
    })
    apply({
      id: "evt_auditor_text_delta",
      type: "session.next.text.delta",
      data: {
        sessionID: "child",
        timestamp: 4,
        assistantMessageID: "msg_auditor_assistant",
        textID: "txt_auditor",
        delta: "Live auditor output",
      },
    })

    expect(ctx.store.data.message.child?.find((message) => message.id === "msg_auditor_prompt")).toMatchObject({
      role: "user",
      provenance: { owner: "host", source: "special-agent.goal-auditor" },
    })
    expect(ctx.store.data.message.child?.find((message) => message.id === "msg_auditor_assistant")).toMatchObject({
      role: "assistant",
      parentID: "msg_auditor_prompt",
    })
    expect(ctx.store.data.part.msg_auditor_assistant).toMatchObject([
      { type: "text", text: "Live auditor output" },
    ])
  })

  test("V2 content deltas do not invalidate legacy message metadata", () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))
    ctx.store.set("session_message", "child", [
      { id: "msg_user", type: "user", text: "hello", time: { created: 0 } },
    ])
    const apply = (input: object) => ctx.store.applyV2(input as OpenCodeEvent)

    apply({
      id: "evt_step",
      created: 1,
      type: "session.step.started",
      data: {
        sessionID: "child",
        assistantMessageID: "msg_assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
      },
    })
    apply({
      id: "evt_text_start",
      created: 2,
      type: "session.text.started",
      data: { sessionID: "child", assistantMessageID: "msg_assistant", ordinal: 0 },
    })

    const messages = ctx.store.data.message.child
    const assistant = messages?.find((message) => message.id === "msg_assistant")

    apply({
      id: "evt_text_delta",
      created: 3,
      type: "session.text.delta",
      data: { sessionID: "child", assistantMessageID: "msg_assistant", ordinal: 0, delta: "token" },
    })

    // Streaming content lives in Part. Message metadata is unchanged, so both
    // identities must remain stable to keep broad timeline memos asleep.
    expect(ctx.store.data.message.child).toBe(messages)
    expect(ctx.store.data.message.child?.find((message) => message.id === "msg_assistant")).toBe(assistant)
    expect(ctx.store.data.part.msg_assistant).toMatchObject([{ type: "text", text: "token" }])
  })

  test("resumes a cached session before streaming without requiring a network sync", () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))
    ctx.store.set("session_message", "child", [
      {
        id: "msg_1_user",
        type: "user",
        text: "hello",
        time: { created: 1 },
      },
    ])

    // Reproduce tab lifecycle: leaving suspends an already-cached session,
    // returning cache-first must reactivate it without fetching anything.
    ctx.store.release("child")
    ctx.store.resume("child")

    const apply = (input: object) => ctx.store.applyV2(input as OpenCodeEvent)
    apply({
      id: "evt_step",
      created: 2,
      type: "session.step.started",
      data: {
        sessionID: "child",
        assistantMessageID: "msg_2_assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
      },
    })
    apply({
      id: "evt_text_start",
      created: 3,
      type: "session.text.started",
      data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0 },
    })
    apply({
      id: "evt_text_delta",
      created: 4,
      type: "session.text.delta",
      data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0, delta: "live" },
    })

    expect(ctx.get).toEqual([])
    expect(ctx.messages).toEqual([])
    expect(ctx.store.data.session_message.child?.at(-1)).toMatchObject({
      id: "msg_2_assistant",
      content: [{ type: "text", text: "live" }],
    })
    expect(ctx.store.data.part.msg_2_assistant).toMatchObject([{ type: "text", text: "live" }])
  })

  test("prefetched background sessions drop stream deltas until the timeline activates them", async () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))
    ctx.store.set("session_message", "child", [
      { id: "msg_1_user", type: "user", text: "hello", time: { created: 1 } },
      {
        id: "msg_2_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "" }],
        time: { created: 2 },
      },
    ])

    // Warm the cache the way the chats pane and layout prefetchers do, without
    // activating the session in the timeline.
    await ctx.store.prefetch("child", 20)

    const apply = (input: object) => ctx.store.applyV2(input as OpenCodeEvent)
    apply({
      id: "evt_text_delta_background",
      created: 3,
      type: "session.text.delta",
      data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0, delta: "background" },
    })

    expect(ctx.store.data.session_message.child?.at(-1)).toMatchObject({
      id: "msg_2_assistant",
      content: [{ type: "text", text: "" }],
    })

    // Activation alone is not enough after a missed event: the stale timeline
    // remains gated until an authoritative refresh establishes a safe base.
    ctx.store.resume("child")
    apply({
      id: "evt_text_delta_live",
      created: 4,
      type: "session.text.delta",
      data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0, delta: "live" },
    })

    expect(ctx.store.data.session_message.child?.at(-1)).toMatchObject({
      id: "msg_2_assistant",
      content: [{ type: "text", text: "" }],
    })
  })

  test("serializes speculative prefetches across sessions", async () => {
    const firstPage = deferredResponse()
    const secondPage = deferredResponse()
    const client = messageClient(firstPage.promise, secondPage.promise)
    const store = createServerSession(client)
    store.remember(session("first"))
    store.remember(session("second"))

    const first = store.prefetch("first", 20)
    const second = store.prefetch("second", 20)
    await client.requested(1)
    await Promise.resolve()

    expect(client.requests).toHaveLength(1)
    expect(client.requests[0]).toMatchObject({ sessionID: "first" })

    firstPage.resolve(response())
    await first
    await client.requested(2)
    expect(client.requests[1]).toMatchObject({ sessionID: "second" })

    secondPage.resolve(response())
    await second
  })

  test("foreground sync overtakes a queued speculative prefetch", async () => {
    const firstPage = deferredResponse()
    const foregroundPage = deferredResponse()
    const client = messageClient(firstPage.promise, foregroundPage.promise)
    const store = createServerSession(client)
    store.remember(session("first"))
    store.remember(session("second"))

    const first = store.prefetch("first", 20)
    const queued = store.prefetch("second", 20)
    await client.requested(1)

    const foreground = store.sync("second")
    await client.requested(2)
    expect(client.requests[1]).toMatchObject({ sessionID: "second" })

    foregroundPage.resolve(response())
    await foreground
    firstPage.resolve(response())
    await first
    await queued

    // The queued warmup observes the foreground-hydrated cache and does not
    // issue a third message request.
    expect(client.requests).toHaveLength(2)
  })

  test("background sync hydrates without activating content projection", async () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))

    await ctx.store.sync("child", { activate: false })
    ctx.store.set("session_message", "child", [
      {
        id: "msg_2_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "" }],
        time: { created: 2 },
      },
    ])

    const apply = (delta: string) =>
      ctx.store.applyV2({
        id: `evt_${delta}`,
        created: 3,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0, delta },
      } as OpenCodeEvent)

    apply("background")
    expect(assistantSource(ctx.store.data.session_message.child?.at(-1))?.content?.[0]).toEqual({ type: "text", text: "" })

    ctx.store.resume("child")
    apply("foreground")
    expect(assistantSource(ctx.store.data.session_message.child?.at(-1))?.content?.[0]).toEqual({ type: "text", text: "" })
  })

  test("background sync cannot suspend an already active foreground session", async () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))
    ctx.store.resume("child")

    await ctx.store.sync("child", { activate: false })
    ctx.store.set("session_message", "child", [
      {
        id: "msg_2_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "" }],
        time: { created: 2 },
      },
    ])

    ctx.store.applyV2({
      id: "evt_foreground_after_background_sync",
      created: 3,
      type: "session.text.delta",
      data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0, delta: "still-live" },
    } as OpenCodeEvent)

    expect(assistantSource(ctx.store.data.session_message.child?.at(-1))?.content?.[0]).toEqual({
      type: "text",
      text: "still-live",
    })
  })

  test("stale foreground activation stays content-gated until hydration succeeds", async () => {
    const ctx = setup({ child: session("child") })
    ctx.store.remember(session("child"))
    ctx.store.set("session_message", "child", [
      {
        id: "msg_2_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "base" }],
        time: { created: 2 },
      },
    ])

    const apply = (id: string, delta: string) =>
      ctx.store.applyV2({
        id,
        created: 3,
        type: "session.text.delta",
        data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0, delta },
      } as OpenCodeEvent)

    ctx.store.release("child")
    apply("evt_missed", "-missed")
    expect(ctx.store.acceptStreamContent("child")).toBe(false)

    // Returning to a stale cached timeline marks it foreground-owned, but must
    // not admit newer stream deltas onto the pre-gap base before hydration.
    ctx.store.resume("child")
    expect(ctx.store.acceptStreamContent("child")).toBe(false)
    apply("evt_before_hydration", "-unsafe")
    expect(assistantSource(ctx.store.data.session_message.child?.at(-1))?.content?.[0]).toEqual({ type: "text", text: "base" })

    await ctx.store.sync("child", { force: true })
    expect(ctx.store.acceptStreamContent("child")).toBe(true)

    // Successful hydration clears the stale gate for the still-active owner.
    ctx.store.set("session_message", "child", [
      {
        id: "msg_2_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "hydrated" }],
        time: { created: 2 },
      },
    ])
    apply("evt_after_hydration", "-live")
    expect(assistantSource(ctx.store.data.session_message.child?.at(-1))?.content?.[0]).toEqual({
      type: "text",
      text: "hydrated-live",
    })
  })

  test("foreground repair does not mistake an in-flight background prefetch for hydration", async () => {
    const prefetchPage = deferredResponse()
    const repairPage = deferredResponse()
    const client = messageClient(prefetchPage.promise, repairPage.promise)
    const store = createServerSession(client)
    store.remember(session("child"))
    store.set("session_message", "child", [
      {
        id: "msg_2_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "base" }],
        time: { created: 2 },
      },
    ])

    const prefetching = store.prefetch("child", 20)
    await client.requested(1)

    // Prefetch is background work, so an event arriving while it is in flight
    // is intentionally dropped and marks the cached timeline stale.
    store.applyV2({
      id: "evt_during_prefetch",
      created: 3,
      type: "session.text.delta",
      data: { sessionID: "child", assistantMessageID: "msg_2_assistant", ordinal: 0, delta: "-missed" },
    } as OpenCodeEvent)

    store.resume("child")
    const repairing = store.sync("child")

    // Foreground sync first joins the prefetch. It must not spawn a duplicate
    // request until that owner releases the per-session lane.
    expect(client.requests).toHaveLength(1)
    prefetchPage.resolve(response())
    await prefetching

    // Because content was missed during the background request, foreground
    // repair must issue a second authoritative latest-page request.
    await client.requested(2)
    expect(client.requests).toHaveLength(2)
    repairPage.resolve(response())
    await repairing

    expect(store.fresh("child", 60_000)).toBe(true)
  })

  test("resolves lineage by session ID without directory", async () => {
    const ctx = setup({ child: session("child", "root"), root: session("root") })

    const result = await ctx.store.lineage.resolve("child")

    expect(result.root.id).toBe("root")
    expect(ctx.get).toEqual([{ sessionID: "child" }, { sessionID: "root" }])
    expect(ctx.store.lineage.peek("child")).toEqual(result)
  })

  test("loads session content through the server client", async () => {
    const ctx = setup({ root: session("root") })

    await ctx.store.sync("root")

    expect(ctx.get).toEqual([{ sessionID: "root" }])
    expect(ctx.messages).toEqual([{ sessionID: "root", limit: 20, before: undefined }])
    expect(ctx.store.data.message.root).toEqual([])
  })

  test("loads current session content through the current message API", async () => {
    const requests: unknown[] = []
    const user = { id: "msg_z_user", type: "user", text: "hello", time: { created: 1 } }
    const assistant = {
      id: "msg_a_assistant",
      type: "assistant",
      agent: "build",
      model: { id: "model", providerID: "provider" },
      content: [{ type: "text", text: "hi" }],
      time: { created: 2, completed: 3 },
    }
    const client = {
      session: {
        messages: () => {
          throw new Error("legacy message endpoint called")
        },
      },
    } as unknown as OpencodeClient
    const messageApi = {
      list: async (input: unknown) => {
        requests.push(input)
        return { data: [assistant, user], windowed: [], bytes: 512, cursor: { previous: null, next: null } }
      },
    } as unknown as MessageApi
    const store = createServerSession(client, {} as SessionApi, messageApi)
    store.remember(session("root"))

    await store.sync("root")

    expect(requests).toEqual([{ sessionID: "root", limit: 20, order: "desc" }])
    expect(store.data.session_message.root.map((message) => message.id)).toEqual([user.id, assistant.id])
    expect(store.data.message.root.map((message) => message.id)).toEqual([user.id, assistant.id])
  })

  test("recovers multiple windowed messages in one session-page request", async () => {
    const user = userMessage("msg_z_user", { sessionID: "root" })
    const second = userMessage("msg_a_user", { sessionID: "root", time: { created: 2 } })
    const requests: { sessionID: string; messageIDs: string[]; cursor?: string }[] = []
    const client = messageClient({
      data: [
        { info: user, parts: [textPart(user.id, { id: "prt_preview_1", text: "preview one" })] },
        { info: second, parts: [textPart(second.id, { id: "prt_preview_2", text: "preview two" })] },
      ],
      response: {
        headers: new Headers({
          "x-windowed-messages": JSON.stringify([
            { messageID: user.id, omittedParts: 1 },
            { messageID: second.id, omittedParts: 1 },
          ]),
        }),
      },
    }) as unknown as OpencodeClient & { sessionRead: { timelinePartsBatch: Function } }
    Object.assign(client, {
      sessionRead: {
        timelinePartsBatch: async (input: { sessionID: string; messageIDs: string[]; cursor?: string }) => {
          requests.push(input)
          return {
            data: {
              data: [
                { messageID: user.id, part: textPart(user.id, { sessionID: "root", id: "prt_recovered_1", text: "complete one" }) },
                { messageID: second.id, part: textPart(second.id, { sessionID: "root", id: "prt_recovered_2", text: "complete two" }) },
              ],
              completeMessageIDs: input.messageIDs,
            },
          }
        },
      },
    })
    const store = createServerSession(client, { retry: retryImmediately })
    store.remember(session("root"))
    store.resume("root")

    await store.sync("root")
    await store.retryTimelineContent("root")

    expect(requests).toHaveLength(1)
    expect(requests[0]?.messageIDs.toSorted()).toEqual([user.id, second.id].toSorted())
    expect(store.data.message_window[user.id]).toBeUndefined()
    expect(store.data.message_window[second.id]).toBeUndefined()
    expect(store.data.part[user.id]?.some((part) => part.id === "prt_recovered_1")).toBe(true)
    expect(store.data.part[second.id]?.some((part) => part.id === "prt_recovered_2")).toBe(true)
  })

  test("drains more than 200 loaded owners through bounded batches without refusing content", async () => {
    const messages = Array.from({ length: 450 }, (_, index) => userMessage(`msg_${String(index).padStart(4, "0")}`, { sessionID: "root", time: { created: index + 1 } }))
    const requests: string[][] = []
    const client = messageClient({
      data: messages.map((info) => ({ info, parts: [] })),
      response: { headers: new Headers({ "x-windowed-messages": JSON.stringify(messages.map((info) => ({ messageID: info.id, omittedParts: 1 }))) }) },
    }) as unknown as OpencodeClient & { sessionRead: { timelinePartsBatch: Function } }
    Object.assign(client, { sessionRead: {
      timelinePartsBatch: async (input: { sessionID: string; messageIDs: string[] }) => {
        requests.push(input.messageIDs)
        return { data: {
          data: input.messageIDs.map((messageID) => ({ messageID, part: textPart(messageID, { sessionID: "root", id: `prt_${messageID}`, text: `complete ${messageID}` }) })),
          completeMessageIDs: input.messageIDs,
        } }
      },
    } })
    const store = createServerSession(client, { retry: retryImmediately })
    store.remember(session("root"))
    store.resume("root")
    await store.sync("root")
    for (let index = 0; index < 200 && store.timelineContentStatus("root").pendingCount; index++) await Promise.resolve()
    expect(requests.map((owners) => owners.length)).toEqual([200, 200, 50])
    expect(new Set(requests.flat()).size).toBe(450)
    expect(store.timelineContentStatus("root")).toEqual({ pendingCount: 0, error: undefined })
    expect(messages.every((message) => store.data.part[message.id]?.[0]?.id === `prt_${message.id}`)).toBe(true)
    store.release("root")
  })

  test("pages a mixed-owner set without gaps, duplicates, or cross-message merges", async () => {
    const first = userMessage("msg_z_user", { sessionID: "root" })
    const second = userMessage("msg_a_user", { sessionID: "root", time: { created: 2 } })
    const requests: { sessionID: string; messageIDs: string[]; cursor?: string }[] = []
    const pageOne = [
      { messageID: first.id, part: textPart(first.id, { sessionID: "root", id: "prt_1", text: "one" }) },
      { messageID: second.id, part: textPart(second.id, { sessionID: "root", id: "prt_2", text: "two" }) },
    ]
    const pageTwo = [
      { messageID: first.id, part: textPart(first.id, { sessionID: "root", id: "prt_3", text: "three" }) },
      { messageID: second.id, part: textPart(second.id, { sessionID: "root", id: "prt_4", text: "four" }) },
    ]
    let pageIndex = 0
    const client = messageClient({
      data: [
        { info: first, parts: [] },
        { info: second, parts: [] },
      ],
      response: {
        headers: new Headers({
          "x-windowed-messages": JSON.stringify([
            { messageID: first.id, omittedParts: 2 },
            { messageID: second.id, omittedParts: 2 },
          ]),
        }),
      },
    }) as unknown as OpencodeClient & { sessionRead: { timelinePartsBatch: Function } }
    Object.assign(client, {
      sessionRead: {
        timelinePartsBatch: async (input: { sessionID: string; messageIDs: string[]; cursor?: string }) => {
          requests.push(input)
          const index = pageIndex++
          return {
            data: {
              data: index === 0 ? pageOne : pageTwo,
              nextCursor: index === 0 ? "cursor-1" : undefined,
              completeMessageIDs: index === 0 ? [] : input.messageIDs,
            },
          }
        },
      },
    })
    const store = createServerSession(client, { retry: retryImmediately })
    store.remember(session("root"))
    store.resume("root")

    await store.sync("root")
    await store.retryTimelineContent("root")

    expect(requests).toHaveLength(2)
    expect(requests[0]?.cursor).toBeUndefined()
    expect(requests[1]?.cursor).toBe("cursor-1")
    expect(requests[0]?.messageIDs).toEqual(requests[1]?.messageIDs)
    expect(store.data.message_window[first.id]).toBeUndefined()
    expect(store.data.message_window[second.id]).toBeUndefined()
    expect(store.data.part[first.id]?.map((part) => part.id)).toContain("prt_1")
    expect(store.data.part[first.id]?.map((part) => part.id)).toContain("prt_3")
    expect(store.data.part[second.id]?.map((part) => part.id)).toContain("prt_2")
    expect(store.data.part[second.id]?.map((part) => part.id)).toContain("prt_4")
    expect(store.data.part[first.id]?.some((part) => part.id === "prt_2" || part.id === "prt_4")).toBe(false)
    expect(store.data.part[second.id]?.some((part) => part.id === "prt_1" || part.id === "prt_3")).toBe(false)
  })

  test("recovery snapshots cannot erase streamed text, restore removed parts, or resurrect removed messages", async () => {
    const first = userMessage("msg_first", { sessionID: "root" })
    const second = userMessage("msg_second", { sessionID: "root", time: { created: 2 } })
    const live = textPart(first.id, { sessionID: "root", id: "prt_live", text: "hello" })
    const removed = textPart(first.id, { sessionID: "root", id: "prt_removed", text: "remove me" })
    const recovered = textPart(first.id, { sessionID: "root", id: "prt_recovered", text: "complete durable content" })
    const tool: Part = { id: "prt_tool", sessionID: "root", messageID: first.id, type: "tool", callID: "call", tool: "bash", state: { status: "pending", input: {}, raw: "" } }
    const completedTool: Part = { ...tool, state: { status: "completed", input: { command: "echo full command" }, output: "full command", title: "echo", metadata: {}, time: { start: 1, end: 2 } } }
    const page = Promise.withResolvers<any>()
    const client = messageClient({
      data: [{ info: first, parts: [live, removed, tool] }, { info: second, parts: [] }],
      response: { headers: new Headers({ "x-windowed-messages": JSON.stringify([first, second].map((info) => ({ messageID: info.id, omittedParts: 1 }))) }) },
    }) as unknown as OpencodeClient & { sessionRead: { timelinePartsBatch: Function } }
    Object.assign(client, { sessionRead: { timelinePartsBatch: () => page.promise } })
    const store = createServerSession(client, { retry: retryImmediately })
    store.remember(session("root"))
    store.resume("root")
    await store.sync("root")
    const hydration = store.retryTimelineContent("root")
    store.apply({ type: "message.part.delta", properties: { sessionID: "root", messageID: first.id, partID: live.id, field: "text", delta: " world", offset: 5 } })
    store.apply({ type: "message.part.removed", properties: { sessionID: "root", messageID: first.id, partID: removed.id } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "root", part: completedTool } })
    store.apply({ type: "message.removed", properties: { sessionID: "root", messageID: second.id } })
    page.resolve({ data: {
      data: [live, removed, recovered, tool, textPart(second.id, { sessionID: "root", id: "prt_resurrected" })].map((part) => ({ messageID: part.messageID, part })),
      completeMessageIDs: [first.id, second.id],
    } })
    await hydration
    expect(store.data.part[first.id]?.find((part) => part.id === live.id)).toMatchObject({ text: "hello world" })
    expect(store.data.part[first.id]?.some((part) => part.id === removed.id)).toBe(false)
    expect(store.data.part[first.id]?.some((part) => part.id === recovered.id)).toBe(true)
    expect(store.data.part[first.id]?.find((part) => part.id === tool.id)).toMatchObject({ state: { status: "completed", input: { command: "echo full command" }, output: "full command" } })
    expect(store.data.part[second.id]).toBeUndefined()
    expect(store.data.message.root?.some((info) => info.id === second.id)).toBe(false)
    expect(store.timelineContentStatus("root")).toEqual({ pendingCount: 0, error: undefined })
    store.release("root")
  })

  test("a refreshed bootstrap window is recovered again without applying the older snapshot", async () => {
    const message = userMessage("msg_window", { sessionID: "root" })
    const initial = textPart(message.id, { sessionID: "root", id: "prt_window", text: "old preview" })
    const refreshed = { ...initial, text: "new preview" }
    const makePage = (part: Part) => ({ data: [{ info: message, parts: [part] }], response: { headers: new Headers({ "x-windowed-messages": JSON.stringify([{ messageID: message.id, omittedParts: 1 }]) }) } })
    const older = Promise.withResolvers<any>()
    let requests = 0
    const client = messageClient(makePage(initial), makePage(refreshed)) as unknown as OpencodeClient & { sessionRead: { timelinePartsBatch: Function } }
    Object.assign(client, { sessionRead: { timelinePartsBatch: () => ++requests === 1 ? older.promise : Promise.resolve({ data: { data: [{ messageID: message.id, part: { ...initial, text: "new complete content" } }], completeMessageIDs: [message.id] } }) } })
    const store = createServerSession(client, { retry: retryImmediately })
    store.remember(session("root"))
    store.resume("root")
    await store.sync("root")
    const hydration = store.retryTimelineContent("root")
    await store.sync("root", { force: true })
    // The obsolete owner set has another server page. Never request it once
    // the replacement bootstrap has installed a new authoritative window.
    older.resolve({ data: { data: [{ messageID: message.id, part: { ...initial, text: "stale complete content" } }], nextCursor: "obsolete-cursor", completeMessageIDs: [] } })
    await hydration
    expect(store.data.part[message.id]?.[0]).not.toMatchObject({ text: "stale complete content" })
    for (let index = 0; index < 100 && store.timelineContentStatus("root").pendingCount; index++) await Promise.resolve()
    expect(requests).toBe(2)
    expect(store.data.part[message.id]?.[0]).toMatchObject({ text: "new complete content" })
    expect(store.timelineContentStatus("root")).toEqual({ pendingCount: 0, error: undefined })
    store.release("root")
  })

  test("reports a missing batch route once at session scope without per-message fallback", async () => {
    const first = userMessage("msg_z_user", { sessionID: "root" })
    const second = userMessage("msg_a_user", { sessionID: "root", time: { created: 2 } })
    const requests: unknown[] = []
    const partRequests: unknown[] = []
    const client = messageClient({
      data: [
        { info: first, parts: [] },
        { info: second, parts: [] },
      ],
      response: {
        headers: new Headers({
          "x-windowed-messages": JSON.stringify([
            { messageID: first.id, omittedParts: 1 },
            { messageID: second.id, omittedParts: 1 },
          ]),
        }),
      },
    }) as unknown as OpencodeClient & { sessionRead: { timelinePartsBatch: Function; parts: Function } }
    Object.assign(client, {
      sessionRead: {
        timelinePartsBatch: async (input: unknown) => {
          requests.push(input)
          return { error: { message: "route not found" }, response: new Response(null, { status: 404 }) }
        },
        parts: async (input: unknown) => {
          partRequests.push(input)
          return { data: { data: [] } }
        },
      },
    })
    const store = createServerSession(client, {
      retry: (task) => retryImmediately(task, { attempts: 1 }),
    })
    store.remember(session("root"))
    store.resume("root")

    await store.sync("root")
    await store.retryTimelineContent("root")

    expect(requests).toHaveLength(1)
    expect(partRequests).toHaveLength(0)
    expect(store.timelineContentStatus("root").pendingCount).toBe(0)
    expect(store.timelineContentStatus("root").error).toBeTruthy()
    expect(store.data.message_window[first.id]?.error).toBeTruthy()
    expect(store.data.message_window[second.id]?.error).toBeTruthy()
  })

  test("queued recovery remains background work and is removed on release before dispatch", async () => {
    const message = userMessage("msg_queued_recovery", { sessionID: "root" })
    const client = messageClient({
      data: [{ info: message, parts: [] }],
      response: { headers: new Headers({ "x-windowed-messages": JSON.stringify([{ messageID: message.id, omittedParts: 1 }]) }) },
    })
    let requested = 0
    Object.assign(client, { sessionRead: { timelinePartsBatch: async () => {
      requested++
      return { data: { data: [], completeMessageIDs: [message.id] } }
    } } })
    const scheduler = createServerRequestScheduler({ concurrency: 3, backgroundConcurrency: 1 })
    const held = Promise.withResolvers<void>()
    const blocker = scheduler.schedule("background", () => held.promise)
    const store = createServerSession(client, { retry: retryImmediately, requests: scheduler })
    try {
      store.remember(session("root"))
      store.resume("root")
      await store.sync("root")
      const hydration = store.retryTimelineContent("root")
      expect(scheduler.snapshot().queuedByKind["session-timeline-content"]).toBe(1)
      expect(scheduler.promote("session:root", "critical")).toBe(false)
      store.release("root")
      expect(scheduler.snapshot().queuedByKind["session-timeline-content"] ?? 0).toBe(0)
      await hydration
      expect(requested).toBe(0)
      expect(store.timelineContentStatus("root")).toEqual({ pendingCount: 1, error: undefined })
    } finally {
      held.resolve()
      await blocker
      store.release("root")
    }
  })

  test("release and immediate reactivation fence an admitted recovery even if transport ignores abort", async () => {
    const message = userMessage("msg_reactivated_recovery", { sessionID: "root" })
    const client = messageClient({
      data: [{ info: message, parts: [] }],
      response: { headers: new Headers({ "x-windowed-messages": JSON.stringify([{ messageID: message.id, omittedParts: 1 }]) }) },
    })
    const old = Promise.withResolvers<any>()
    const fresh = Promise.withResolvers<any>()
    const started = Promise.withResolvers<void>()
    const restarted = Promise.withResolvers<void>()
    const signals: Array<AbortSignal | undefined> = []
    Object.assign(client, { sessionRead: { timelinePartsBatch: (_input: unknown, options?: { signal?: AbortSignal }) => {
      signals.push(options?.signal)
      if (signals.length === 1) { started.resolve(); return old.promise }
      restarted.resolve()
      return fresh.promise
    } } })
    const store = createServerSession(client, { retry: retryImmediately })
    store.remember(session("root"))
    store.resume("root")
    await store.sync("root")
    const hydration = store.retryTimelineContent("root")
    await started.promise
    store.release("root")
    store.resume("root")
    expect(signals[0]?.aborted).toBe(true)
    expect(signals).toHaveLength(1)
    old.resolve({ data: { data: [{ messageID: message.id, part: textPart(message.id, { sessionID: "root", id: "prt_obsolete", text: "obsolete" }) }], completeMessageIDs: [message.id] } })
    await hydration
    expect(store.data.part[message.id]?.some((part) => part.id === "prt_obsolete") ?? false).toBe(false)
    await restarted.promise
    expect(signals[1]?.aborted).toBe(false)
    fresh.resolve({ data: { data: [{ messageID: message.id, part: textPart(message.id, { sessionID: "root", id: "prt_fresh", text: "fresh" }) }], completeMessageIDs: [message.id] } })
    await store.retryTimelineContent("root")
    expect(store.data.part[message.id]?.map((part) => part.id)).toEqual(["prt_fresh"])
    expect(store.timelineContentStatus("root")).toEqual({ pendingCount: 0, error: undefined })
    store.release("root")
  })

  test("discards a recovery page after the session generation changes", async () => {
    const message = userMessage("msg_z_user", { sessionID: "root" })
    const pendingResponse = Promise.withResolvers<any>()
    const requestStarted = Promise.withResolvers<void>()
    let requested = 0
    const client = messageClient({
      data: [{ info: message, parts: [] }],
      response: {
        headers: new Headers({
          "x-windowed-messages": JSON.stringify([{ messageID: message.id, omittedParts: 1 }]),
        }),
      },
    }) as unknown as OpencodeClient & { sessionRead: { timelinePartsBatch: Function } }
    Object.assign(client, {
      sessionRead: {
        timelinePartsBatch: () => {
          requested++
          requestStarted.resolve()
          return pendingResponse.promise
        },
      },
    })
    const store = createServerSession(client, { retry: retryImmediately })
    store.remember(session("root"))
    store.resume("root")
    await store.sync("root")
    const hydration = store.retryTimelineContent("root")
    await requestStarted.promise
    expect(requested).toBe(1)

    store.release("root")
    const releasedWindow = store.data.message_window[message.id]
    pendingResponse.resolve({
      data: {
        data: [{ messageID: message.id, part: textPart(message.id, { id: "prt_stale", text: "stale" }) }],
        completeMessageIDs: [message.id],
      },
    })
    await hydration
    expect(store.data.part[message.id]).toBeUndefined()
    expect(store.data.message_window[message.id]).toEqual(releasedWindow)
  })

  test("returns progressive message detail without hydrating shared timeline state", async () => {
    const partial = {
      id: "msg_a_assistant",
      type: "assistant",
      content: [{ type: "text", text: "preview…" }],
      time: { created: 2 },
    }
    const page = {
      data: [{ partID: "prt_large", type: "text", offset: 0, totalChars: 50_000, text: "x".repeat(1024) }],
      nextCursor: "bounded-next-page",
    }
    const requests: unknown[] = []
    const client = {
      sessionRead: {
        parts: async (input: unknown) => {
          requests.push(input)
          return { data: page }
        },
      },
    } as unknown as OpencodeClient
    const messageApi = {
      list: async () => ({
        data: [partial],
        windowed: [{ messageID: partial.id, omittedContentItems: 79_936, truncatedStrings: 1 }],
        bytes: 256,
        cursor: { previous: null, next: null },
      }),
    } as unknown as MessageApi
    const store = createServerSession(client, {} as SessionApi, messageApi)
    store.remember(session("root"))

    await store.sync("root")
    const messages = store.data.message.root
    const parts = store.data.part[partial.id]
    const omissions = store.data.message_window[partial.id]

    const result = await store.inspectMessageParts("root", partial.id)

    expect(requests).toEqual([{ sessionID: "root", messageID: partial.id }])
    expect(result).toEqual(page)
    expect(store.data.message.root).toBe(messages)
    expect(store.data.part[partial.id]).toBe(parts)
    expect(store.data.message_window[partial.id]).toBe(omissions)
  })

  test("extends a current page to include the user for split assistant turns", async () => {
    const user = { id: "msg_1_user", type: "user", text: "hello", time: { created: 1 } } as const
    const assistant = (id: string, created: number) => ({
      id,
      type: "assistant" as const,
      agent: "build",
      model: { id: "model", providerID: "provider" },
      content: [{ type: "text" as const, text: id }],
      time: { created, completed: created },
    })
    const assistants = [
      assistant("msg_2_assistant", 2),
      assistant("msg_3_assistant", 3),
      assistant("msg_4_assistant", 4),
    ]
    const pages = [
      { data: assistants.slice(1).toReversed(), cursor: { previous: null, next: "older" } },
      { data: [assistants[0], user], cursor: { previous: null, next: null } },
    ]
    const requests: unknown[] = []
    const messageApi = {
      list: async (input: unknown) => {
        requests.push(input)
        return pages.shift()!
      },
    } as unknown as MessageApi
    const store = createServerSession({} as OpencodeClient, {} as SessionApi, messageApi)
    store.remember(session("root"))

    await store.sync("root")

    expect(requests).toEqual([
      { sessionID: "root", limit: 20, order: "desc" },
      { sessionID: "root", limit: 20, cursor: "older" },
    ])
    expect(store.data.message.root.map((message) => message.id)).toEqual([
      user.id,
      ...assistants.map((item) => item.id),
    ])
    expect(assistants.map((item) => store.data.part[item.id]?.[0]?.type)).toEqual(["text", "text", "text"])
  })

  test("extends a current page to include an explicit synthetic causal root", async () => {
    const user = {
      id: "msg_root",
      type: "user" as const,
      text: "root request",
      provenance: { owner: "user" as const, source: "prompt" },
      time: { created: 1 },
    }
    const continuation = {
      id: "msg_goal",
      type: "synthetic" as const,
      sessionID: "root",
      text: "continue",
      provenance: {
        owner: "host" as const,
        source: "goal.continuation",
        sourceMessageID: user.id,
        ref: "reservation-1",
      },
      time: { created: 2 },
    }
    const assistant = {
      id: "msg_assistant",
      type: "assistant" as const,
      agent: "build",
      model: { id: "model", providerID: "provider" },
      content: [{ type: "text" as const, text: "continued" }],
      time: { created: 3, completed: 4 },
    }
    const pages = [
      { data: [assistant, continuation], cursor: { previous: null, next: "older" } },
      { data: [user], cursor: { previous: null, next: null } },
    ]
    const requests: unknown[] = []
    const messageApi = {
      list: async (input: unknown) => {
        requests.push(input)
        return pages.shift()!
      },
    } as unknown as MessageApi
    const store = createServerSession({} as OpencodeClient, {} as SessionApi, messageApi)
    store.remember(session("root"))

    await store.sync("root")

    expect(requests).toEqual([
      { sessionID: "root", limit: 20, order: "desc" },
      { sessionID: "root", limit: 20, cursor: "older" },
    ])
    expect(store.data.session_message.root).toMatchObject([
      { id: user.id, type: "user", provenance: user.provenance },
      { id: continuation.id, type: "synthetic", provenance: continuation.provenance },
      { id: assistant.id, type: "assistant" },
    ])
  })

  test("does not let historical state-shaped rows suppress older worker-root hydration", async () => {
    const user = {
      id: "msg_state_root",
      type: "user" as const,
      text: "root request",
      provenance: { owner: "user" as const, source: "prompt" },
      time: { created: 1 },
    }
    const state = {
      id: "msg_state_projection",
      type: "synthetic" as const,
      text: '<goal_progress state="current" />',
      provenance: {
        owner: "host" as const,
        source: "goal.progress",
        ref: "goal-state:pagination",
        lifetime: "historical" as const,
      },
      time: { created: 2 },
    }
    const assistant = {
      id: "msg_state_assistant",
      type: "assistant" as const,
      agent: "build",
      model: { id: "model", providerID: "provider" },
      content: [{ type: "text" as const, text: "response" }],
      time: { created: 3, completed: 4 },
    }
    const pages = [
      { data: [assistant, state], cursor: { previous: null, next: "older" } },
      { data: [user], cursor: { previous: null, next: null } },
    ]
    const requests: unknown[] = []
    const messageApi = {
      list: async (input: unknown) => {
        requests.push(input)
        return pages.shift()!
      },
    } as unknown as MessageApi
    const store = createServerSession({} as OpencodeClient, {} as SessionApi, messageApi)
    store.remember(session("root"))

    await store.sync("root")

    expect(requests).toEqual([
      { sessionID: "root", limit: 20, order: "desc" },
      { sessionID: "root", limit: 20, cursor: "older" },
    ])
    expect(store.data.session_message.root.map((message) => message.id)).toEqual([user.id, state.id, assistant.id])
    expect(store.data.message.root.find((message) => message.id === assistant.id)).toMatchObject({
      role: "assistant",
      parentID: user.id,
    })
  })

  test("indexes V1 messages for the current timeline projection", async () => {
    const user = userMessage("message-1", { sessionID: "root" })
    const assistant = assistantMessage("message-2", user.id, { sessionID: "root" })
    const client = messageClient(
      response([
        { info: user, parts: [textPart(user.id, { sessionID: "root" })] },
        { info: assistant, parts: [textPart(assistant.id, { sessionID: "root" })] },
      ]),
    )
    const messageApi = {
      list: () => {
        throw new Error("current message endpoint called")
      },
    } as unknown as MessageApi
    const store = createServerSession(client, {} as SessionApi, messageApi, {
      protocol: Promise.resolve("v1"),
    })
    store.remember(session("root"))

    await store.sync("root")

    const structureChange = store.structureChange("root")
    const hydratedRevision = structureChange().revision

    expect(store.data.message.root.map((message) => message.id)).toEqual([user.id, assistant.id])
    expect(store.data.session_message.root).toMatchObject([
      { id: user.id, type: "user", text: "text" },
      { id: assistant.id, type: "assistant" },
    ])

    const next = userMessage("message-3", { sessionID: "root", time: { created: 3 } })
    store.apply({ type: "message.updated", properties: { info: next } })
    expect(store.data.session_message.root.map((message) => message.id)).toEqual([user.id, assistant.id, next.id])
    expect(structureChange()).toMatchObject({
      revision: hydratedRevision + 1,
      operation: { kind: "append", message: { id: next.id, type: "user" } },
    })

    store.apply({ type: "message.removed", properties: { sessionID: "root", messageID: next.id } })
    expect(store.data.session_message.root.map((message) => message.id)).toEqual([user.id, assistant.id])
    expect(structureChange()).toMatchObject({ operation: { kind: "reset" } })
  })

  test("backfills an assistant-only initial page through its user root", async () => {
    const user = userMessage("message-1")
    const assistants = [assistantMessage("message-2", user.id), assistantMessage("message-3", user.id)]
    const client = rootMessageClient(
      [
        response(
          assistants.map((info) => ({ info, parts: [] })),
          "older",
        ),
      ],
      [singleResponse(user)],
    )
    const store = createServerSession(client)

    await store.sync("child")

    expect(client.requests).toEqual([{ sessionID: "child", limit: 20, before: undefined }])
    expect(client.rootRequests).toEqual([{ sessionID: "child", messageID: user.id }])
    expect(store.data.message.child).toEqual([user, ...assistants])
    expect(store.history.more("child")).toBe(true)
  })

  test("keeps assistant history when its deleted parent cannot be backfilled", async () => {
    const missing = Promise.withResolvers<SingleMessageResponse>()
    const assistant = assistantMessage("message-2", "message-missing")
    const client = rootMessageClient([response([{ info: assistant, parts: [] }], "older")], [missing.promise])
    const store = createServerSession(client)
    const loading = store.sync("child")
    await client.rootRequested(1)

    missing.reject(new Error("Message not found: message-missing", { cause: { status: 404 } }))
    await loading

    expect(client.rootRequests).toEqual([{ sessionID: "child", messageID: "message-missing" }])
    expect(store.data.message.child).toEqual([assistant])
    expect(store.history.more("child")).toBe(true)
  })

  test("drops a cached parent when a forced refresh confirms it was deleted", async () => {
    const missing = Promise.withResolvers<SingleMessageResponse>()
    const parent = userMessage("message-1")
    const part = textPart(parent.id)
    const assistant = assistantMessage("message-2", parent.id)
    const client = rootMessageClient(
      [
        response([
          { info: parent, parts: [part] },
          { info: assistant, parts: [] },
        ]),
        response([{ info: assistant, parts: [] }], "older"),
      ],
      [missing.promise],
    )
    const store = createServerSession(client)
    await store.sync("child")
    const loading = store.sync("child", { force: true })
    await client.rootRequested(1)

    missing.reject(new Error(`Message not found: ${parent.id}`, { cause: { status: 404 } }))
    await loading

    expect(store.data.message.child).toEqual([assistant])
    expect(store.data.part[parent.id]).toBeUndefined()
  })

  test("does not let an optimistic user suppress initial root backfill", async () => {
    const user = userMessage("message-1")
    const part = textPart(user.id)
    const assistants = [assistantMessage("message-2", user.id), assistantMessage("message-3", user.id)]
    const client = rootMessageClient(
      [
        response(
          assistants.map((info) => ({ info, parts: [] })),
          "older",
        ),
      ],
      [singleResponse(user)],
    )
    const store = createServerSession(client)
    store.optimistic.add({ sessionID: "child", message: user, parts: [part] })

    await store.sync("child")
    store.optimistic.remove({ sessionID: "child", messageID: user.id })

    expect(client.requests).toHaveLength(1)
    expect(client.rootRequests).toHaveLength(1)
    expect(store.data.message.child).toEqual([user, ...assistants])
  })

  test("backfills the parent of fetched assistants when another user is cached", async () => {
    const unrelated = userMessage("message-0", { time: { created: 0 } })
    const user = userMessage("message-1")
    const assistants = [assistantMessage("message-2", user.id), assistantMessage("message-3", user.id)]
    const client = rootMessageClient(
      [
        response([{ info: unrelated, parts: [] }]),
        response(
          assistants.map((info) => ({ info, parts: [] })),
          "older",
        ),
      ],
      [singleResponse(user)],
    )
    const store = createServerSession(client)
    await store.sync("child")

    await store.sync("child", { force: true })

    expect(client.requests).toHaveLength(2)
    expect(client.rootRequests).toHaveLength(1)
    expect(store.data.message.child).toEqual([unrelated, user, ...assistants])
  })

  test("preserves cached history between an injected parent and the page boundary", async () => {
    const user = userMessage("message-1")
    const cached = userMessage("message-3", { time: { created: 3 } })
    const assistant = assistantMessage("message-4", user.id)
    const client = rootMessageClient(
      [response([{ info: cached, parts: [] }]), response([{ info: assistant, parts: [] }], "older")],
      [singleResponse(user)],
    )
    const store = createServerSession(client)
    await store.sync("child")

    await store.sync("child", { force: true })

    expect(store.data.message.child).toEqual([user, cached, assistant])
  })

  test("refreshes a cached parent omitted by an assistant-only replacement page", async () => {
    const stale = userMessage("message-1", { summary: { title: "stale", diffs: [] } })
    const fresh = { ...stale, summary: { title: "fresh", diffs: [] } }
    const stalePart = textPart(stale.id, { text: "stale" })
    const freshPart = { ...stalePart, text: "fresh" }
    const assistant = assistantMessage("message-2", stale.id)
    const client = rootMessageClient(
      [response([{ info: stale, parts: [stalePart] }]), response([{ info: assistant, parts: [] }], "older")],
      [singleResponse(fresh, [freshPart])],
    )
    const store = createServerSession(client)
    await store.sync("child")

    await store.sync("child", { force: true })

    expect(client.rootRequests).toEqual([{ sessionID: "child", messageID: stale.id }])
    expect(store.data.message.child).toEqual([fresh, assistant])
    expect(store.data.part[stale.id]).toEqual([freshPart])
  })

  test("refreshes a confirmed optimistic parent while preserving pending parts", async () => {
    const stale = userMessage("message-1", { summary: { title: "stale", diffs: [] } })
    const fresh = { ...stale, summary: { title: "fresh", diffs: [] } }
    const confirmed = textPart(stale.id, { id: "confirmed", text: "stale" })
    const refreshed = { ...confirmed, text: "fresh" }
    const pending = textPart(stale.id, { id: "pending", text: "pending" })
    const assistant = assistantMessage("message-2", stale.id)
    const client = rootMessageClient(
      [response([{ info: stale, parts: [confirmed] }]), response([{ info: assistant, parts: [] }], "older")],
      [singleResponse(fresh, [refreshed])],
    )
    const store = createServerSession(client)
    store.optimistic.add({ sessionID: "child", message: stale, parts: [confirmed, pending] })
    await store.sync("child")

    await store.sync("child", { force: true })

    expect(client.rootRequests).toEqual([{ sessionID: "child", messageID: stale.id }])
    expect(store.data.message.child).toEqual([fresh, assistant])
    expect(store.data.part[stale.id]).toEqual([refreshed, pending])
  })

  test("uses a parent received by SSE during the replacement load", async () => {
    const pending = deferredResponse()
    const user = userMessage("message-1")
    const assistant = assistantMessage("message-2", user.id)
    const client = rootMessageClient([pending.promise], [])
    const store = createServerSession(client)
    const loading = store.sync("child")

    store.apply({ type: "message.updated", properties: { info: user } })
    pending.resolve(response([{ info: assistant, parts: [] }], "older"))
    await loading

    expect(client.rootRequests).toEqual([])
    expect(store.data.message.child).toEqual([user, assistant])
  })

  test("uses a successful retry over events received by a failed backfill attempt", async () => {
    const failed = deferredResponse()
    const user = userMessage("message-1")
    const live = { ...user, agent: "stale" }
    const assistants = [assistantMessage("message-2", user.id), assistantMessage("message-3", user.id)]
    const client = rootMessageClient(
      [
        response(
          assistants.map((info) => ({ info, parts: [] })),
          "older",
        ),
      ],
      [failed.promise.then((result) => ({ data: result.data[0]! })), singleResponse(user)],
    )
    const store = createServerSession(client, { retry: retryImmediately })
    const loading = store.sync("child")
    await client.rootRequested(1)

    store.apply({ type: "message.updated", properties: { info: live } })
    failed.reject(new Error("retry"))
    await loading

    expect(client.requests).toHaveLength(1)
    expect(client.rootRequests).toHaveLength(2)
    expect(store.data.message.child).toEqual([user, ...assistants])
  })

  test("preserves newer-page events across a failed parent retry", async () => {
    const failed = deferredResponse()
    const user = userMessage("message-1")
    const assistant = assistantMessage("message-2", user.id)
    const live = { ...assistant, cost: 1 }
    const client = rootMessageClient(
      [response([{ info: assistant, parts: [] }], "older")],
      [failed.promise.then((result) => ({ data: result.data[0]! })), singleResponse(user)],
    )
    const store = createServerSession(client, { retry: retryImmediately })
    const loading = store.sync("child")
    await client.rootRequested(1)

    store.apply({ type: "message.updated", properties: { info: live } })
    failed.reject(new Error("retry"))
    await loading

    expect(store.data.message.child).toEqual([user, live])
  })

  test("preserves unrelated message events across a failed parent retry", async () => {
    const failed = deferredResponse()
    const user = userMessage("message-1")
    const assistant = assistantMessage("message-2", user.id)
    const live = userMessage("message-4", { time: { created: 4 } })
    const client = rootMessageClient(
      [response([{ info: assistant, parts: [] }], "older")],
      [failed.promise.then((result) => ({ data: result.data[0]! })), singleResponse(user)],
    )
    const store = createServerSession(client, { retry: retryImmediately })
    const loading = store.sync("child")
    await client.rootRequested(1)

    store.apply({ type: "message.updated", properties: { info: live } })
    failed.reject(new Error("retry"))
    await loading

    expect(store.data.message.child).toEqual([user, assistant, live])
  })

  test("preserves newer-page part events across a failed parent retry", async () => {
    const failed = deferredResponse()
    const user = userMessage("message-1")
    const assistant = assistantMessage("message-2", user.id)
    const stale = textPart(assistant.id, { text: "stale" })
    const live = { ...stale, text: "live" }
    const client = rootMessageClient(
      [response([{ info: assistant, parts: [stale] }], "older")],
      [failed.promise.then((result) => ({ data: result.data[0]! })), singleResponse(user)],
    )
    const store = createServerSession(client, { retry: retryImmediately })
    const loading = store.sync("child")
    await client.rootRequested(1)

    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part: live, time: 2 } })
    failed.reject(new Error("retry"))
    await loading

    expect(store.data.part[assistant.id]).toEqual([live])
  })

  test("merges live events into the initial page", async () => {
    const pending = deferredResponse()
    const user = userMessage("message-1")
    const live = userMessage("message-2", { time: { created: 2 } })
    const livePart = textPart(live.id, { text: "live" })
    const store = createServerSession(messageClient(pending.promise))
    const loading = store.sync("child")

    store.apply({ type: "message.updated", properties: { info: live } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part: livePart, time: 2 } })
    pending.resolve(response([{ info: user, parts: [] }]))
    await loading

    expect(store.data.message.child).toEqual([user, live])
    expect(store.data.part[live.id]).toEqual([livePart])
  })

  test("preserves same-ID live updates over the initial page", async () => {
    const pending = deferredResponse()
    const fetched = userMessage("message")
    const fetchedPart = textPart(fetched.id, { text: "fetched" })
    const live = { ...fetched, time: { created: 2 } }
    const livePart = { ...fetchedPart, text: "live" }
    const store = createServerSession(messageClient(pending.promise))
    const loading = store.sync("child")

    store.apply({ type: "message.updated", properties: { info: live } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part: livePart, time: 2 } })
    pending.resolve(response([{ info: fetched, parts: [fetchedPart] }]))
    await loading

    expect(store.data.message.child).toEqual([live])
    expect(store.data.part[live.id]).toEqual([livePart])
  })

  test("preserves removals received during the initial load", async () => {
    const pending = deferredResponse()
    const removed = userMessage("message-1")
    const kept = { ...removed, id: "message-2" }
    const part = textPart(kept.id, { text: "removed" })
    const store = createServerSession(messageClient(pending.promise))
    const loading = store.sync("child")

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: removed.id } })
    store.apply({
      type: "message.part.removed",
      properties: { sessionID: "child", messageID: kept.id, partID: part.id },
    })
    pending.resolve(
      response([
        { info: removed, parts: [] },
        { info: kept, parts: [part] },
      ]),
    )
    await loading

    expect(store.data.message.child).toEqual([kept])
    expect(store.data.part[kept.id]).toBeUndefined()
  })

  test("keeps removal tracking isolated across load generations", async () => {
    const firstResponse = deferredResponse()
    const secondResponse = deferredResponse()
    const message = userMessage("message")
    const store = createServerSession(messageClient(firstResponse.promise, secondResponse.promise))
    const first = store.sync("child")

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })
    store.apply({
      type: "session.deleted",
      properties: { sessionID: "child", info: session("child", "root") },
    })
    const second = store.sync("child")

    firstResponse.resolve(response())
    await first
    secondResponse.resolve(response([{ info: message, parts: [] }]))
    await second

    expect(store.data.message.child).toEqual([message])
  })

  test("tracks removals in a replacement load generation", async () => {
    const firstResponse = deferredResponse()
    const secondResponse = deferredResponse()
    const message = userMessage("message")
    const store = createServerSession(messageClient(firstResponse.promise, secondResponse.promise))
    const first = store.sync("child")
    store.apply({
      type: "session.deleted",
      properties: { sessionID: "child", info: session("child", "root") },
    })
    const second = store.sync("child")

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })
    firstResponse.resolve(response())
    await first
    secondResponse.resolve(response([{ info: message, parts: [] }]))
    await second

    expect(store.data.message.child).toEqual([])
  })

  test("preserves remove then re-add when a refresh omits the message", async () => {
    const pending = deferredResponse()
    const message = userMessage("message")
    const store = createServerSession(messageClient(response([{ info: message, parts: [] }]), pending.promise))
    await store.sync("child")
    const refreshing = store.sync("child", { force: true })

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })
    store.apply({ type: "message.updated", properties: { info: message } })
    pending.resolve(response())
    await refreshing

    expect(store.data.message.child).toEqual([message])
  })

  test("preserves a re-added message without restoring removed parts", async () => {
    const pending = deferredResponse()
    const message = userMessage("message")
    const part = textPart(message.id, { text: "stale" })
    const store = createServerSession(messageClient(response([{ info: message, parts: [] }]), pending.promise))
    await store.sync("child")
    const refreshing = store.sync("child", { force: true })

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })
    store.apply({ type: "message.updated", properties: { info: message } })
    pending.resolve(response([{ info: message, parts: [part] }]))
    await refreshing

    expect(store.data.message.child).toEqual([message])
    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("preserves optimistic parts re-added after removal during a refresh", async () => {
    const pending = deferredResponse()
    const message = userMessage("message")
    const stale = textPart(message.id, { id: "stale", text: "stale" })
    const part = textPart(message.id, { id: "optimistic", text: "optimistic" })
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [] }]), pending.promise, response()),
    )
    await store.sync("child")
    const refreshing = store.sync("child", { force: true })

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })
    store.optimistic.add({ sessionID: "child", message, parts: [part] })
    pending.resolve(response([{ info: message, parts: [stale] }]))
    await refreshing

    expect(store.data.message.child).toEqual([message])
    expect(store.data.part[message.id]).toEqual([part])

    await store.sync("child", { force: true })
    expect(store.data.message.child).toEqual([message])
    expect(store.data.part[message.id]).toEqual([part])
  })

  test("drops stale event content omitted by a complete initial page", async () => {
    const stale = userMessage("stale")
    const store = createServerSession(messageClient(response()))
    store.apply({ type: "message.updated", properties: { info: stale } })

    await store.sync("child")

    expect(store.data.message.child).toEqual([])
  })

  test("preserves event content outside an incomplete initial page", async () => {
    const live = userMessage("message-1")
    const fetched = userMessage("message-2", { time: { created: 2 } })
    const store = createServerSession(messageClient(response([{ info: fetched, parts: [] }], "older")))
    store.apply({ type: "message.updated", properties: { info: live } })

    await store.sync("child")

    expect(store.data.message.child).toEqual([live, fetched])
  })

  test("does not restore removed optimistic content on refresh", async () => {
    const message = userMessage("message")
    const part = textPart(message.id, { text: "removed" })
    const kept = { ...message, id: "kept" }
    const keptPart = { ...part, id: "kept-part", messageID: kept.id }
    const store = createServerSession(messageClient(response([{ info: kept, parts: [] }])))
    store.optimistic.add({ sessionID: "child", message, parts: [part] })
    store.optimistic.add({ sessionID: "child", message: kept, parts: [keptPart] })

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })
    store.apply({
      type: "message.part.removed",
      properties: { sessionID: "child", messageID: kept.id, partID: keptPart.id },
    })
    await store.sync("child", { force: true })

    expect(store.data.message.child).toEqual([kept])
    expect(store.data.part[message.id]).toBeUndefined()
    expect(store.data.part[kept.id]).toBeUndefined()
  })

  test("replaces confirmed optimistic content with the initial page", async () => {
    const optimistic = userMessage("message")
    const fetched = { ...optimistic, time: { created: 2 } }
    const store = createServerSession(messageClient(response([{ info: fetched, parts: [] }])))
    store.optimistic.add({ sessionID: "child", message: optimistic, parts: [] })

    await store.sync("child")

    expect(store.data.message.child).toEqual([fetched])
  })

  test("replaces a confirmed optimistic part with fetched content", async () => {
    const pending = deferredResponse()
    const message = userMessage("message")
    const optimistic = textPart(message.id, { text: "optimistic" })
    const fetched = { ...optimistic, text: "fetched" }
    const store = createServerSession(messageClient(pending.promise))
    const loading = store.sync("child")

    store.optimistic.add({ sessionID: "child", message, parts: [optimistic] })
    pending.resolve(response([{ info: message, parts: [fetched] }]))
    await loading

    expect(store.data.part[message.id]).toEqual([fetched])
  })

  test("rolls back only unconfirmed optimistic parts", async () => {
    const pending = deferredResponse()
    const message = userMessage("message")
    const confirmed = textPart(message.id, { id: "confirmed", text: "confirmed" })
    const pendingPart = textPart(message.id, { id: "pending", text: "pending" })
    const store = createServerSession(messageClient(pending.promise))
    const loading = store.sync("child")
    store.optimistic.add({ sessionID: "child", message, parts: [confirmed, pendingPart] })

    pending.resolve(response([{ info: message, parts: [confirmed] }]))
    await loading
    store.optimistic.remove({ sessionID: "child", messageID: message.id })

    expect(store.data.message.child).toEqual([message])
    expect(store.data.part[message.id]).toEqual([confirmed])
  })

  test("updates confirmed optimistic parts from later pages", async () => {
    const message = userMessage("message")
    const confirmed = textPart(message.id, { id: "confirmed", text: "first" })
    const updated = { ...confirmed, text: "updated" }
    const pendingPart = textPart(message.id, { id: "pending", text: "pending" })
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [confirmed] }]), response([{ info: message, parts: [updated] }])),
    )
    store.optimistic.add({ sessionID: "child", message, parts: [confirmed, pendingPart] })
    await store.sync("child")

    await store.sync("child", { force: true })
    store.optimistic.remove({ sessionID: "child", messageID: message.id })

    expect(store.data.part[message.id]).toEqual([updated])
  })

  test("does not restore a confirmed optimistic part after its removal event", async () => {
    const message = userMessage("message")
    const confirmed = textPart(message.id, { id: "confirmed", text: "confirmed" })
    const pendingPart = textPart(message.id, { id: "pending", text: "pending" })
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [confirmed] }]), response([{ info: message, parts: [] }])),
    )
    store.optimistic.add({ sessionID: "child", message, parts: [confirmed, pendingPart] })
    await store.sync("child")
    store.apply({
      type: "message.part.removed",
      properties: { sessionID: "child", messageID: message.id, partID: confirmed.id },
    })

    await store.sync("child", { force: true })

    expect(store.data.part[message.id]).toEqual([pendingPart])
  })

  test("clears delta buffers when removing optimistic content", () => {
    const message = userMessage("message")
    const part = textPart(message.id, { text: "optimistic" })
    const store = setup({ child: session("child") }).store
    store.optimistic.add({ sessionID: "child", message, parts: [part] })
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: part.id, field: "text", delta: " delta" },
    })

    store.optimistic.remove({ sessionID: "child", messageID: message.id })

    expect(store.data.part[message.id]).toBeUndefined()
    expect(store.data.part_text_accum_delta[part.id]).toBeUndefined()
  })

  test("does not remove content confirmed by a message event", () => {
    const message = userMessage("message")
    const part = textPart(message.id)
    const store = setup({ child: session("child") }).store
    store.optimistic.add({ sessionID: "child", message, parts: [part] })
    store.apply({ type: "message.updated", properties: { sessionID: "child", info: message } })

    store.optimistic.remove({ sessionID: "child", messageID: message.id })

    expect(store.data.message.child).toEqual([message])
    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("does not remove parts confirmed by part events", () => {
    const message = userMessage("message")
    const part = textPart(message.id)
    const store = setup({ child: session("child") }).store
    store.optimistic.add({ sessionID: "child", message, parts: [part] })
    store.apply({ type: "message.updated", properties: { sessionID: "child", info: message } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part, time: 2 } })

    store.optimistic.remove({ sessionID: "child", messageID: message.id })

    expect(store.data.message.child).toEqual([message])
    expect(store.data.part[message.id]).toEqual([part])
  })

  test("treats a part event as confirmation when it precedes the message event", () => {
    const message = userMessage("message")
    const part = textPart(message.id)
    const store = setup({ child: session("child") }).store
    store.optimistic.add({ sessionID: "child", message, parts: [part] })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part, time: 2 } })

    store.optimistic.remove({ sessionID: "child", messageID: message.id })

    expect(store.data.message.child).toEqual([message])
    expect(store.data.part[message.id]).toEqual([part])
  })

  test("clears stale parts when the initial page has none", async () => {
    const pending = deferredResponse()
    const message = userMessage("message")
    const part = textPart(message.id, { text: "stale" })
    const store = createServerSession(messageClient(pending.promise))
    store.apply({ type: "message.updated", properties: { info: message } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part, time: 1 } })
    const loading = store.sync("child")

    pending.resolve(response([{ info: message, parts: [] }]))
    await loading

    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("clears delta buffers for parts omitted by the initial page", async () => {
    const pending = deferredResponse()
    const message = userMessage("message")
    const kept = textPart(message.id, { id: "part-1", text: "kept" })
    const removed: Part = { ...kept, id: "part-2", text: "removed" }
    const store = createServerSession(messageClient(pending.promise))
    store.apply({ type: "message.updated", properties: { info: message } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part: kept, time: 1 } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part: removed, time: 1 } })
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: removed.id, field: "text", delta: " delta" },
    })
    const loading = store.sync("child")

    pending.resolve(response([{ info: message, parts: [kept] }]))
    await loading

    expect(store.data.part[message.id]).toEqual([kept])
    expect(store.data.part_text_accum_delta[removed.id]).toBeUndefined()
  })

  test("clears a stale delta buffer when a refresh replaces its part", async () => {
    const message = userMessage("message")
    const stale = textPart(message.id, { text: "stale" })
    const fetched = { ...stale, text: "fetched" }
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [stale] }]), response([{ info: message, parts: [fetched] }])),
    )
    await store.sync("child")
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: stale.id, field: "text", delta: " delta" },
    })

    await store.sync("child", { force: true })

    expect(store.data.part[message.id]).toEqual([fetched])
    expect(store.data.part_text_accum_delta[stale.id]).toBeUndefined()
  })

  test("preserves a non-durable delta received before refresh", async () => {
    const message = userMessage("message")
    const part = textPart(message.id, { text: "stale" })
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [part] }]), response([{ info: message, parts: [{ ...part }] }])),
    )
    await store.sync("child")
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: part.id, field: "text", delta: " delta" },
    })

    await store.sync("child", { force: true })

    expect(store.data.part[message.id]).toEqual([{ ...part, text: "stale delta" }])
    expect(store.data.part_text_accum_delta[part.id]).toBeUndefined()
  })

  test("accepts fetched text that intentionally replaces an accumulated prefix", async () => {
    const message = userMessage("message")
    const part = textPart(message.id, { text: "abc" })
    const fetched = { ...part, text: "ab" }
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [part] }]), response([{ info: message, parts: [fetched] }])),
    )
    await store.sync("child")
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: part.id, field: "text", delta: "def" },
    })

    await store.sync("child", { force: true })

    expect(store.data.part[message.id]).toEqual([fetched])
    expect(store.data.part_text_accum_delta[part.id]).toBeUndefined()
  })

  test("preserves an unpersisted delta suffix after partial server catch-up", async () => {
    const message = userMessage("message")
    const part = textPart(message.id, { text: "a" })
    const fetched = { ...part, text: "ab" }
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [part] }]), response([{ info: message, parts: [fetched] }])),
    )
    await store.sync("child")
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: part.id, field: "text", delta: "bc" },
    })

    await store.sync("child", { force: true })

    expect(store.data.part[message.id]).toEqual([{ ...part, text: "abc" }])
    expect(store.data.part_text_accum_delta[part.id]).toBeUndefined()
  })

  test("clears delta state after exact server catch-up", async () => {
    const message = userMessage("message")
    const part = textPart(message.id, { text: "a" })
    const fetched = { ...part, text: "ab" }
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [part] }]), response([{ info: message, parts: [fetched] }])),
    )
    await store.sync("child")
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: part.id, field: "text", delta: "b" },
    })

    await store.sync("child", { force: true })

    expect(store.data.part[message.id]).toEqual([fetched])
    expect(store.data.part_text_accum_delta[part.id]).toBeUndefined()
  })

  test("uses the successful retry response over events from a failed attempt", async () => {
    const failed = Promise.withResolvers<MessageResponse>()
    const retried = Promise.withResolvers<MessageResponse>()
    const message = userMessage("message")
    const stale = textPart(message.id, { text: "stale" })
    const intermediate = { ...stale, text: "intermediate" }
    const fetched = { ...stale, text: "fetched" }
    const client = messageClient(failed.promise, retried.promise)
    const store = createServerSession(client, { retry: retryImmediately })
    store.apply({ type: "message.updated", properties: { info: message } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part: stale, time: 1 } })
    const loading = store.sync("child")

    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part: intermediate, time: 2 } })
    failed.reject(new Error("failed to fetch"))
    await client.requested(2)
    retried.resolve(response([{ info: message, parts: [fetched] }]))
    await loading

    expect(store.data.part[message.id]).toEqual([fetched])
  })

  test("preserves non-durable deltas across message retries", async () => {
    const failed = Promise.withResolvers<MessageResponse>()
    const retried = Promise.withResolvers<MessageResponse>()
    const message = userMessage("message")
    const part = textPart(message.id, { text: "stale" })
    const client = messageClient(failed.promise, retried.promise)
    const store = createServerSession(client, { retry: retryImmediately })
    store.apply({ type: "message.updated", properties: { info: message } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part, time: 1 } })
    const loading = store.sync("child")

    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: part.id, field: "text", delta: " delta" },
    })
    failed.reject(new Error("failed to fetch"))
    await client.requested(2)
    retried.resolve(response([{ info: message, parts: [part] }]))
    await loading

    expect(store.data.part[message.id]).toEqual([{ ...part, text: "stale delta" }])
  })

  test("preserves part removals across message retries", async () => {
    const failed = Promise.withResolvers<MessageResponse>()
    const retried = Promise.withResolvers<MessageResponse>()
    const message = userMessage("message")
    const part = textPart(message.id)
    const client = messageClient(response([{ info: message, parts: [part] }]), failed.promise, retried.promise)
    const store = createServerSession(client, { retry: retryImmediately })
    await store.sync("child")
    const loading = store.sync("child", { force: true })

    store.apply({
      type: "message.part.removed",
      properties: { sessionID: "child", messageID: message.id, partID: part.id },
    })
    failed.reject(new Error("failed to fetch"))
    await client.requested(3)
    retried.resolve(response([{ info: message, parts: [part] }]))
    await loading

    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("preserves message removals across message retries", async () => {
    const failed = Promise.withResolvers<MessageResponse>()
    const retried = Promise.withResolvers<MessageResponse>()
    const message = userMessage("message")
    const part = textPart(message.id)
    const client = messageClient(response([{ info: message, parts: [part] }]), failed.promise, retried.promise)
    const store = createServerSession(client, { retry: retryImmediately })
    await store.sync("child")
    const loading = store.sync("child", { force: true })

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })
    failed.reject(new Error("failed to fetch"))
    await client.requested(3)
    retried.resolve(response([{ info: message, parts: [part] }]))
    await loading

    expect(store.data.message.child).toEqual([])
    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("preserves optimistic re-adds across message retries", async () => {
    const failed = Promise.withResolvers<MessageResponse>()
    const retried = Promise.withResolvers<MessageResponse>()
    const message = userMessage("message")
    const stale = textPart(message.id, { id: "stale", text: "stale" })
    const optimistic = textPart(message.id, { id: "optimistic", text: "optimistic" })
    const client = messageClient(response([{ info: message, parts: [stale] }]), failed.promise, retried.promise)
    const store = createServerSession(client, { retry: retryImmediately })
    await store.sync("child")
    const loading = store.sync("child", { force: true })

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })
    store.optimistic.add({ sessionID: "child", message, parts: [optimistic] })
    failed.reject(new Error("failed to fetch"))
    await client.requested(3)
    retried.resolve(response([{ info: message, parts: [stale] }]))
    await loading

    expect(store.data.message.child).toEqual([message])
    expect(store.data.part[message.id]).toEqual([optimistic])
  })

  test("accepts part omission from a successful retry after an earlier delta", async () => {
    const failed = Promise.withResolvers<MessageResponse>()
    const retried = Promise.withResolvers<MessageResponse>()
    const message = userMessage("message")
    const part = textPart(message.id)
    const client = messageClient(response([{ info: message, parts: [part] }]), failed.promise, retried.promise)
    const store = createServerSession(client, { retry: retryImmediately })
    await store.sync("child")
    const loading = store.sync("child", { force: true })

    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: part.id, field: "text", delta: " delta" },
    })
    failed.reject(new Error("failed to fetch"))
    await client.requested(3)
    retried.resolve(response([{ info: message, parts: [] }]))
    await loading

    expect(store.data.part[message.id]).toBeUndefined()
    expect(store.data.part_text_accum_delta[part.id]).toBeUndefined()
  })

  test("clears load-owned orphan parts when all retries fail", async () => {
    const first = Promise.withResolvers<MessageResponse>()
    const second = Promise.withResolvers<MessageResponse>()
    const third = Promise.withResolvers<MessageResponse>()
    const message = userMessage("message")
    const part = textPart(message.id)
    const client = messageClient(first.promise, second.promise, third.promise)
    const store = createServerSession(client, { retry: retryImmediately })
    const loading = store.sync("child").catch((error) => error)

    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part, time: 2 } })
    first.reject(new Error("failed to fetch"))
    await client.requested(2)
    second.reject(new Error("failed to fetch"))
    await client.requested(3)
    third.reject(new Error("failed to fetch"))
    await loading

    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("preserves live updates during a forced refresh", async () => {
    const pending = deferredResponse()
    const stale = userMessage("message")
    const stalePart = textPart(stale.id, { text: "stale" })
    const store = createServerSession(messageClient(response([{ info: stale, parts: [stalePart] }]), pending.promise))
    await store.sync("child")
    const refreshing = store.sync("child", { force: true })
    const live = { ...stale, time: { created: 2 } }

    store.apply({ type: "message.updated", properties: { info: live } })
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: stale.id, partID: stalePart.id, field: "text", delta: " live" },
    })
    pending.resolve(response([{ info: stale, parts: [stalePart] }]))
    await refreshing

    expect(store.data.message.child).toEqual([live])
    expect(store.data.part[stale.id]).toEqual([{ ...stalePart, text: "stale live" }])
  })

  test("keeps fetched message metadata when only a part changes", async () => {
    const pending = deferredResponse()
    const stale = userMessage("message")
    const fetched = { ...stale, time: { created: 2 } }
    const part = textPart(stale.id, { text: "stale" })
    const store = createServerSession(messageClient(response([{ info: stale, parts: [part] }]), pending.promise))
    await store.sync("child")
    const refreshing = store.sync("child", { force: true })

    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: stale.id, partID: part.id, field: "text", delta: " live" },
    })
    pending.resolve(response([{ info: fetched, parts: [part] }]))
    await refreshing

    expect(store.data.message.child).toEqual([fetched])
    expect(store.data.part[stale.id]).toEqual([{ ...part, text: "stale live" }])
  })

  test("preserves a part update when a forced refresh omits its message", async () => {
    const pending = deferredResponse()
    const message = userMessage("message")
    const stale = textPart(message.id, { text: "stale" })
    const live = { ...stale, text: "live" }
    const store = createServerSession(messageClient(response([{ info: message, parts: [stale] }]), pending.promise))
    await store.sync("child")
    const refreshing = store.sync("child", { force: true })

    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part: live, time: 2 } })
    pending.resolve(response())
    await refreshing

    expect(store.data.message.child).toEqual([message])
    expect(store.data.part[message.id]).toEqual([live])
  })

  test("ignores a late part update after its message is removed", async () => {
    const pending = deferredResponse()
    const message = userMessage("message")
    const part = textPart(message.id)
    const store = createServerSession(messageClient(pending.promise))
    const loading = store.sync("child")

    store.apply({ type: "message.updated", properties: { info: message } })
    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })
    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part, time: 2 } })
    pending.resolve(response([{ info: message, parts: [part] }]))
    await loading

    expect(store.data.message.child).toEqual([])
    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("ignores a late part update after a completed message removal", () => {
    const message = userMessage("message")
    const part = textPart(message.id)
    const store = setup({ child: session("child") }).store
    store.apply({ type: "message.updated", properties: { info: message } })
    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })

    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part, time: 2 } })

    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("does not restore a completed message removal from a stale refresh", async () => {
    const message = userMessage("message")
    const part = textPart(message.id)
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [part] }]), response([{ info: message, parts: [part] }])),
    )
    await store.sync("child")
    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: message.id } })

    await store.sync("child", { force: true })

    expect(store.data.message.child).toEqual([])
    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("does not restore a completed part removal from a stale refresh", async () => {
    const message = userMessage("message")
    const part = textPart(message.id)
    const store = createServerSession(
      messageClient(response([{ info: message, parts: [part] }]), response([{ info: message, parts: [part] }])),
    )
    await store.sync("child")
    store.apply({
      type: "message.part.removed",
      properties: { sessionID: "child", messageID: message.id, partID: part.id },
    })

    await store.sync("child", { force: true })

    expect(store.data.part[message.id]).toBeUndefined()
  })

  test("does not cache skipped optimistic parts", () => {
    const message = userMessage("message")
    const part = { id: "part", sessionID: "child", messageID: message.id, type: "step-start" as const }
    const store = setup({ child: session("child") }).store

    store.optimistic.add({ sessionID: "child", message, parts: [part] })

    expect(store.data.part[message.id]).toEqual([])
  })

  test("clears stale delta buffers when replacing optimistic parts", () => {
    const message = userMessage("message")
    const stale = textPart(message.id, { id: "stale", text: "stale" })
    const optimistic = textPart(message.id, { id: "optimistic", text: "optimistic" })
    const store = setup({ child: session("child") }).store
    store.optimistic.add({ sessionID: "child", message, parts: [stale] })
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: stale.id, field: "text", delta: " delta" },
    })

    store.optimistic.add({ sessionID: "child", message, parts: [optimistic] })

    expect(store.data.part_text_accum_delta[stale.id]).toBeUndefined()
    expect(store.data.part_text_accum_delta[optimistic.id]).toBeUndefined()
  })

  test("preserves removals during history prepend", async () => {
    const pending = deferredResponse()
    const latest = userMessage("message-2", { time: { created: 2 } })
    const older = { ...latest, id: "message-1", time: { created: 1 } }
    const store = createServerSession(messageClient(response([{ info: latest, parts: [] }], "older"), pending.promise))
    await store.sync("child")
    const loading = store.history.loadMore("child")

    store.apply({ type: "message.removed", properties: { sessionID: "child", messageID: older.id } })
    pending.resolve(response([{ info: older, parts: [] }]))
    await loading

    expect(store.data.message.child).toEqual([latest])
  })

  test("does not scan cached messages for user roots during history prepend", async () => {
    const guard = { active: false }
    const latest = new Proxy(userMessage("message-2", { time: { created: 2 } }), {
      get(target, property, receiver) {
        if (guard.active && property === "role") throw new Error("cached role accessed")
        return Reflect.get(target, property, receiver)
      },
    })
    const older = userMessage("message-1")
    const store = createServerSession(
      messageClient(response([{ info: latest, parts: [] }], "older"), response([{ info: older, parts: [] }])),
    )
    await store.sync("child")
    guard.active = true

    await store.history.loadMore("child")

    expect(store.data.message.child).toEqual([older, latest])
  })

  test("preserves loaded history during an incomplete refresh", async () => {
    const older = userMessage("message-1")
    const latest = userMessage("message-2", { time: { created: 2 } })
    const fresh = userMessage("message-3", { time: { created: 3 } })
    const store = createServerSession(
      messageClient(
        response(
          [
            { info: older, parts: [] },
            { info: latest, parts: [] },
          ],
          "older",
        ),
        response(
          [
            { info: latest, parts: [] },
            { info: fresh, parts: [] },
          ],
          "older",
        ),
      ),
    )
    await store.sync("child")

    await store.sync("child", { force: true })

    expect(store.data.message.child).toEqual([older, latest, fresh])
  })

  test("bounds an automatic forced refresh after older history was loaded", async () => {
    const messages = Array.from({ length: 25 }, (_, index) =>
      userMessage(`message-${index.toString().padStart(2, "0")}`, { time: { created: 1_700_000_000_000 + index } }),
    )
    const older = messages.slice(0, 5)
    const latest = messages.slice(5)
    const client = messageClient(
      response(latest.map((info) => ({ info, parts: [] })), "older"),
      response(older.map((info) => ({ info, parts: [] }))),
      response(latest.map((info) => ({ info, parts: [] })), "older"),
    )
    const store = createServerSession(client)
    await store.sync("child")
    await store.history.loadMore("child")
    expect(store.data.message.child).toEqual(messages)
    expect(store.history.more("child")).toBe(false)

    await store.sync("child", { force: true })

    expect(client.requests).toEqual([
      { sessionID: "child", limit: 20, before: undefined },
      { sessionID: "child", limit: 200, before: "older" },
      { sessionID: "child", limit: 20, before: undefined },
    ])
    expect(store.data.message.child).toEqual(messages)
    expect(store.history.more("child")).toBe(false)
  })

  test("preserves the oldest pagination cursor across an overlapping bounded refresh", async () => {
    const messages = Array.from({ length: 25 }, (_, index) =>
      userMessage(`message-${index.toString().padStart(2, "0")}`, { time: { created: 1_700_000_000_000 + index } }),
    )
    const older = messages.slice(0, 5)
    const latest = messages.slice(5)
    const client = messageClient(
      response(latest.map((info) => ({ info, parts: [] })), "initial-frontier"),
      response(older.map((info) => ({ info, parts: [] })), "oldest-frontier"),
      response(latest.map((info) => ({ info, parts: [] })), "newest-frontier"),
      response(),
    )
    const store = createServerSession(client)
    await store.sync("child")
    await store.history.loadMore("child")
    await store.sync("child", { force: true })
    await store.history.loadMore("child")

    expect(client.requests.at(-1)).toEqual({
      sessionID: "child",
      limit: 200,
      before: "oldest-frontier",
    })
    expect(store.data.message.child).toEqual(messages)
  })

  test("drops stale recent messages omitted by an incomplete refresh", async () => {
    const third = userMessage("message-3", { time: { created: 3 } })
    const fourth = userMessage("message-4", { time: { created: 4 } })
    const stale = userMessage("message-5", { time: { created: 5 } })
    const store = createServerSession(
      messageClient(
        response(
          [
            { info: fourth, parts: [] },
            { info: stale, parts: [] },
          ],
          "older",
        ),
        response(
          [
            { info: third, parts: [] },
            { info: fourth, parts: [] },
          ],
          "older",
        ),
      ),
    )
    await store.sync("child")

    await store.sync("child", { force: true })

    expect(store.data.message.child).toEqual([third, fourth])
  })

  test("uses message creation time for incomplete refresh boundaries", async () => {
    const older = userMessage("msg_z", { time: { created: 1 } })
    const boundary = userMessage("msg_m", { time: { created: 2 } })
    const stale = userMessage("msg_a", { time: { created: 3 } })
    const store = createServerSession(
      messageClient(
        response(
          [
            { info: older, parts: [] },
            { info: stale, parts: [] },
          ],
          "older",
        ),
        response([{ info: boundary, parts: [] }], "older"),
      ),
    )
    await store.sync("child")

    await store.sync("child", { force: true })

    expect(store.data.message.child).toEqual([older, boundary])
  })

  test("preserves a part update for a message being loaded from history", async () => {
    const pending = deferredResponse()
    const latest = userMessage("message-2", { time: { created: 2 } })
    const older = userMessage("message-1")
    const stale = textPart(older.id, { text: "stale" })
    const live = { ...stale, text: "live" }
    const store = createServerSession(messageClient(response([{ info: latest, parts: [] }], "older"), pending.promise))
    await store.sync("child")
    const loading = store.history.loadMore("child")

    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part: live, time: 2 } })
    pending.resolve(response([{ info: older, parts: [stale] }]))
    await loading

    expect(store.data.part[older.id]).toEqual([live])
  })

  test("does not clear newer orphan parts after terminal history prepend", async () => {
    const pending = deferredResponse()
    const latest = userMessage("message-2", { time: { created: 2 } })
    const older = userMessage("message-1")
    const newer = userMessage("message-3", { time: { created: 3 } })
    const part = textPart(newer.id, { text: "live" })
    const store = createServerSession(messageClient(response([{ info: latest, parts: [] }], "older"), pending.promise))
    await store.sync("child")
    const loading = store.history.loadMore("child")

    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part, time: 3 } })
    pending.resolve(response([{ info: older, parts: [] }]))
    await loading
    store.apply({ type: "message.updated", properties: { sessionID: "child", info: newer } })

    expect(store.data.part[newer.id]).toEqual([part])
  })

  test("accepts an authoritative history part after an earlier unknown-parent update", async () => {
    const pending = deferredResponse()
    const history = deferredResponse()
    const latest = userMessage("message-2", { time: { created: 2 } })
    const older = userMessage("message-1")
    const part = textPart(older.id, { text: "live" })
    const store = createServerSession(messageClient(pending.promise, history.promise))
    const loading = store.sync("child")

    store.apply({ type: "message.part.updated", properties: { sessionID: "child", part, time: 2 } })
    pending.resolve(response([{ info: latest, parts: [] }], "older"))
    await loading

    expect(store.data.part[older.id]).toEqual([part])

    const loadingHistory = store.history.loadMore("child")
    history.resolve(response([{ info: older, parts: [{ ...part, text: "stale" }] }]))
    await loadingHistory

    expect(store.data.part[older.id]).toEqual([{ ...part, text: "stale" }])
  })

  test("preserves an unknown-parent part removal across pages", async () => {
    const initial = deferredResponse()
    const history = deferredResponse()
    const latest = userMessage("message-2", { time: { created: 2 } })
    const older = userMessage("message-1")
    const part = textPart(older.id)
    const store = createServerSession(messageClient(initial.promise, history.promise))
    const loading = store.sync("child")

    store.apply({
      type: "message.part.removed",
      properties: { sessionID: "child", messageID: older.id, partID: part.id },
    })
    initial.resolve(response([{ info: latest, parts: [] }], "older"))
    await loading
    const loadingHistory = store.history.loadMore("child")
    history.resolve(response([{ info: older, parts: [part] }]))
    await loadingHistory

    expect(store.data.part[older.id]).toBeUndefined()
  })

  test("clears orphaned parts when a refresh drops a message", async () => {
    const message = userMessage("message")
    const part = textPart(message.id, { text: "stale" })
    const store = createServerSession(messageClient(response([{ info: message, parts: [part] }]), response()))
    await store.sync("child")
    store.apply({
      type: "message.part.delta",
      properties: { sessionID: "child", messageID: message.id, partID: part.id, field: "text", delta: " delta" },
    })
    await store.sync("child", { force: true })

    expect(store.data.message.child).toEqual([])
    expect(store.data.part[message.id]).toBeUndefined()
    expect(store.data.part_text_accum_delta[part.id]).toBeUndefined()
  })

  test("applies events without a directory store", () => {
    const ctx = setup({})
    ctx.store.apply({ type: "session.created", properties: { sessionID: "root", info: session("root") } })
    ctx.store.apply({ type: "session.status", properties: { sessionID: "root", status: { type: "busy" } } })

    expect(ctx.store.get("root")?.directory).toBe("/repo")
    expect(ctx.store.data.session_working("root")).toBe(true)
    expect(ctx.get).toEqual([])
  })

  test("does not present an interrupted session as working", () => {
    const ctx = setup({})
    const applyStatus = (status: { type: "busy" | "idle" | "interrupted" | "retry"; attempt?: number; message?: string; next?: number }) =>
      ctx.store.apply({ type: "session.status", properties: { sessionID: "root", status } })

    applyStatus({ type: "busy" })
    expect(ctx.store.data.session_working("root")).toBe(true)
    applyStatus({ type: "retry", attempt: 1, message: "retrying", next: 100 })
    expect(ctx.store.data.session_working("root")).toBe(true)
    applyStatus({ type: "interrupted" })
    expect(ctx.store.data.session_working("root")).toBe(false)
    applyStatus({ type: "idle" })
    expect(ctx.store.data.session_working("root")).toBe(false)
  })

  test("preserves pinned session content under server-wide cache pressure", () => {
    const ctx = setup({})
    ctx.store.pin("active")
    ctx.store.optimistic.add({
      sessionID: "active",
      message: {
        id: "message",
        sessionID: "active",
        role: "assistant",
        time: { created: 1 },
        parentID: "parent",
        modelID: "model",
        providerID: "provider",
        mode: "build",
        agent: "agent",
        path: { cwd: "/repo", root: "/repo" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [],
    })

    for (let index = 0; index < 50; index++) {
      ctx.store.remember(session(`session-${index}`))
      ctx.store.apply({
        type: "session.status",
        properties: { sessionID: `session-${index}`, status: { type: "idle" } },
      })
    }

    expect(ctx.store.data.message.active?.map((message) => message.id)).toEqual(["message"])
    expect(ctx.store.data.session_status["session-0"]).toBeUndefined()
  })

  test("maintains an exact incremental cache-byte aggregate across hydration, status and eviction", async () => {
    const parent = userMessage("message-1")
    const part = textPart(parent.id, { text: "x".repeat(4096) })
    const page = response([{ info: parent, parts: [part] }])
    const store = createServerSession(messageClient(page, page))
    const exact = () => estimateSessionCacheBytes(store.data, "child")
    const aggregate = () => store.cache.order().reduce((sum, id) => sum + store.cache.bytes(id), 0)

    await store.sync("child")
    expect(store.cache.bytes("child")).toBe(exact())
    expect(store.cache.retainedBytes()).toBe(aggregate())

    // A known weight is patched by the status record delta rather than rescanned.
    store.apply({ type: "session.status", properties: { sessionID: "child", status: { type: "busy" } } })
    expect(store.cache.bytes("child")).toBe(exact())
    store.apply({ type: "session.status", properties: { sessionID: "child", status: { type: "idle" } } })
    expect(store.cache.bytes("child")).toBe(exact())

    await store.sync("child", { force: true })
    expect(store.cache.bytes("child")).toBe(exact())
    expect(store.cache.retainedBytes()).toBe(aggregate())

    store.evict("child")
    expect(store.cache.bytes("child")).toBe(0)
    expect(store.cache.retainedBytes()).toBe(0)
    expect(store.data.message.child).toBeUndefined()
  })

  test("discarded unknown part events do not churn the LRU while message seeding still touches", () => {
    const store = createServerSession(messageClient(response()))
    for (let index = 0; index < 40; index++) {
      const sessionID = `session-${index}`
      store.set("message", sessionID, [])
      store.apply({ type: "session.status", properties: { sessionID, status: { type: "idle" } } })
    }
    expect(store.cache.retainedSessions()).toBe(40)

    for (let index = 0; index < 100; index++) {
      store.apply({
        type: "message.part.delta",
        properties: {
          sessionID: "ghost",
          messageID: "ghost-message",
          partID: "ghost-part",
          field: "text",
          delta: "x",
        },
      })
    }
    expect(store.cache.retainedSessions()).toBe(40)
    expect(store.data.message.ghost).toBeUndefined()
    expect(store.data.message["session-0"]).toEqual([])

    // message.updated is the intentional first-message seed: it still touches
    // and may evict the oldest real cache entry.
    store.apply({
      type: "message.updated",
      properties: { info: userMessage("ghost-message", { sessionID: "ghost" }) },
    })
    expect(store.data.message.ghost?.map((message) => message.id)).toEqual(["ghost-message"])
    expect(store.cache.retainedSessions()).toBe(40)
    expect(store.data.message["session-0"]).toBeUndefined()
  })

  test("suspended content events mark stale without refreshing LRU order", () => {
    const store = createServerSession(messageClient(response()))
    for (let index = 0; index < 40; index++) {
      const sessionID = `session-${index}`
      store.set("message", sessionID, [])
      store.apply({ type: "session.status", properties: { sessionID, status: { type: "idle" } } })
    }
    store.release("session-0")
    store.apply({ type: "session.status", properties: { sessionID: "session-1", status: { type: "busy" } } })
    const order = store.cache.order()

    store.apply({
      type: "message.part.delta",
      properties: {
        sessionID: "session-0",
        messageID: "message-0",
        partID: "part-0",
        field: "text",
        delta: "x",
      },
    })

    expect(store.needsRepair("session-0")).toBe(true)
    expect(store.cache.order()).toEqual(order)

    // A non-content lifecycle event still refreshes recency.
    store.apply({ type: "session.status", properties: { sessionID: "session-0", status: { type: "busy" } } })
    expect(store.cache.order().at(-1)).toBe("session-0")
  })

  test("an in-flight hydration is protected from cache pressure", async () => {
    const deferred = deferredResponse()
    const store = createServerSession(messageClient(deferred.promise))
    const loading = store.sync("child")

    for (let index = 0; index < 50; index++) {
      const sessionID = `bulk-${index}`
      store.set("message", sessionID, [])
      store.apply({ type: "session.status", properties: { sessionID, status: { type: "idle" } } })
    }

    deferred.resolve(response([{ info: userMessage("message-1"), parts: [] }]))
    await loading

    expect(store.data.message.child?.map((message) => message.id)).toEqual(["message-1"])
    expect(store.cache.retainedBytes()).toBe(
      store.cache.order().reduce((sum, id) => sum + store.cache.bytes(id), 0),
    )
  })

  test("a boundary re-estimate corrects bytes written outside the cache owner", async () => {
    const parent = userMessage("message-1")
    const store = createServerSession(messageClient(response([{ info: parent, parts: [] }])))
    await store.sync("child")
    const before = store.cache.bytes("child")

    store.set("part", parent.id, [textPart(parent.id, { text: "x".repeat(64 * 1024) })])
    expect(store.cache.bytes("child")).toBe(before)

    store.release("child")
    expect(store.cache.bytes("child")).toBe(estimateSessionCacheBytes(store.data, "child"))
    expect(store.cache.bytes("child")).toBeGreaterThan(before + 100_000)
  })

  test("a history prepend keeps the retained weight exact without rescanning cached messages", async () => {
    const latest = userMessage("message-2", { time: { created: 2 } })
    const older = userMessage("message-1", { time: { created: 1 } })
    const store = createServerSession(
      messageClient(
        response([{ info: latest, parts: [textPart(latest.id, { text: "latest" })] }], "older"),
        response([{ info: older, parts: [textPart(older.id, { text: "older" })] }]),
      ),
    )
    await store.sync("child")
    const before = store.cache.bytes("child")

    await store.history.loadMore("child")

    expect(store.data.message.child?.map((message) => message.id)).toEqual(["message-1", "message-2"])
    expect(store.cache.bytes("child")).toBeGreaterThan(before)
    expect(store.cache.bytes("child")).toBe(estimateSessionCacheBytes(store.data, "child"))
  })

  test("establishes and corrects the weight for a status-only cache", () => {
    const store = createServerSession(messageClient(response()))
    const exact = () => estimateSessionCacheBytes(store.data, "status-only")

    store.apply({ type: "session.status", properties: { sessionID: "status-only", status: { type: "busy" } } })
    expect(store.cache.bytes("status-only")).toBe(exact())
    store.apply({
      type: "session.status",
      properties: { sessionID: "status-only", status: { type: "retry", attempt: 2, message: "waiting", next: 100 } },
    })
    expect(store.cache.bytes("status-only")).toBe(exact())
    store.apply({ type: "session.status", properties: { sessionID: "status-only", status: { type: "idle" } } })
    expect(store.cache.bytes("status-only")).toBe(exact())
  })

  test("retained byte aggregate stays exact under randomized cache mutations", () => {
    const store = createServerSession(messageClient(response()))
    let seed = 17
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    const ids = Array.from({ length: 12 }, (_, index) => `random-${index}`)
    const pins = new Map<string, number>()
    const check = () => {
      expect(store.cache.retainedBytes()).toBeGreaterThanOrEqual(0)
      expect(store.cache.retainedBytes()).toBe(
        store.cache.order().reduce((sum, id) => sum + store.cache.bytes(id), 0),
      )
    }

    for (let step = 0; step < 250; step++) {
      const id = ids[Math.floor(random() * ids.length)]
      const messageID = `msg-${id}`
      const action = Math.floor(random() * 6)
      if (action === 0 || action === 5) {
        const count = 1 + Math.floor(random() * 3)
        const messages = Array.from({ length: count }, (_, index) =>
          userMessage(`${messageID}-${index}`, { sessionID: id, time: { created: index + 1 } }),
        )
        store.set("message", id, messages)
        for (const message of messages) {
          store.set(
            "part",
            message.id,
            [textPart(message.id, { sessionID: id, text: "x".repeat(Math.floor(random() * 4096)) })],
          )
        }
      } else if (action === 1) {
        store.apply({
          type: "session.status",
          properties: { sessionID: id, status: random() < 0.5 ? { type: "busy" } : { type: "idle" } },
        })
      } else if (action === 2) {
        if (random() < 0.5) {
          pins.set(id, (pins.get(id) ?? 0) + 1)
          store.pin(id)
        } else if ((pins.get(id) ?? 0) > 0) {
          pins.set(id, pins.get(id)! - 1)
          store.unpin(id)
        }
      } else if (action === 3) {
        store.release(id)
      } else {
        store.evict(id)
      }
      check()
    }
  })

  test("token-rate events on many protected sessions do not repeat a budget scan", () => {
    const store = createServerSession(messageClient(response()))
    for (let index = 0; index < 1_000; index++) {
      const sessionID = `pinned-${index}`
      store.pin(sessionID)
      store.set("message", sessionID, [])
    }
    expect(store.cache.retainedSessions()).toBe(1_000)
    const passes = store.cache.pressurePasses()

    for (let index = 0; index < 2_000; index++) {
      const sessionID = `pinned-${index % 1_000}`
      store.apply({
        type: "message.part.delta",
        properties: {
          sessionID,
          messageID: `msg-${sessionID}`,
          partID: `part-${sessionID}`,
          field: "text",
          delta: "x",
        },
      })
    }

    expect(store.cache.retainedSessions()).toBe(1_000)
    expect(store.cache.pressurePasses()).toBe(passes)
    expect(store.cache.retainedBytes()).toBe(
      store.cache.order().reduce((sum, id) => sum + store.cache.bytes(id), 0),
    )
  })

  test("bounds and accounts the cache at 1, 10 and 1,000 sessions", () => {
    for (const total of [1, 10, 1_000]) {
      const store = createServerSession(messageClient(response()))
      for (let index = 0; index < total; index++) {
        const sessionID = `scale-${index}`
        store.set("message", sessionID, [])
        store.apply({ type: "session.status", properties: { sessionID, status: { type: "idle" } } })
      }

      expect(store.cache.retainedSessions()).toBe(Math.min(total, 40))
      expect(store.cache.retainedBytes()).toBe(
        store.cache.order().reduce((sum, id) => sum + store.cache.bytes(id), 0),
      )
      expect(store.cache.retainedBytes()).toBeLessThanOrEqual(128 * 1024 * 1024)
      if (total > 40) expect(store.data.message["scale-0"]).toBeUndefined()
    }
  })

  test("removing protection converges the cache without leaving hidden weight or content", () => {
    const store = createServerSession(messageClient(response()))
    for (let index = 0; index < 200; index++) {
      const sessionID = `pin-${index}`
      store.pin(sessionID)
      store.set("message", sessionID, [userMessage(`message-${index}`, { sessionID })])
    }
    expect(store.cache.retainedSessions()).toBe(200)
    const before = store.cache.retainedBytes()
    expect(before).toBe(store.cache.order().reduce((sum, id) => sum + store.cache.bytes(id), 0))

    for (let index = 0; index < 200; index++) store.unpin(`pin-${index}`)

    expect(store.cache.retainedSessions()).toBe(40)
    expect(store.cache.retainedBytes()).toBeLessThanOrEqual(before)
    expect(store.cache.retainedBytes()).toBe(
      store.cache.order().reduce((sum, id) => sum + store.cache.bytes(id), 0),
    )
    // The oldest 160 entries were evicted; the remaining 40 are still retained.
    for (let index = 0; index < 160; index++) {
      expect(store.cache.bytes(`pin-${index}`)).toBe(0)
      expect(store.data.message[`pin-${index}`]).toBeUndefined()
    }
    for (let index = 160; index < 200; index++) {
      expect(store.data.message[`pin-${index}`]?.map((message) => message.id)).toEqual([`message-${index}`])
    }
  })
})
